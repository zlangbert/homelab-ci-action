import fs from "node:fs";
import path from "node:path";
import {
  cargoMarksUnits,
  collectCargoTargetDirs,
  detectActiveToolchains,
  pruneCargoIncremental,
  pruneUnusedCargo,
  pruneUnusedToolchains,
  readDiskUsage,
  reconcileActiveRustToolchain,
  runHighWaterCleanup,
} from "./lib.mjs";

const GIB = 1024 ** 3;

function fmtUsage(u) {
  if (!u) return "unknown";
  return `${u.usedPct.toFixed(1)}% (${(u.freeBytes / GIB).toFixed(1)} GiB free)`;
}

function pruneUnusedCargoOnDisk(stickyDir, targetDirs, workspace) {
  if (/^(false|0|off|no)$/i.test((process.env.INPUT_PRUNE_UNUSED_CARGO ?? "true").trim())) return;
  const { marks, version } = cargoMarksUnits({ cwd: workspace });
  if (!marks && version) {
    console.log(`${version} (not marking units: pruning only where a reused unit carries a mark)`);
  }
  const before = readDiskUsage(stickyDir);
  const res = pruneUnusedCargo(targetDirs, { allowUnmarked: marks });
  if (res.pruned + res.incremental > 0) {
    console.log(`Sticky disk: ${fmtUsage(before)} -> ${fmtUsage(readDiskUsage(stickyDir))}.`);
  }
}

function main() {
  const stickyDir = process.env.RUNS_ON_STICKYDISK_DIR ?? "";
  if (!stickyDir || !fs.existsSync(stickyDir)) return;

  const workspace = process.env.GITHUB_WORKSPACE || process.cwd();
  const targetDirs = collectCargoTargetDirs(stickyDir, {
    cargoTargetDir: process.env.CARGO_TARGET_DIR ?? "",
    workspace,
  });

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

  const toolchainDays = Number.parseInt(process.env.INPUT_TOOLCHAIN_TTL_DAYS ?? "14", 10);
  const active = detectActiveToolchains({ stickyDir, workspace });
  if (active.rustup.length > 0) {
    reconcileActiveRustToolchain({
      stickyDir,
      activeToolchain: active.rustup[0],
      clearOnChange: false,
    });
  }
  if (Number.isFinite(toolchainDays) && toolchainDays > 0) {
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

    for (const { key, version } of JSON.parse(process.env.STATE_customToolchains ?? "[]")) {
      const removed = pruneUnusedToolchains({
        toolchainsDir: path.join(stickyDir, "cache", "custom-versions", key),
        stampsDir: path.join(stampsRoot, "custom", key),
        activeNames: [version],
        ttlDays: toolchainDays,
      });
      if (removed.length > 0) {
        console.log(`Pruned unused versions of ${key} older than ${toolchainDays}d: ${removed.join(", ")}`);
      }
    }
  }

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
