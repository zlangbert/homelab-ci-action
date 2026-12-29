import fs from "node:fs";
import { collectCargoTargetDirs } from "./cache.mjs";
import { cargoMarksUnits, pruneCargoIncremental, pruneUnusedCargo } from "./cargo.mjs";
import { fmtUsage, readDiskUsage, runHighWaterCleanup } from "./pressure.mjs";
import { maintainToolchains } from "./toolchains.mjs";

function pruneUnusedCargoOnDisk(stickyDir, targetDirs, workspace) {
  if (/^(false|0|off|no)$/i.test((process.env.INPUT_PRUNE_UNUSED_CARGO ?? "true").trim())) return;
  const { marks, version } = cargoMarksUnits({ cwd: workspace });
  if (!marks && version) {
    console.log(`${version} (not marking units: pruning only where a reused unit carries a mark)`);
  }
  const before = readDiskUsage(stickyDir);
  const res = pruneUnusedCargo(targetDirs, { allowUnmarked: marks, pruneOnFailure: true });
  if (res.pruned + res.incremental > 0) {
    console.log(`Sticky disk: ${fmtUsage(before)} -> ${fmtUsage(readDiskUsage(stickyDir))}.`);
  }
}

function pruneCargo(stickyDir, targetDirs, workspace) {
  // First, so the high-water valve below sees the result.
  try {
    pruneUnusedCargoOnDisk(stickyDir, targetDirs, workspace);
  } catch (err) {
    // Housekeeping must not turn a green job red.
    console.log(`::warning::pruning unused Cargo build units failed: ${err?.stack ?? err}`);
  }

  const incDays = Number.parseInt(process.env.INPUT_PRUNE_INCREMENTAL_DAYS ?? "3", 10);
  if (Number.isFinite(incDays) && incDays > 0) {
    let totalRemoved = 0;
    for (const dir of targetDirs) {
      totalRemoved += pruneCargoIncremental(dir, incDays);
    }
    if (totalRemoved > 0) {
      console.log(
        `Pruned ${totalRemoved} Cargo incremental session director${totalRemoved === 1 ? "y" : "ies"} older than ${incDays}d.`,
      );
    }
  }
}

function main() {
  const stickyDir = process.env.STATE_stickyDir;
  if (!stickyDir || !process.env.STATE_policy || !fs.existsSync(stickyDir)) return;

  const policy = JSON.parse(process.env.STATE_policy);
  const workspace = process.env.GITHUB_WORKSPACE || process.cwd();
  const targetDirs = collectCargoTargetDirs(stickyDir, { policy, workspace, cargoTargetDir: process.env.CARGO_TARGET_DIR });
  if (targetDirs.length) pruneCargo(stickyDir, targetDirs, workspace);
  maintainToolchains({ stickyDir, policy, workspace, targetDirs, beforeBuild: false });

  const highWaterPct = Number.parseInt(process.env.INPUT_HIGH_WATER_PCT ?? "80", 10);
  if (Number.isFinite(highWaterPct) && highWaterPct > 0) {
    const res = runHighWaterCleanup({
      stickyDir,
      policy,
      targetDirs,
      highWaterPct,
    });
    if (res.triggered) {
      console.log(
        `Sticky disk crossed high-water mark (${fmtUsage(res.initialUsage)} -> ${fmtUsage(res.finalUsage)}): ${res.actions.join("; ") || "no removable caches found"}`,
      );
    } else if (res.initialUsage) {
      console.log(`Sticky disk usage: ${fmtUsage(res.initialUsage)} (below ${highWaterPct}% high-water mark).`);
    }
  } else {
    const usage = readDiskUsage(stickyDir);
    if (usage) console.log(`Sticky disk usage: ${fmtUsage(usage)}.`);
  }
}

main();
