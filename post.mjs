import fs from "node:fs";
import path from "node:path";
import {
  collectCargoTargetDirs,
  detectActiveToolchains,
  pruneCargoIncremental,
  pruneOrphanedIncremental,
  pruneUnusedCargoUnits,
  pruneUnusedToolchains,
  readDiskUsage,
  runHighWaterCleanup,
} from "./lib.mjs";

const GIB = 1024 ** 3;

function fmtUsage(u) {
  if (!u) return "unknown";
  return `${u.usedPct.toFixed(1)}% (${(u.freeBytes / GIB).toFixed(1)} GiB free)`;
}

/**
 * Removes the build units this job's cargo commands didn't use. Only after a job that passed: one
 * that failed or was cancelled part way never reached some of the units it would have used.
 */
function pruneUnusedCargo(stickyDir, targetDirs) {
  if (/^(false|0|off|no)$/i.test((process.env.INPUT_PRUNE_UNUSED_CARGO ?? "true").trim())) return;
  const status = (process.env.INPUT_JOB_STATUS ?? "").trim();
  if (status !== "success") {
    console.log(`Job status is "${status || "unknown"}": kept all Cargo build units (unused ones are pruned after a job that passed).`);
    return;
  }
  const since = Number(process.env.HOMELAB_CI_JOB_START_MS);
  if (!Number.isFinite(since) || since <= 0) {
    console.log("::warning::HOMELAB_CI_JOB_START_MS is not set, so unused Cargo build units can't be told apart. Nothing pruned.");
    return;
  }
  const before = readDiskUsage(stickyDir);
  let pruned = 0;
  for (const dir of targetDirs) {
    const res = pruneUnusedCargoUnits(dir, since);
    if (res.kept + res.pruned === 0) continue;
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
    pruned += res.pruned + incremental;
    console.log(
      `${dir}: kept ${res.kept} build units this job used, pruned ${res.pruned} it didn't and ${incremental} orphaned incremental director${incremental === 1 ? "y" : "ies"}.`,
    );
  }
  if (pruned > 0) console.log(`Sticky disk: ${fmtUsage(before)} -> ${fmtUsage(readDiskUsage(stickyDir))}.`);
}

function main() {
  const stickyDir = process.env.RUNS_ON_STICKYDISK_DIR ?? "";
  if (!stickyDir || !fs.existsSync(stickyDir)) return;

  const workspace = process.env.GITHUB_WORKSPACE || process.cwd();
  const targetDirs = collectCargoTargetDirs(stickyDir, {
    cargoTargetDir: process.env.CARGO_TARGET_DIR ?? "",
    workspace,
  });

  // 1. Prune the Cargo build units this job didn't use. First, so the valve below sees the result.
  try {
    pruneUnusedCargo(stickyDir, targetDirs);
  } catch (err) {
    // Housekeeping must not turn a green job red.
    console.log(`::warning::pruning unused Cargo build units failed: ${err?.stack ?? err}`);
  }

  // 2. Prune stale Cargo incremental session directories (never reused once superseded).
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

  // 3. Stamp active toolchains and prune unused rustup/zig toolchains past TTL.
  const toolchainDays = Number.parseInt(process.env.INPUT_TOOLCHAIN_TTL_DAYS ?? "14", 10);
  if (Number.isFinite(toolchainDays) && toolchainDays > 0) {
    const active = detectActiveToolchains({ stickyDir, workspace });
    const stampsRoot = path.join(stickyDir, "cache", ".toolchain-stamps");

    const rustupHome = process.env.RUSTUP_HOME || path.join(stickyDir, "cache", "rustup");
    const removedRust = pruneUnusedToolchains({
      toolchainsDir: path.join(rustupHome, "toolchains"),
      stampsDir: path.join(stampsRoot, "rustup"),
      activeNames: active.rustup,
      ttlDays: toolchainDays,
    });
    if (removedRust.length > 0) {
      console.log(
        `Pruned ${removedRust.length} unused rustup toolchain(s) older than ${toolchainDays}d: ${removedRust.join(", ")}`,
      );
      // Dead artifacts from a retired rustc linger in target/*/deps forever; sweep target/ once.
      for (const dir of targetDirs) {
        if (!fs.existsSync(dir)) continue;
        fs.rmSync(dir, { recursive: true, force: true });
        console.log(`Cleared ${dir} after rustup toolchain pruning to drop retired compiler artifacts.`);
      }
    }

    const removedZig = pruneUnusedToolchains({
      toolchainsDir: path.join(stickyDir, "cache", "zig", "toolchains"),
      stampsDir: path.join(stampsRoot, "zig"),
      activeNames: active.zig,
      ttlDays: toolchainDays,
    });
    if (removedZig.length > 0) {
      console.log(
        `Pruned ${removedZig.length} unused zig toolchain(s) older than ${toolchainDays}d: ${removedZig.join(", ")}`,
      );
    }
  }

  // 4. Tiered high-water mark safety valve to prevent ENOSPC and full-disk resets.
  const highWaterPct = Number.parseInt(process.env.INPUT_HIGH_WATER_PCT ?? "80", 10);
  if (Number.isFinite(highWaterPct) && highWaterPct > 0) {
    const res = runHighWaterCleanup({
      stickyDir,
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
