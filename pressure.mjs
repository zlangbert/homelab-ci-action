import fs from "node:fs";
import { cacheDirectory } from "./filesystem.mjs";
import { clearAllCargoIncremental, clearCargoCompilerArtifacts } from "./cargo.mjs";

const GIB = 1024 ** 3;

export function fmtUsage(u) {
  if (!u) return "unknown";
  return `${u.usedPct.toFixed(1)}% (${(u.freeBytes / GIB).toFixed(1)} GiB free)`;
}

export function readDiskUsage(dir, statfs = fs.statfsSync) {
  if (!dir || !fs.existsSync(dir)) return null;
  try {
    const st = statfs(dir);
    const totalBytes = Number(st.blocks) * Number(st.bsize);
    const freeBytes = Number(st.bavail) * Number(st.bsize);
    if (!Number.isFinite(totalBytes) || totalBytes <= 0) return null;
    const usedBytes = Math.max(0, totalBytes - freeBytes);
    const usedPct = (usedBytes / totalBytes) * 100;
    return { totalBytes, freeBytes, usedBytes, usedPct };
  } catch {
    return null;
  }
}

/**
 * Once usage passes `highWaterPct`, or free space drops under `minFreeBytes`, sheds caches
 * cheapest-first until 5 points under it: incremental directories, then re-downloadable caches,
 * then compiler output at critical pressure after the build.
 */
export function runHighWaterCleanup({
  stickyDir,
  policy,
  targetDirs = [],
  highWaterPct = 80,
  criticalPct = 90,
  minFreeBytes = 20 * GIB,
  allowTier3 = true,
  statfs = fs.statfsSync,
}) {
  if (!stickyDir || highWaterPct <= 0) {
    return { triggered: false, initialUsage: null, finalUsage: null, actions: [] };
  }
  const initialUsage = readDiskUsage(stickyDir, statfs);
  if (!initialUsage) {
    return { triggered: false, initialUsage: null, finalUsage: null, actions: [] };
  }

  // A small disk is governed by percentage alone.
  const effectiveMinFree = initialUsage.totalBytes >= 40 * GIB ? minFreeBytes : 0;
  const targetPct = Math.max(0, highWaterPct - 5);

  const needsShedding = (u) =>
    u.usedPct >= highWaterPct || (effectiveMinFree > 0 && u.freeBytes < effectiveMinFree);
  const belowTarget = (u) =>
    u.usedPct < targetPct && (effectiveMinFree === 0 || u.freeBytes >= effectiveMinFree);
  const isCritical = (u) =>
    u.usedPct >= criticalPct || (effectiveMinFree > 0 && u.freeBytes < effectiveMinFree);

  if (!needsShedding(initialUsage)) {
    return { triggered: false, initialUsage, finalUsage: initialUsage, actions: [] };
  }

  const actions = [];
  let usage = initialUsage;

  // Tier 1
  const incRemoved = clearAllCargoIncremental(targetDirs);
  if (incRemoved > 0) {
    actions.push(`cleared ${incRemoved} Cargo incremental dir(s)`);
    usage = readDiskUsage(stickyDir, statfs) ?? usage;
    if (belowTarget(usage)) {
      return { triggered: true, initialUsage, finalUsage: usage, actions };
    }
  }

  // Only preset-owned directories can be evicted wholesale. Recheck the
  // components at eviction time in case a job replaced one with a link.
  const evict = (label) => {
    const dir = cacheDirectory(stickyDir, label);
    if (!dir) return;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      actions.push(`cleared cache/${label}`);
    } catch {
      return;
    }
    usage = readDiskUsage(stickyDir, statfs) ?? usage;
  };

  for (const label of policy.disposable) {
    evict(label);
    if (belowTarget(usage)) break;
  }

  if (allowTier3 && isCritical(usage) && !belowTarget(usage)) {
    if (policy.cargoTarget) {
      evict("cargo-target");
    } else {
      // A workspace or custom target can contain other, irreplaceable data.
      const removed = clearCargoCompilerArtifacts(targetDirs);
      if (removed) {
        actions.push(`cleared ${removed} Cargo compiler artifact dir(s)`);
        usage = readDiskUsage(stickyDir, statfs) ?? usage;
      }
    }
  }

  return { triggered: true, initialUsage, finalUsage: usage, actions };
}
