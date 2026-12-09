import fs from "node:fs";
import path from "node:path";
import {
  appendGithubFile,
  detectActiveToolchains,
  linkDir,
  parseStickyCache,
  planStickyMappings,
  touchToolchainStamp,
} from "./lib.mjs";

const setOutput = (k, v) => appendGithubFile(process.env.GITHUB_OUTPUT, [`${k}=${v}`]);

async function waitForFile(filePath, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return fs.existsSync(filePath);
}

async function main() {
  const stickyDir = process.env.RUNS_ON_STICKYDISK_DIR ?? "";
  const stickyName = process.env.RUNS_ON_STICKYDISK_NAME ?? "";
  const readyFile = process.env.RUNS_ON_STICKYDISK_READY_FILE ?? "";
  const unavailableFile = process.env.RUNS_ON_STICKYDISK_UNAVAILABLE_FILE ?? "";
  const failIfUnavailable = (process.env.INPUT_FAIL_IF_UNAVAILABLE ?? "false").toLowerCase() === "true";

  // Graceful no-op on GitHub-hosted or non-sticky runners (matches runs-on/action@v2).
  if (!stickyDir) {
    console.log("RUNS_ON_STICKYDISK_DIR is not set; skipping sticky_cache setup.");
    setOutput("stickydisk_dir", "");
    setOutput("stickydisk_name", "");
    setOutput("stickydisk_active", "false");
    return;
  }

  if (unavailableFile && fs.existsSync(unavailableFile)) {
    const msg = `Sticky disk ${stickyName || "(default)"} is marked unavailable (${unavailableFile}).`;
    if (failIfUnavailable) throw new Error(msg);
    console.log(`::warning::${msg} Continuing cold.`);
    setOutput("stickydisk_dir", "");
    setOutput("stickydisk_name", stickyName);
    setOutput("stickydisk_active", "false");
    return;
  }

  if (readyFile && !(await waitForFile(readyFile, 15_000))) {
    const msg = `Timed out waiting for sticky disk ready marker ${readyFile}.`;
    if (failIfUnavailable) throw new Error(msg);
    console.log(`::warning::${msg} Continuing cold.`);
    setOutput("stickydisk_dir", "");
    setOutput("stickydisk_name", stickyName);
    setOutput("stickydisk_active", "false");
    return;
  }

  const entries = parseStickyCache(process.env.INPUT_STICKY_CACHE ?? "");
  const plan = planStickyMappings(entries, stickyDir, {
    workspace: process.env.GITHUB_WORKSPACE || process.cwd(),
  });

  for (const dir of plan.mkdirs) {
    fs.mkdirSync(dir, { recursive: true });
  }
  for (const [target, sticky] of plan.links) {
    linkDir(target, sticky);
    console.log(`sticky link: ${target} -> ${sticky}`);
  }

  const envLines = Object.entries(plan.envs).map(([k, v]) => {
    console.log(`sticky env: ${k}=${v}`);
    return `${k}=${v}`;
  });
  // For the `prune` action at the end of the job: nightly cargo marks each build unit it reuses
  // (stable ignores the variable), and units unmarked since this moment went unused.
  envLines.push("CARGO_UNSTABLE_MTIME_ON_USE=true", `HOMELAB_CI_JOB_START_MS=${Date.now()}`);
  appendGithubFile(process.env.GITHUB_ENV, envLines);
  appendGithubFile(process.env.GITHUB_PATH, plan.addPaths);

  // Best-effort stamp for any already-installed active toolchains at job start.
  const active = detectActiveToolchains({
    stickyDir,
    workspace: process.env.GITHUB_WORKSPACE || process.cwd(),
    env: { ...process.env, ...plan.envs },
  });
  const stampsRoot = path.join(stickyDir, "cache", ".toolchain-stamps");
  for (const name of active.rustup) {
    touchToolchainStamp(path.join(stampsRoot, "rustup"), name);
  }
  for (const ver of active.zig) {
    touchToolchainStamp(path.join(stampsRoot, "zig"), ver);
  }

  setOutput("stickydisk_dir", stickyDir);
  setOutput("stickydisk_name", stickyName);
  setOutput("stickydisk_active", "true");
}

main().catch((err) => {
  console.error(`::error::${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
