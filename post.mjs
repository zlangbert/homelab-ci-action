import fs from "node:fs";
import path from "node:path";
import { pruneCargoIncremental } from "./lib.mjs";

function main() {
  const stickyDir = process.env.RUNS_ON_STICKYDISK_DIR ?? "";
  if (!stickyDir || !fs.existsSync(stickyDir)) return;

  const days = Number.parseInt(process.env.INPUT_PRUNE_INCREMENTAL_DAYS ?? "3", 10);
  if (!Number.isFinite(days) || days <= 0) return;

  const candidates = new Set([
    process.env.CARGO_TARGET_DIR,
    path.join(stickyDir, "cache", "cargo-target"),
    process.env.GITHUB_WORKSPACE ? path.join(process.env.GITHUB_WORKSPACE, "target") : "",
  ]);

  let totalRemoved = 0;
  for (const dir of candidates) {
    if (!dir) continue;
    totalRemoved += pruneCargoIncremental(dir, days);
  }
  if (totalRemoved > 0) {
    console.log(`Pruned ${totalRemoved} Cargo incremental session director${totalRemoved === 1 ? "y" : "ies"} older than ${days}d for TRIM reclamation.`);
  }
}

main();
