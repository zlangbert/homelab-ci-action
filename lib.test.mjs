import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  collectCargoTargetDirs,
  linkDir,
  parseStickyCache,
  planStickyMappings,
  pruneCargoIncremental,
  pruneUnusedToolchains,
  runHighWaterCleanup,
  touchToolchainStamp,
} from "./lib.mjs";

const GIB = 1024 ** 3;
const DAY_MS = 86_400_000;

function fakeStatfs(totalGiB, freeGiBRef) {
  const bsize = 4096;
  const blocks = Math.round((totalGiB * GIB) / bsize);
  return () => ({
    bsize,
    blocks,
    bfree: Math.round((freeGiBRef.value * GIB) / bsize),
    bavail: Math.round((freeGiBRef.value * GIB) / bsize),
  });
}

test("parseStickyCache handles presets, comments, and custom paths", () => {
  const parsed = parseStickyCache(`
    # Rust caches
    rust
    rust-target
    zig
    custom,path=target,path=~/.cache/my-tool
  `);
  assert.deepEqual(parsed, [
    { mode: "rust", paths: [] },
    { mode: "rust-target", paths: [] },
    { mode: "zig", paths: [] },
    { mode: "custom", paths: ["target", "~/.cache/my-tool"] },
  ]);
});

test("planStickyMappings produces expected links and env vars", () => {
  const entries = parseStickyCache("rust\nrustup\nzig\nhomebrew\ncustom,path=target");
  const plan = planStickyMappings(entries, "/Volumes/Sticky", {
    home: "/Users/admin",
    workspace: "/Users/admin/work/repo",
  });
  assert.equal(plan.envs.RUSTUP_HOME, "/Volumes/Sticky/cache/rustup");
  assert.equal(plan.envs.CARGO_HOME, "/Volumes/Sticky/cache/cargo");
  assert.equal(plan.envs.ZIG_GLOBAL_CACHE_DIR, "/Volumes/Sticky/cache/zig/cache");
  assert.equal(plan.envs.HOMEBREW_CACHE, "/Volumes/Sticky/cache/homebrew");
  assert.deepEqual(plan.addPaths, ["/Volumes/Sticky/cache/cargo/bin"]);
  assert.ok(plan.links.some(([t, s]) => t === "/Users/admin/.cargo/registry" && s === "/Volumes/Sticky/cache/cargo/registry"));
  assert.ok(plan.links.some(([t]) => t === "/Users/admin/work/repo/target"));
});

test("linkDir migrates existing files without overwriting sticky copies", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sticky-action-"));
  try {
    const target = path.join(tmp, "work", "target");
    const sticky = path.join(tmp, "sticky", "target");
    fs.mkdirSync(target, { recursive: true });
    fs.mkdirSync(sticky, { recursive: true });
    fs.writeFileSync(path.join(target, "new.txt"), "from-work");
    fs.writeFileSync(path.join(target, "keep.txt"), "from-work");
    fs.writeFileSync(path.join(sticky, "keep.txt"), "from-sticky");

    linkDir(target, sticky);

    assert.ok(fs.lstatSync(target).isSymbolicLink());
    assert.equal(fs.readlinkSync(target), sticky);
    assert.equal(fs.readFileSync(path.join(target, "new.txt"), "utf8"), "from-work");
    assert.equal(fs.readFileSync(path.join(target, "keep.txt"), "utf8"), "from-sticky");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("pruneCargoIncremental deletes stale sessions across direct and target-triple profiles", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sticky-prune-"));
  try {
    const stale = path.join(tmp, "debug", "incremental", "my_crate-abc", "s-old");
    const fresh = path.join(tmp, "debug", "incremental", "my_crate-abc", "s-new");
    const nestedStale = path.join(tmp, "aarch64-apple-darwin", "release", "incremental", "c-1", "s-old");
    fs.mkdirSync(stale, { recursive: true });
    fs.mkdirSync(fresh, { recursive: true });
    fs.mkdirSync(nestedStale, { recursive: true });
    const now = Date.now();
    const tenDaysAgo = (now - 10 * DAY_MS) / 1000;
    fs.utimesSync(stale, tenDaysAgo, tenDaysAgo);
    fs.utimesSync(nestedStale, tenDaysAgo, tenDaysAgo);

    const removed = pruneCargoIncremental(tmp, 3, now);
    assert.equal(removed, 2);
    assert.equal(fs.existsSync(stale), false);
    assert.equal(fs.existsSync(nestedStale), false);
    assert.equal(fs.existsSync(fresh), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("collectCargoTargetDirs deduplicates symlinked workspace target under _work", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sticky-targets-"));
  try {
    const workRepo = path.join(tmp, "_work", "roundhouse", "roundhouse");
    const target = path.join(workRepo, "target");
    fs.mkdirSync(target, { recursive: true });

    const dirs = collectCargoTargetDirs(tmp, { workspace: workRepo });
    assert.equal(dirs.length, 1);
    assert.equal(fs.realpathSync(dirs[0]), fs.realpathSync(target));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("pruneUnusedToolchains keeps active and recently-used toolchains, prunes stale, never deletes last", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sticky-tc-"));
  try {
    const tcDir = path.join(tmp, "toolchains");
    const stampsDir = path.join(tmp, "stamps");
    for (const name of ["1.87.0-aarch64", "1.88.0-aarch64", "nightly-2026-12-01-aarch64"]) {
      fs.mkdirSync(path.join(tcDir, name), { recursive: true });
    }
    const now = Date.now();
    touchToolchainStamp(stampsDir, "1.87.0-aarch64", now - 20 * DAY_MS);
    touchToolchainStamp(stampsDir, "nightly-2026-12-01-aarch64", now - 3 * DAY_MS);

    const removed = pruneUnusedToolchains({
      toolchainsDir: tcDir,
      stampsDir,
      activeNames: ["1.88.0-aarch64"],
      ttlDays: 14,
      nowMs: now,
    });
    assert.deepEqual(removed, ["1.87.0-aarch64"]);
    assert.equal(fs.existsSync(path.join(tcDir, "1.87.0-aarch64")), false);
    assert.equal(fs.existsSync(path.join(tcDir, "1.88.0-aarch64")), true);
    assert.equal(fs.existsSync(path.join(tcDir, "nightly-2026-12-01-aarch64")), true);

    // Never delete the sole remaining toolchain even if stale and activeNames is empty.
    fs.rmSync(path.join(tcDir, "nightly-2026-12-01-aarch64"), { recursive: true, force: true });
    touchToolchainStamp(stampsDir, "1.88.0-aarch64", now - 30 * DAY_MS);
    const removedLast = pruneUnusedToolchains({
      toolchainsDir: tcDir,
      stampsDir,
      activeNames: [],
      ttlDays: 14,
      nowMs: now,
    });
    assert.deepEqual(removedLast, []);
    assert.equal(fs.existsSync(path.join(tcDir, "1.88.0-aarch64")), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("runHighWaterCleanup leaves caches alone below threshold", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sticky-hwm-ok-"));
  try {
    const target = path.join(tmp, "_work", "r", "r", "target");
    const inc = path.join(target, "debug", "incremental", "c", "s");
    const src = path.join(tmp, "cache", "cargo", "registry", "src");
    fs.mkdirSync(inc, { recursive: true });
    fs.mkdirSync(src, { recursive: true });

    const free = { value: 30 }; // 62.5% used on 80 GiB
    const res = runHighWaterCleanup({
      stickyDir: tmp,
      targetDirs: [target],
      highWaterPct: 80,
      statfs: fakeStatfs(80, free),
    });
    assert.equal(res.triggered, false);
    assert.equal(fs.existsSync(inc), true);
    assert.equal(fs.existsSync(src), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("runHighWaterCleanup sheds cheapest tiers first and stops once below hysteresis target", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sticky-hwm-tier2-"));
  try {
    const target = path.join(tmp, "_work", "r", "r", "target");
    const inc = path.join(target, "debug", "incremental");
    const regSrc = path.join(tmp, "cache", "cargo", "registry", "src");
    const zigCache = path.join(tmp, "cache", "zig", "cache");
    const brewCache = path.join(tmp, "cache", "homebrew");
    for (const d of [inc, regSrc, zigCache, brewCache]) fs.mkdirSync(d, { recursive: true });

    // Start at 82.5% used (14 GiB free on 80 GiB). Removing incremental frees 4 GiB (77.5% used),
    // removing cargo/registry/src frees 4 GiB (72.5% used < 75% target AND 22 GiB >= 16 GiB free) -> stops!
    const statfs = () => {
      let freeGiB = 14;
      if (!fs.existsSync(inc)) freeGiB += 4;
      if (!fs.existsSync(regSrc)) freeGiB += 4;
      if (!fs.existsSync(zigCache)) freeGiB += 4;
      return fakeStatfs(80, { value: freeGiB })();
    };

    const res = runHighWaterCleanup({
      stickyDir: tmp,
      targetDirs: [target],
      highWaterPct: 80,
      statfs,
    });
    assert.equal(res.triggered, true);
    assert.equal(fs.existsSync(inc), false);
    assert.equal(fs.existsSync(regSrc), false);
    assert.equal(fs.existsSync(zigCache), true, "should stop once below 75% target");
    assert.equal(fs.existsSync(brewCache), true);
    assert.equal(fs.existsSync(target), true, "must not clear target/ when Tier 1+2 recovered space");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("runHighWaterCleanup clears target/ at Tier 3 while keeping toolchains intact", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sticky-hwm-tier3-"));
  try {
    const target = path.join(tmp, "_work", "r", "r", "target");
    const deps = path.join(target, "debug", "deps");
    const regSrc = path.join(tmp, "cache", "cargo", "registry", "src");
    const rustup = path.join(tmp, "cache", "rustup", "toolchains", "1.88.0");
    for (const d of [deps, regSrc, rustup]) fs.mkdirSync(d, { recursive: true });

    // Stuck at 92.5% used (6 GiB free) until target/ is cleared.
    const statfs = () => {
      let freeGiB = 6;
      if (!fs.existsSync(regSrc)) freeGiB += 2;
      if (!fs.existsSync(target)) freeGiB += 45;
      return fakeStatfs(80, { value: freeGiB })();
    };

    const res = runHighWaterCleanup({
      stickyDir: tmp,
      targetDirs: [target],
      highWaterPct: 80,
      criticalPct: 90,
      statfs,
    });
    assert.equal(res.triggered, true);
    assert.equal(fs.existsSync(regSrc), false);
    assert.equal(fs.existsSync(target), false);
    assert.equal(fs.existsSync(rustup), true, "must never delete toolchains in high-water valve");
    assert.ok(res.finalUsage.usedPct < 50);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
