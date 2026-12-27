import fs from "node:fs";
import { collectCargoTargetDirs, parseStickyCache, planStickyMappings } from "./cache.mjs";
import { cargoStartEnv } from "./cargo.mjs";
import { appendGithubFile, linkDir } from "./filesystem.mjs";
import { fmtUsage, runHighWaterCleanup } from "./pressure.mjs";
import { maintainToolchains } from "./toolchains.mjs";
import { mapWorkspace } from "./workspace.mjs";

function reportDisk(dir, name) {
  appendGithubFile(process.env.GITHUB_OUTPUT, [
    `stickydisk_dir=${dir}`,
    `stickydisk_name=${name}`,
    `stickydisk_active=${Boolean(dir)}`,
  ]);
}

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
    return reportDisk("", "");
  }

  const unavailable = (message) => {
    if (failIfUnavailable) throw new Error(message);
    console.log(`::warning::${message} Continuing cold.`);
    reportDisk("", stickyName);
  };
  if (unavailableFile && fs.existsSync(unavailableFile)) {
    return unavailable(`Sticky disk ${stickyName || "(default)"} is marked unavailable (${unavailableFile}).`);
  }
  if (readyFile && !(await waitForFile(readyFile, 15_000))) {
    return unavailable(`Timed out waiting for sticky disk ready marker ${readyFile}.`);
  }

  const entries = parseStickyCache(process.env.INPUT_STICKY_CACHE ?? "");
  if (entries.some(({ mode }) => mode === "workspace")) {
    if (entries.length !== 1) throw new Error("Run workspace alone before checkout and tool presets afterwards.");
    mapWorkspace(stickyDir, process.env.GITHUB_WORKSPACE);
    return reportDisk(stickyDir, stickyName);
  }

  const workspace = process.env.GITHUB_WORKSPACE || process.cwd();
  const plan = planStickyMappings(entries, stickyDir, { workspace });
  for (const warning of plan.warnings ?? []) {
    console.log(`::warning::${warning}`);
  }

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
  const { policy } = plan;
  if (policy.cargo) envLines.push(...cargoStartEnv());
  appendGithubFile(process.env.GITHUB_ENV, envLines);
  appendGithubFile(process.env.GITHUB_PATH, plan.addPaths);

  const targetDirs = collectCargoTargetDirs(stickyDir, { policy, workspace, cargoTargetDir: process.env.CARGO_TARGET_DIR });
  maintainToolchains({
    stickyDir, policy, workspace, targetDirs, beforeBuild: true, env: { ...process.env, ...plan.envs },
  });

  const highWaterPct = Number.parseInt(process.env.INPUT_HIGH_WATER_PCT ?? "80", 10);
  if (Number.isFinite(highWaterPct) && highWaterPct > 0) {
    const preHighWaterPct = Math.max(1, highWaterPct - 10);
    const res = runHighWaterCleanup({
      stickyDir,
      policy,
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

  reportDisk(stickyDir, stickyName);
  // GitHub also invokes post after a skipped or failed setup. Only arm it on success.
  appendGithubFile(process.env.GITHUB_STATE, [
    `stickyDir=${stickyDir}`,
    `policy=${JSON.stringify(policy)}`,
  ]);
}

main().catch((err) => {
  console.error(`::error::${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
