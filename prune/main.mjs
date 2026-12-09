import fs from "node:fs";
import {
  collectCargoTargetDirs,
  pruneOrphanedIncremental,
  pruneUnusedCargoUnits,
  readDiskUsage,
} from "../lib.mjs";

const GIB = 1024 ** 3;
const fmtFree = (u) => (u ? `${(u.freeBytes / GIB).toFixed(1)} GiB free` : "free space unknown");

function main() {
  const stickyDir = process.env.RUNS_ON_STICKYDISK_DIR ?? "";
  if (!stickyDir || !fs.existsSync(stickyDir)) {
    console.log("No sticky disk; nothing to prune.");
    return;
  }
  const since = Number(process.env.HOMELAB_CI_JOB_START_MS);
  if (!Number.isFinite(since) || since <= 0) {
    console.log("::warning::HOMELAB_CI_JOB_START_MS is not set: run zlangbert/homelab-ci-action earlier in the job. Nothing pruned.");
    return;
  }

  const targetDirs = collectCargoTargetDirs(stickyDir, {
    cargoTargetDir: process.env.CARGO_TARGET_DIR ?? "",
    workspace: process.env.GITHUB_WORKSPACE || process.cwd(),
  });
  const before = readDiskUsage(stickyDir);
  for (const dir of targetDirs) {
    const res = pruneUnusedCargoUnits(dir, since);
    if (!res.marked) {
      console.log(
        `${dir}: kept all ${res.kept} build units. None built before this job was marked as used, so either everything was built in this job or cargo isn't marking units (that needs a nightly toolchain).`,
      );
      continue;
    }
    let incremental = 0;
    for (const [profileDir, liveCrates] of res.liveCrates) {
      incremental += pruneOrphanedIncremental(profileDir, liveCrates);
    }
    console.log(
      `${dir}: kept ${res.kept} build units this job used, pruned ${res.pruned} it didn't and ${incremental} orphaned incremental director${incremental === 1 ? "y" : "ies"}.`,
    );
  }
  console.log(`Sticky disk: ${fmtFree(before)} -> ${fmtFree(readDiskUsage(stickyDir))}.`);
}

try {
  main();
} catch (err) {
  // Pruning is housekeeping: it must not turn a green job red.
  console.log(`::warning::sticky cache prune failed: ${err?.stack ?? err}`);
}
