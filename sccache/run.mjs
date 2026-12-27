import childProcess from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { cacheSession } from "../cache-auth.mjs";
import { appendGithubFile, cacheDirectory, isDirectory, stickyDisk } from "../filesystem.mjs";

async function localCache(env) {
  const { dir, warning } = await stickyDisk(env);
  if (dir && path.isAbsolute(dir) && isDirectory(dir)) {
    const cache = cacheDirectory(dir, "sccache", { create: true });
    if (cache) return cache;
  }
  if (warning || dir) console.log(`::warning::${warning ?? "Sticky cache directory unavailable."} Using temporary storage.`);
  return fs.mkdtempSync(path.join(env.RUNNER_TEMP, "sccache-"));
}

function remoteCache(session) {
  return {
    ...session.aws,
    AWS_EC2_METADATA_DISABLED: "true",
    SCCACHE_MULTILEVEL_CHAIN: "disk,s3",
    SCCACHE_MULTILEVEL_WRITE_ERROR_POLICY: "l0",
    SCCACHE_CACHE_READ_TIMEOUT_SECS: "5",
    SCCACHE_ENDPOINT: session.endpoint,
    SCCACHE_REGION: "us-east-1",
    SCCACHE_BUCKET: session.bucket,
    SCCACHE_S3_KEY_PREFIX: "sccache/",
    SCCACHE_S3_RW_MODE: session.role === "writer" ? "READ_WRITE" : "READ_ONLY",
  };
}

function sccache(env, args, settings = {}) {
  // Keep unrelated backend configuration and runner tokens out of the daemon.
  const child = Object.fromEntries(Object.entries(env).filter(([key]) =>
    !/^(AWS_|ACTIONS_|SCCACHE_)/i.test(key) || /^SCCACHE_SERVER_(PORT|UDS)$/.test(key)));
  return childProcess.spawnSync(env.SCCACHE_PATH || "sccache", args, {
    env: { ...child, ...settings },
    cwd: env.RUNNER_TEMP,
    encoding: "utf8",
    timeout: 20_000,
    windowsHide: true,
    stdio: ["ignore", "pipe", "ignore"],
  });
}

export async function setup(env = process.env) {
  const size = env.INPUT_LOCAL_SIZE || "4G";
  if (!/^[1-9]\d*[KMGT]?$/i.test(size)) throw new Error("Expected a positive sccache local_size such as 4G");
  const disk = {
    SCCACHE_DIR: await localCache(env),
    SCCACHE_CACHE_SIZE: size,
    SCCACHE_MULTILEVEL_CHAIN: "disk",
    SCCACHE_GHA_ENABLED: "false",
  };
  if (/[\r\n]/.test(disk.SCCACHE_DIR)) throw new Error("Expected a single-line cache directory");
  const session = await cacheSession(env.INPUT_PROJECT, env);
  // If the daemon ever restarts mid-job it should only use the local disk.
  appendGithubFile(env.GITHUB_ENV, Object.entries(disk).map(([key, value]) => `${key}=${value}`));

  // Never pass credentials through the runner's environment, outputs or state files.
  const start = (remote) => sccache(env, ["--start-server"], {
    ...disk, SCCACHE_IDLE_TIMEOUT: "3600", ...remote,
  });
  let mode = session?.role ?? "disk";
  let result = start(session && remoteCache(session));
  if (session && result.status !== 0 && (!result.error || result.error.code === "ETIMEDOUT")) {
    console.log("::warning::Could not start sccache with S3. Retrying with disk only.");
    result = start();
    mode = "disk";
  }
  if (result.status !== 0) {
    throw new Error("Could not start sccache. Install sccache 0.23.0 or newer and run this action before the first compile.");
  }
  try {
    appendGithubFile(env.GITHUB_STATE, [`mode=${mode}`]);
  } catch (error) {
    sccache(env, ["--stop-server"]);
    throw error;
  }
  console.log(`sccache: ${size} at ${disk.SCCACHE_DIR}, ${mode === "disk" ? "disk only" : `S3 ${mode} for ${session.bucket}`}`);
}

function summary(mode, stats) {
  const access = stats.multi_level.length === 1 ? "disk only" : `S3 ${mode}`;
  return [
    `### sccache (${access})`,
    "",
    "| Tier | Hits | Misses | Writes | Write failures | Backfills received |",
    "|---|---:|---:|---:|---:|---:|",
    ...stats.multi_level.map((level, i) =>
      `| ${i === 0 ? "Disk" : "S3"} | ${level.hits} | ${level.misses} | ${level.writes} | ${level.write_failures} | ${level.backfills_to} |`),
    "",
    `Cache read errors: ${stats.cache_read_errors} · Timeouts: ${stats.cache_timeouts}`,
  ];
}

export function finish(env = process.env) {
  if (!env.STATE_mode) return;
  try {
    const result = sccache(env, ["--show-adv-stats", "--stats-format=json"]);
    const { stats, effective_cache_mode } = JSON.parse(result.stdout);
    if (result.status !== 0 || !effective_cache_mode || !stats.multi_level?.length) {
      throw new Error("Missing sccache statistics");
    }
    const remote = stats.multi_level[1];
    if (!remote && env.STATE_mode !== "disk") {
      console.log("::warning::sccache finished with only the disk tier. The daemon may have restarted.");
    } else if (remote?.write_failures) {
      console.log(`::warning::sccache failed to write ${remote.write_failures} ${remote.write_failures === 1 ? "object" : "objects"} to S3.`);
    }
    const lines = summary(env.STATE_mode, stats);
    console.log(lines.join("\n"));
    appendGithubFile(env.GITHUB_STEP_SUMMARY, lines);
  } catch {
    console.log("::warning::Could not report sccache statistics.");
  } finally {
    if (sccache(env, ["--stop-server"]).status !== 0) console.log("::warning::Could not stop the sccache server.");
  }
}
