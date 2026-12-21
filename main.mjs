import fs from "node:fs";
import path from "node:path";
import {
  appendGithubFile,
  cargoStartEnv,
  collectCargoTargetDirs,
  detectActiveToolchains,
  linkDir,
  parseStickyCache,
  planStickyMappings,
  reconcileActiveRustToolchain,
  runHighWaterCleanup,
  touchToolchainStamp,
} from "./lib.mjs";

const GIB = 1024 ** 3;

function fmtUsage(u) {
  if (!u) return "unknown";
  return `${u.usedPct.toFixed(1)}% (${(u.freeBytes / GIB).toFixed(1)} GiB free)`;
}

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

  // No sticky disk, as on GitHub's runners: do nothing, like runs-on/action@v2.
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
  if (plan.customToolchains.length) {
    appendGithubFile(process.env.GITHUB_STATE, [`customToolchains=${JSON.stringify(plan.customToolchains)}`]);
  }

  const envLines = Object.entries(plan.envs).map(([k, v]) => {
    console.log(`sticky env: ${k}=${v}`);
    return `${k}=${v}`;
  });
  envLines.push(...cargoStartEnv());
  appendGithubFile(process.env.GITHUB_ENV, envLines);
  appendGithubFile(process.env.GITHUB_PATH, plan.addPaths);

  const workspace = process.env.GITHUB_WORKSPACE || process.cwd();
  const active = detectActiveToolchains({
    stickyDir,
    workspace,
    env: { ...process.env, ...plan.envs },
  });
  const stampsRoot = path.join(stickyDir, "cache", ".toolchain-stamps");
  for (const name of active.rustup) {
    touchToolchainStamp(path.join(stampsRoot, "rustup"), name);
  }
  for (const ver of active.zig) {
    touchToolchainStamp(path.join(stampsRoot, "zig"), ver);
  }

  const targetDirs = collectCargoTargetDirs(stickyDir, {
    cargoTargetDir: plan.envs.CARGO_TARGET_DIR || process.env.CARGO_TARGET_DIR || "",
    workspace,
  });

  if (active.rustup.length > 0) {
    const tc = reconcileActiveRustToolchain({
      stickyDir,
      targetDirs,
      activeToolchain: active.rustup[0],
      clearOnChange: true,
    });
    if (tc.changed) {
      console.log(
        `Rust toolchain changed (${tc.previous} -> ${tc.current}): cleared ${tc.cleared} Cargo compiler artifact dir(s) before build.`,
      );
    }
  }

  const highWaterPct = Number.parseInt(process.env.INPUT_HIGH_WATER_PCT ?? "80", 10);
  if (Number.isFinite(highWaterPct) && highWaterPct > 0) {
    const preHighWaterPct = Math.max(1, highWaterPct - 10);
    const res = runHighWaterCleanup({
      stickyDir,
      targetDirs,
      highWaterPct: preHighWaterPct,
      allowTier3: false,
    });
    if (res.triggered) {
      console.log(
        `Sticky disk pre-job cleanup (${fmtUsage(res.initialUsage)} -> ${fmtUsage(res.finalUsage)}): ${res.actions.join("; ") || "no removable caches found"}`,
      );
    }
  }

  setOutput("stickydisk_dir", stickyDir);
  setOutput("stickydisk_name", stickyName);
  setOutput("stickydisk_active", "true");
}

main().catch((err) => {
  console.error(`::error::${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
