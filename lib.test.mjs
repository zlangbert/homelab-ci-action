import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  cargoMarksUnits,
  clearCargoCompilerArtifacts,
  collectCargoTargetDirs,
  crateNameOfFingerprint,
  isNightlyCargoVersion,
  linkDir,
  parseIncrementalDirName,
  parseStickyCache,
  planStickyMappings,
  pruneCargoIncremental,
  pruneOrphanedIncremental,
  pruneUnusedCargoUnits,
  pruneUnusedToolchains,
  readRustToolchainChannel,
  reconcileActiveRustToolchain,
  resolveCargoPruneDirs,
  runHighWaterCleanup,
  sameRustToolchain,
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

test("a custom version selects one directory under each path's versioned cache", () => {
  const plan = (line) => planStickyMappings(parseStickyCache(line), "/disk", { home: "/home" }).links;
  const plain = plan("custom,path=~/sdk")[0][1];
  const [sdk, tools] = plan("custom, path=~/sdk, path=~/tools, version=1.2.3");
  assert.equal(sdk[0], "/home/sdk");
  assert.equal(path.basename(sdk[1]), "1.2.3");
  assert.notEqual(path.dirname(sdk[1]), plain);
  assert.notEqual(path.dirname(sdk[1]), path.dirname(tools[1]));
  assert.deepEqual(plan("custom,version=1.2.3,path=~/sdk")[0], sdk);
  assert.notEqual(plan("custom,path=~/sdk,version=1.2.4")[0][1], sdk[1]);
});

test("a cache version must be a single non-hidden directory name", () => {
  for (const version of ["", ".", "..", ".private", "../escape", "a/b", "/root", "a\\b", "a,version=b"]) {
    assert.throws(() => parseStickyCache(`custom,path=~/sdk,version=${version}`), /version/);
  }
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
    const stale = path.join(tmp, "debug", "incremental", "my_crate-abc", "s-old-final");
    const staleLock = path.join(tmp, "debug", "incremental", "my_crate-abc", "s-old.lock");
    const fresh = path.join(tmp, "debug", "incremental", "my_crate-abc", "s-new-final");
    const freshLock = path.join(tmp, "debug", "incremental", "my_crate-abc", "s-new.lock");
    const nestedCrate = path.join(tmp, "aarch64-apple-darwin", "release", "incremental", "c-1-main");
    const nestedStale = path.join(nestedCrate, "s-old-final");
    const nestedLock = path.join(nestedCrate, "s-old.lock");
    const zombieCrate = path.join(tmp, "debug", "incremental", "zombie-xyz");
    const zombieLock = path.join(zombieCrate, "s-ancient.lock");
    fs.mkdirSync(stale, { recursive: true });
    fs.mkdirSync(fresh, { recursive: true });
    fs.mkdirSync(nestedStale, { recursive: true });
    fs.mkdirSync(zombieCrate, { recursive: true });
    for (const f of [staleLock, freshLock, nestedLock, zombieLock]) fs.writeFileSync(f, "");
    const now = Date.now();
    const tenDaysAgo = (now - 10 * DAY_MS) / 1000;
    for (const p of [stale, staleLock, nestedStale, nestedLock, zombieLock]) {
      fs.utimesSync(p, tenDaysAgo, tenDaysAgo);
    }

    const removed = pruneCargoIncremental(tmp, 3, now);
    assert.equal(removed, 2);
    assert.equal(fs.existsSync(stale), false);
    assert.equal(fs.existsSync(staleLock), false);
    assert.equal(fs.existsSync(nestedStale), false);
    assert.equal(fs.existsSync(nestedCrate), false);
    assert.equal(fs.existsSync(zombieCrate), false);
    assert.equal(fs.existsSync(fresh), true);
    assert.equal(fs.existsSync(freshLock), true);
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

test("runHighWaterCleanup with allowTier3=false never deletes target/", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sticky-hwm-pre-"));
  try {
    const target = path.join(tmp, "_work", "r", "r", "target");
    const build = path.join(target, "debug", "build", "hub");
    const inc = path.join(target, "debug", "incremental", "hub-abc-main");
    const regSrc = path.join(tmp, "cache", "cargo", "registry", "src");
    for (const d of [build, inc, regSrc]) fs.mkdirSync(d, { recursive: true });

    const statfs = () => {
      let freeGiB = 6; // 92.5% used on 80 GiB
      if (!fs.existsSync(path.join(target, "debug", "incremental"))) freeGiB += 2;
      if (!fs.existsSync(regSrc)) freeGiB += 2;
      return fakeStatfs(80, { value: freeGiB })();
    };

    const res = runHighWaterCleanup({
      stickyDir: tmp,
      targetDirs: [target],
      highWaterPct: 70,
      criticalPct: 90,
      allowTier3: false,
      statfs,
    });
    assert.equal(res.triggered, true);
    assert.equal(fs.existsSync(inc), false);
    assert.equal(fs.existsSync(regSrc), false);
    assert.equal(fs.existsSync(build), true, "pre-job cleanup must not wipe target/build");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("rust toolchain change detection clears dead compiler artifacts while keeping target/tmp", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sticky-tc-change-"));
  try {
    assert.equal(sameRustToolchain("nightly-2026-12-12-aarch64-apple-darwin", "nightly-2026-12-12"), true);
    assert.equal(sameRustToolchain("nightly-2026-12-12", "nightly-2026-12-12-aarch64-apple-darwin"), true);
    assert.equal(sameRustToolchain("nightly-2026-12-05-aarch64-apple-darwin", "nightly-2026-12-12"), false);
    assert.equal(sameRustToolchain("1.88.0-aarch64-apple-darwin", "1.89.0"), false);

    const ws = path.join(tmp, "repo");
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(ws, "rust-toolchain.toml"), '[toolchain]\nchannel = "nightly-2026-12-12"\n');
    assert.equal(readRustToolchainChannel(ws), "nightly-2026-12-12");

    const target = path.join(ws, "target");
    const buildDir = path.join(target, "debug", "build", "hub", "aaaa");
    const incDir = path.join(target, "debug", "incremental", "hub-abc-main");
    const nestedBuild = path.join(target, "aarch64-apple-darwin", "release", "deps");
    const tmpAsset = path.join(target, "tmp", "chrome-for-testing", "chrome");
    for (const d of [buildDir, incDir, nestedBuild, path.dirname(tmpAsset)]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(tmpAsset, "binary");

    // First run records the toolchain without clearing.
    const first = reconcileActiveRustToolchain({
      stickyDir: tmp,
      targetDirs: [target],
      activeToolchain: "nightly-2026-12-05-aarch64-apple-darwin",
    });
    assert.equal(first.changed, false);
    assert.equal(fs.existsSync(buildDir), true);

    // Matching short channel name does not clear.
    const same = reconcileActiveRustToolchain({
      stickyDir: tmp,
      targetDirs: [target],
      activeToolchain: "nightly-2026-12-05",
    });
    assert.equal(same.changed, false);
    assert.equal(fs.existsSync(buildDir), true);

    // Bumping to a new nightly clears compiler artifacts but preserves target/tmp.
    const bumped = reconcileActiveRustToolchain({
      stickyDir: tmp,
      targetDirs: [target],
      activeToolchain: "nightly-2026-12-12",
    });
    assert.equal(bumped.changed, true);
    assert.equal(bumped.cleared, 3);
    assert.equal(fs.existsSync(buildDir), false);
    assert.equal(fs.existsSync(incDir), false);
    assert.equal(fs.existsSync(nestedBuild), false);
    assert.equal(fs.existsSync(tmpAsset), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// A build unit as cargo lays it out: `built` is when it was compiled, `used` when cargo last marked it.
function makeUnit(profileDir, pkg, hash, kind, { built, used = built }) {
  const unit = path.join(profileDir, "build", pkg, hash);
  fs.mkdirSync(path.join(unit, "fingerprint"), { recursive: true });
  fs.mkdirSync(path.join(unit, "out"), { recursive: true });
  const json = path.join(unit, "fingerprint", `${kind}.json`);
  const mark = path.join(unit, "fingerprint", kind);
  fs.writeFileSync(json, "{}");
  fs.writeFileSync(mark, "0123456789abcdef");
  fs.writeFileSync(path.join(unit, "out", `lib${pkg}-${hash}.rlib`), "x");
  fs.utimesSync(json, built / 1000, built / 1000);
  fs.utimesSync(mark, used / 1000, used / 1000);
  return unit;
}

test("pruneUnusedCargoUnits removes units unmarked since the job began, in both profile layouts", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sticky-units-"));
  try {
    const start = Date.now() - 60_000;
    const before = start - DAY_MS;
    const during = start + 30_000;
    const debug = path.join(tmp, "debug");
    const release = path.join(tmp, "aarch64-apple-darwin", "release");

    const reused = makeUnit(debug, "serde", "aaaa", "lib-serde", { built: before, used: during });
    const rebuilt = makeUnit(debug, "hub", "bbbb", "lib-hub", { built: during });
    const stale = makeUnit(debug, "hub", "cccc", "lib-hub", { built: before });
    const stalePackage = makeUnit(debug, "ureq", "dddd", "lib-ureq", { built: before });
    const nestedStale = makeUnit(release, "hub", "eeee", "test-lib-hub", { built: before });
    const nestedReused = makeUnit(release, "hub", "ffff", "test-lib-hub", { built: before, used: during });
    const noFingerprint = path.join(debug, "build", "hub", "9999", "out");
    fs.mkdirSync(noFingerprint, { recursive: true });

    const res = pruneUnusedCargoUnits(tmp, start);
    assert.equal(res.marked, true);
    assert.equal(res.pruned, 3);
    assert.equal(res.kept, 3);
    for (const kept of [reused, rebuilt, nestedReused, noFingerprint]) assert.equal(fs.existsSync(kept), true);
    for (const gone of [stale, stalePackage, nestedStale]) assert.equal(fs.existsSync(gone), false);
    assert.equal(fs.existsSync(path.dirname(stalePackage)), false);
    assert.deepEqual([...res.liveCrates.get(debug)].sort(), [["hub", 1], ["serde", 1]]);
    assert.deepEqual([...res.liveCrates.get(release)], [["hub", 1]]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("pruneUnusedCargoUnits removes nothing when cargo marked no unit built before the job", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sticky-units-unmarked-"));
  try {
    const start = Date.now() - 60_000;
    const debug = path.join(tmp, "debug");
    // A stable toolchain: units are reused but never marked.
    const old = makeUnit(debug, "serde", "aaaa", "lib-serde", { built: start - DAY_MS });
    // A cold build: everything was compiled in this job.
    const fresh = makeUnit(debug, "hub", "bbbb", "lib-hub", { built: start + 30_000 });

    const res = pruneUnusedCargoUnits(tmp, start);
    assert.deepEqual([res.marked, res.pruned, res.kept], [false, 0, 2]);
    assert.equal(fs.existsSync(old), true);
    assert.equal(fs.existsSync(fresh), true);
    assert.equal(pruneUnusedCargoUnits(tmp, Number.NaN).pruned, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("pruneUnusedCargoUnits leaves the older deps/.fingerprint layout alone", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sticky-units-old-"));
  try {
    const start = Date.now() - 60_000;
    const old = (start - DAY_MS) / 1000;
    const debug = path.join(tmp, "debug");
    const files = [
      path.join(debug, ".fingerprint", "serde-aaaa", "lib-serde.json"),
      path.join(debug, "deps", "libserde-aaaa.rlib"),
      // Build scripts' output: one level short of `build/<package>/<hash>/fingerprint`.
      path.join(debug, "build", "serde-bbbb", "out", "generated.rs"),
      path.join(debug, "build", "serde-cccc", "build-script-build"),
    ];
    for (const file of files) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "x");
      fs.utimesSync(file, old, old);
    }
    makeUnit(debug, "hub", "dddd", "lib-hub", { built: start - DAY_MS, used: start + 30_000 });

    const res = pruneUnusedCargoUnits(tmp, start);
    assert.deepEqual([res.marked, res.pruned], [true, 0]);
    for (const file of files) assert.equal(fs.existsSync(file), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("pruneOrphanedIncremental keeps a crate's newest directories, one per live unit", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sticky-inc-orphans-"));
  try {
    const now = Date.now();
    const inc = (name, ageMin) => {
      const dir = path.join(tmp, "incremental", name);
      const session = path.join(dir, "s-abc-123");
      fs.mkdirSync(session, { recursive: true });
      const t = (now - ageMin * 60_000) / 1000;
      fs.utimesSync(session, t, t);
      fs.utimesSync(dir, t - 3600, t - 3600); // the directory itself is older than its last session
      return dir;
    };
    const hubNew = inc("hub-aaa", 5);
    const hubNewer = inc("hub-bbb", 1);
    const hubOld = inc("hub-ccc", 600);
    const hubOlder = inc("hub-ddd", 900);
    const removedCrate = inc("ureq-eee", 2);
    const underscored = inc("client_core-fff", 700);

    const live = new Map([["hub", 2], ["client_core", 3]]);
    assert.equal(pruneOrphanedIncremental(tmp, live), 3);
    for (const kept of [hubNew, hubNewer, underscored]) assert.equal(fs.existsSync(kept), true);
    for (const gone of [hubOld, hubOlder, removedCrate]) assert.equal(fs.existsSync(gone), false);
    assert.equal(pruneOrphanedIncremental(path.join(tmp, "missing"), live), 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("parseIncrementalDirName parses legacy, -main, and -lto rustc incremental directory names", () => {
  assert.deepEqual(parseIncrementalDirName("hub-08i3p3sl6x12f"), { crate: "hub", hash: "08i3p3sl6x12f" });
  assert.deepEqual(parseIncrementalDirName("client_core-0zloxd9iwj26o-main"), { crate: "client_core", hash: "0zloxd9iwj26o" });
  assert.deepEqual(parseIncrementalDirName("client_core-0zloxd9iwj26o-lto"), { crate: "client_core", hash: "0zloxd9iwj26o" });
  assert.deepEqual(parseIncrementalDirName("my_crate-abc123-thin-lto"), { crate: "my_crate", hash: "abc123" });
  for (const invalid of ["", "nohyphen", "-leading", "trailing-", "crate--main", "crate-hash-"]) {
    assert.equal(parseIncrementalDirName(invalid), null);
  }
});

test("pruneOrphanedIncremental handles nightly -main and -lto sibling directories and lock-only zombies", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sticky-inc-nightly-"));
  try {
    const now = Date.now();
    const inc = (name, ageMin) => {
      const dir = path.join(tmp, "incremental", name);
      const session = path.join(dir, "s-hpaj85t2lu-1cv9upm-final");
      fs.mkdirSync(session, { recursive: true });
      const t = (now - ageMin * 60_000) / 1000;
      fs.utimesSync(session, t, t);
      fs.utimesSync(dir, t - 3600, t - 3600);
      return dir;
    };

    // Crate `desktop` has 2 live units: lib (0hz3... -main only) and bin (0zlo... -main + -lto).
    // Plus 1 stale bin unit (old1... -main + -lto) and 1 legacy pre-2026-12-12 zombie dir with
    // only a .lock file whose directory mtime was bumped to `now` when its session was deleted.
    const libMain = inc("desktop-0hz3h2y9u2tra-main", 10);
    const binMain = inc("desktop-0zloxd9iwj26o-main", 5);
    const binLto = inc("desktop-0zloxd9iwj26o-lto", 4);
    const staleBinMain = inc("desktop-old1111111111-main", 600);
    const staleBinLto = inc("desktop-old1111111111-lto", 599);
    const legacyZombie = path.join(tmp, "incremental", "desktop-legacy0000000");
    fs.mkdirSync(legacyZombie, { recursive: true });
    fs.writeFileSync(path.join(legacyZombie, "s-hp3wdgpg2d-0yzer9j.lock"), "");
    const futureSec = (now + 60_000) / 1000;
    fs.utimesSync(legacyZombie, futureSec, futureSec);

    // Crate `client_core` has 1 live unit (-main) and 1 legacy <crate>-<hash> dir with a session.
    const coreMain = inc("client_core-1mosst2tj19gp-main", 2);
    const coreLegacy = inc("client_core-0qkh6gq0kz0qo", 300);

    // Removed crate `ureq` has both -main and -lto dirs; both must be pruned.
    const removedMain = inc("ureq-2z3ai4o1yhyuz-main", 1);
    const removedLto = inc("ureq-2z3ai4o1yhyuz-lto", 1);

    // Unrelated directory with no hyphen is left untouched.
    const unrelated = path.join(tmp, "incremental", "notes");
    fs.mkdirSync(unrelated, { recursive: true });

    const live = new Map([["desktop", 2], ["client_core", 1]]);
    const removed = pruneOrphanedIncremental(tmp, live);
    assert.equal(removed, 6);

    for (const kept of [libMain, binMain, binLto, coreMain, unrelated]) {
      assert.equal(fs.existsSync(kept), true, `expected kept: ${path.basename(kept)}`);
    }
    for (const gone of [staleBinMain, staleBinLto, legacyZombie, coreLegacy, removedMain, removedLto]) {
      assert.equal(fs.existsSync(gone), false, `expected pruned: ${path.basename(gone)}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("crateNameOfFingerprint maps a unit's fingerprint to the crate rustc compiles", () => {
  assert.equal(crateNameOfFingerprint("lib-client-core.json"), "client_core");
  assert.equal(crateNameOfFingerprint("test-lib-hub.json"), "hub");
  assert.equal(crateNameOfFingerprint("bin-speech-eval.json"), "speech_eval");
  assert.equal(crateNameOfFingerprint("test-integration-test-paired_by_key.json"), "paired_by_key");
  assert.equal(crateNameOfFingerprint("example-look.json"), "look");
  assert.equal(crateNameOfFingerprint("build-script-build-script-build.json"), "build_script_build");
  assert.equal(crateNameOfFingerprint("run-build-script-build-script-build.json"), null);
});

test("pruneUnusedCargoUnits with allowUnmarked prunes what a full rebuild superseded", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "prune-rebuild-"));
  try {
    const start = Date.now() - 60_000;
    const debug = path.join(tmp, "debug");
    const build = () => ({
      // A toolchain bump: every unit the job used was compiled in it, so none carries a mark.
      old: makeUnit(debug, "serde", "aaaa", "lib-serde", { built: start - DAY_MS }),
      oldPackage: makeUnit(debug, "ureq", "bbbb", "lib-ureq", { built: start - DAY_MS }),
      fresh: makeUnit(debug, "serde", "cccc", "lib-serde", { built: start + 30_000 }),
    });

    let units = build();
    const strict = pruneUnusedCargoUnits(tmp, start);
    assert.deepEqual([strict.marked, strict.held, strict.pruned, strict.kept], [false, true, 0, 3]);
    for (const unit of Object.values(units)) assert.equal(fs.existsSync(unit), true);

    units = build();
    const res = pruneUnusedCargoUnits(tmp, start, { allowUnmarked: true });
    assert.deepEqual([res.marked, res.held, res.pruned, res.kept], [false, false, 2, 1]);
    assert.equal(fs.existsSync(units.fresh), true);
    assert.equal(fs.existsSync(units.old), false);
    assert.equal(fs.existsSync(path.dirname(units.oldPackage)), false);
    assert.deepEqual([...res.liveCrates.get(debug)], [["serde", 1]]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("pruneUnusedCargoUnits with allowUnmarked removes nothing when the job used no unit", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "prune-untouched-"));
  try {
    const start = Date.now() - 60_000;
    const debug = path.join(tmp, "debug");
    // No cargo command ran against this directory, or all of them ran without marking.
    const units = [
      makeUnit(debug, "serde", "aaaa", "lib-serde", { built: start - DAY_MS }),
      makeUnit(debug, "hub", "bbbb", "lib-hub", { built: start - 2 * DAY_MS, used: start - DAY_MS }),
    ];
    const res = pruneUnusedCargoUnits(tmp, start, { allowUnmarked: true });
    assert.deepEqual([res.marked, res.held, res.pruned, res.kept], [false, true, 0, 2]);
    for (const unit of units) assert.equal(fs.existsSync(unit), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("isNightlyCargoVersion accepts only a cargo that honors unstable flags", () => {
  assert.equal(isNightlyCargoVersion("cargo 1.103.0-nightly (a1b2c3d4e 2026-12-01)\n"), true);
  assert.equal(isNightlyCargoVersion("cargo 1.103.0-dev"), true);
  assert.equal(isNightlyCargoVersion("cargo 1.101.0 (a1b2c3d4e 2026-10-20)"), false);
  assert.equal(isNightlyCargoVersion("cargo 1.102.0-beta.3 (a1b2c3d4e 2026-11-20)"), false);
  assert.equal(isNightlyCargoVersion("error: toolchain 'nightly' is not installed"), false);
  assert.equal(isNightlyCargoVersion(""), false);
  assert.equal(isNightlyCargoVersion(undefined), false);
});

test("cargoMarksUnits needs both the flag and a nightly cargo", () => {
  const nightly = () => "cargo 1.103.0-nightly (a1b2c3d4e 2026-12-01)";
  const stable = () => "cargo 1.101.0 (a1b2c3d4e 2026-10-20)";
  const on = { CARGO_UNSTABLE_MTIME_ON_USE: "true" };

  assert.equal(cargoMarksUnits({ env: on, readVersion: nightly }).marks, true);
  assert.equal(cargoMarksUnits({ env: on, readVersion: stable }).marks, false);
  assert.equal(cargoMarksUnits({ env: on, readVersion: () => "" }).marks, false);
  assert.equal(
    cargoMarksUnits({
      env: on,
      readVersion: () => {
        throw new Error("spawn cargo ENOENT");
      },
    }).marks,
    false,
  );
  // A job that turned the flag back off: cargo isn't asked.
  for (const env of [{}, { CARGO_UNSTABLE_MTIME_ON_USE: "false" }, { CARGO_UNSTABLE_MTIME_ON_USE: "" }]) {
    assert.equal(cargoMarksUnits({ env, readVersion: () => assert.fail("asked cargo") }).marks, false);
  }

  let seen;
  cargoMarksUnits({ cwd: "/repo", env: on, readVersion: (opts) => ((seen = opts), "") });
  assert.equal(seen.cwd, "/repo");
});

test("resolveCargoPruneDirs takes the input's lines, then cargo's environment, then target", () => {
  const at = { workspace: path.resolve("/w/repo"), home: path.resolve("/home/ci") };
  const under = (...parts) => path.join(at.workspace, ...parts);

  assert.deepEqual(resolveCargoPruneDirs("", { ...at, env: {} }), [under("target")]);
  assert.deepEqual(resolveCargoPruneDirs(undefined, { ...at, env: { CARGO_TARGET_DIR: "out" } }), [under("out")]);
  assert.deepEqual(
    resolveCargoPruneDirs("", { ...at, env: { CARGO_TARGET_DIR: "out", CARGO_BUILD_BUILD_DIR: "units" } }),
    [under("units")],
  );
  assert.deepEqual(
    resolveCargoPruneDirs("target/gpui-kit\r\n  # the kit\n\n~/shared-target\ntarget/gpui-kit\n", {
      ...at,
      env: { CARGO_TARGET_DIR: "ignored" },
    }),
    [under("target", "gpui-kit"), path.join(at.home, "shared-target")],
  );
  const absolute = path.resolve("/var/cache/target");
  assert.deepEqual(resolveCargoPruneDirs(absolute, { ...at, env: {} }), [absolute]);
});

// Runs the prune action's pre or main step as the runner would, with a `cargo` on PATH that
// reports `cargoVersion`.
function runPruneAction(tmp, step, inputs, { cargoVersion = "cargo 1.103.0-nightly (a1b2c3d4e 2026-12-01)", env = {} } = {}) {
  const bin = path.join(tmp, "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "cargo"), `#!/bin/sh\necho '${cargoVersion}'\n`, { mode: 0o755 });
  const envFile = path.join(tmp, "github_env");
  const outputFile = path.join(tmp, "github_output");
  for (const file of [envFile, outputFile]) if (!fs.existsSync(file)) fs.writeFileSync(file, "");
  const res = spawnSync(process.execPath, [path.join(import.meta.dirname, "prune", `${step}.mjs`)], {
    encoding: "utf8",
    env: {
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      GITHUB_WORKSPACE: tmp,
      GITHUB_ENV: envFile,
      GITHUB_OUTPUT: outputFile,
      ...Object.fromEntries(Object.entries(inputs).map(([k, v]) => [`INPUT_${k.toUpperCase()}`, v])),
      ...env,
    },
  });
  return {
    status: res.status,
    log: res.stdout + res.stderr,
    env: fs.readFileSync(envFile, "utf8"),
    output: fs.readFileSync(outputFile, "utf8"),
  };
}

const posixOnly = { skip: process.platform === "win32" && "the stand-in cargo is a shell script" };

test("prune action: the pre step exports cargo's flag and the job start, and keeps an earlier start", posixOnly, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "prune-action-start-"));
  try {
    const before = Date.now();
    const first = runPruneAction(tmp, "pre", { tools: "cargo" });
    assert.equal(first.status, 0, first.log);
    const vars = Object.fromEntries(first.env.trim().split("\n").map((line) => line.split("=")));
    assert.equal(vars.CARGO_UNSTABLE_MTIME_ON_USE, "true");
    assert.ok(Number(vars.HOMELAB_CI_JOB_START_MS) >= before && Number(vars.HOMELAB_CI_JOB_START_MS) <= Date.now());

    fs.writeFileSync(path.join(tmp, "github_env"), "");
    const second = runPruneAction(tmp, "pre", {}, { env: { HOMELAB_CI_JOB_START_MS: "1765300000000" } });
    assert.equal(second.status, 0, second.log);
    assert.equal(second.env, "CARGO_UNSTABLE_MTIME_ON_USE=true\n");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("prune action: prunes a full rebuild's leftovers on nightly, and holds on stable", posixOnly, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "prune-action-prune-"));
  try {
    const start = Date.now() - 60_000;
    const debug = path.join(tmp, "target", "gpui-kit", "debug");
    const build = () => ({
      old: makeUnit(debug, "serde", "aaaa", "lib-serde", { built: start - DAY_MS }),
      fresh: makeUnit(debug, "serde", "bbbb", "lib-serde", { built: start + 30_000 }),
    });
    const jobEnv = { HOMELAB_CI_JOB_START_MS: String(start), CARGO_UNSTABLE_MTIME_ON_USE: "true" };
    const inputs = { tools: "cargo", target_dirs: "target/gpui-kit", job_status: "success" };

    let units = build();
    const stable = runPruneAction(tmp, "main", inputs, { cargoVersion: "cargo 1.101.0 (a1b2c3d4e 2026-10-20)", env: jobEnv });
    assert.equal(stable.status, 0, stable.log);
    assert.match(stable.output, /^kept=2\npruned=0\n$/);
    assert.equal(fs.existsSync(units.old), true);

    // The flag turned off after the start step: a nightly alone isn't enough.
    const flagOff = runPruneAction(tmp, "main", inputs, { env: { ...jobEnv, CARGO_UNSTABLE_MTIME_ON_USE: "false" } });
    assert.match(flagOff.output, /kept=2\npruned=0\n$/);

    // A step failed and the prune step ran anyway.
    const failed = runPruneAction(tmp, "main", { ...inputs, job_status: "failure" }, { env: jobEnv });
    assert.equal(failed.status, 0, failed.log);
    assert.match(failed.log, /Job status is "failure": kept all/);
    assert.equal(fs.existsSync(units.old), true);

    // The pre step didn't run.
    const unstarted = runPruneAction(tmp, "main", inputs, { env: { CARGO_UNSTABLE_MTIME_ON_USE: "true" } });
    assert.equal(unstarted.status, 0, unstarted.log);
    assert.match(unstarted.log, /::warning::HOMELAB_CI_JOB_START_MS is not set/);
    assert.equal(fs.existsSync(units.old), true);

    fs.writeFileSync(path.join(tmp, "github_output"), "");
    const nightly = runPruneAction(tmp, "main", inputs, { env: jobEnv });
    assert.equal(nightly.status, 0, nightly.log);
    assert.equal(nightly.output, "kept=1\npruned=1\n");
    assert.match(nightly.log, /kept 1 build units this job used, pruned 1 it didn't/);
    assert.equal(fs.existsSync(units.fresh), true);
    assert.equal(fs.existsSync(units.old), false);

    const missing = runPruneAction(tmp, "main", { ...inputs, target_dirs: "nowhere" }, { env: jobEnv });
    assert.equal(missing.status, 0, missing.log);
    assert.match(missing.log, /nowhere: no build units found/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("prune action: a mistake in the workflow fails the step, anything else only warns", posixOnly, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "prune-action-errors-"));
  try {
    const badTool = runPruneAction(tmp, "pre", { tools: "cargo, bazel" });
    assert.equal(badTool.status, 1);
    assert.match(badTool.log, /::error::unsupported tool "bazel"/);
    assert.equal(badTool.env, "");

    // GITHUB_ENV can't be written: the job goes on, and the prune step will find no job start.
    const unwritable = runPruneAction(tmp, "pre", {}, { env: { GITHUB_ENV: tmp } });
    assert.equal(unwritable.status, 0, unwritable.log);
    assert.match(unwritable.log, /::warning::cache prune failed: .*EISDIR/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("sticky action reuses custom versions and retires only the unused ones", posixOnly, (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sticky-versions-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const sdk = path.join(tmp, "sdk");
  const run = (script, env) => {
    const result = spawnSync(process.execPath, [path.join(import.meta.dirname, script)], {
      encoding: "utf8",
      env: {
        HOME: tmp, GITHUB_WORKSPACE: tmp, RUNS_ON_STICKYDISK_DIR: tmp,
        INPUT_HIGH_WATER_PCT: "0", INPUT_PRUNE_UNUSED_CARGO: "false", ...env,
      },
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
  };
  const job = (version, days = "14") => {
    const state = path.join(tmp, "state");
    fs.writeFileSync(state, "");
    const inputs = { INPUT_STICKY_CACHE: `custom,path=~/sdk,version=${version}`, INPUT_TOOLCHAIN_TTL_DAYS: days };
    run("main.mjs", { ...inputs, GITHUB_STATE: state });
    const saved = {};
    for (const line of fs.readFileSync(state, "utf8").trim().split("\n")) {
      const [key, value] = line.split("=");
      saved[`STATE_${key}`] = value;
    }
    run("post.mjs", { ...inputs, ...saved });
    return fs.realpathSync(sdk);
  };

  const first = job("1.0");
  fs.writeFileSync(path.join(sdk, "tool"), "1.0");
  const second = job("2.0");
  assert.equal(fs.existsSync(path.join(sdk, "tool")), false);
  assert.equal(job("1.0"), first);
  assert.equal(fs.readFileSync(path.join(sdk, "tool"), "utf8"), "1.0");

  const old = new Date(Date.now() - 30 * DAY_MS);
  const stamps = path.join(tmp, "cache", ".toolchain-stamps");
  for (const name of fs.readdirSync(stamps, { recursive: true })) {
    fs.utimesSync(path.join(stamps, name), old, old);
  }
  job("1.0", "0");
  assert.ok(fs.existsSync(second));
  job("1.0");
  assert.ok(fs.existsSync(first));
  assert.ok(!fs.existsSync(second));
});

test("sticky action: main exports the job start, clears on toolchain bump, and post prunes full rebuilds on nightly", posixOnly, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sticky-action-"));
  try {
    const bin = path.join(tmp, "bin");
    fs.mkdirSync(bin, { recursive: true });
    const setCargo = (version) =>
      fs.writeFileSync(path.join(bin, "cargo"), `#!/bin/sh\necho '${version}'\n`, { mode: 0o755 });
    const run = (script, env) =>
      spawnSync(process.execPath, [path.join(import.meta.dirname, script)], {
        encoding: "utf8",
        env: {
          PATH: `${bin}${path.delimiter}${process.env.PATH}`,
          HOME: tmp,
          GITHUB_WORKSPACE: tmp,
          RUNS_ON_STICKYDISK_DIR: tmp,
          INPUT_HIGH_WATER_PCT: "0",
          ...env,
        },
      });
    const envFile = path.join(tmp, "github_env");
    fs.writeFileSync(envFile, "");
    fs.writeFileSync(path.join(tmp, "rust-toolchain.toml"), '[toolchain]\nchannel = "nightly-2026-12-05"\n');
    const main = run("main.mjs", { GITHUB_ENV: envFile, GITHUB_OUTPUT: path.join(tmp, "github_output") });
    assert.equal(main.status, 0, main.stderr);
    assert.match(fs.readFileSync(envFile, "utf8"), /^CARGO_UNSTABLE_MTIME_ON_USE=true\nHOMELAB_CI_JOB_START_MS=\d+\n$/);

    const start = Date.now() - 60_000;
    const targetDir = path.join(tmp, "cache", "cargo-target");
    const debug = path.join(targetDir, "debug");
    const tmpAsset = path.join(targetDir, "tmp", "chrome");
    fs.mkdirSync(path.dirname(tmpAsset), { recursive: true });
    fs.writeFileSync(tmpAsset, "keep");
    const old = makeUnit(debug, "serde", "aaaa", "lib-serde", { built: start - DAY_MS });
    const fresh = makeUnit(debug, "serde", "bbbb", "lib-serde", { built: start + 30_000 });
    const post = (extra = {}) =>
      run("post.mjs", {
        HOMELAB_CI_JOB_START_MS: String(start),
        CARGO_UNSTABLE_MTIME_ON_USE: "true",
        INPUT_JOB_STATUS: "success",
        INPUT_TOOLCHAIN_TTL_DAYS: "0",
        INPUT_HIGH_WATER_PCT: "0",
        ...extra,
      });

    // Stable cargo without a reuse mark: holds all units.
    setCargo("cargo 1.101.0 (a1b2c3d4e 2026-10-20)");
    const held = post();
    assert.equal(held.status, 0, held.stderr);
    assert.match(held.stdout, /kept all 2 build units\. None built before this job was marked/);
    assert.equal(fs.existsSync(old), true);

    // Nightly cargo after a full rebuild (no reuse mark): prunes superseded units on the first green run.
    setCargo("cargo 1.103.0-nightly (a1b2c3d4e 2026-12-12)");
    const pruned = post();
    assert.equal(pruned.status, 0, pruned.stderr);
    assert.match(pruned.stdout, /kept 1 build units this job used, pruned 1 it didn't and 0 orphaned incremental directories\.\nSticky disk: /);
    assert.equal(fs.existsSync(old), false);
    assert.equal(fs.existsSync(fresh), true);

    // Expiring an old rustup toolchain removes only the toolchain dir, not target/.
    const tcDir = path.join(tmp, "cache", "rustup", "toolchains");
    const oldTc = path.join(tcDir, "nightly-2026-11-01-aarch64-apple-darwin");
    const curTc = path.join(tcDir, "nightly-2026-12-05-aarch64-apple-darwin");
    fs.mkdirSync(oldTc, { recursive: true });
    fs.mkdirSync(curTc, { recursive: true });
    touchToolchainStamp(path.join(tmp, "cache", ".toolchain-stamps", "rustup"), "nightly-2026-11-01-aarch64-apple-darwin", start - 30 * DAY_MS);
    touchToolchainStamp(path.join(tmp, "cache", ".toolchain-stamps", "rustup"), "nightly-2026-12-05-aarch64-apple-darwin", start);
    const tcPost = post({ INPUT_TOOLCHAIN_TTL_DAYS: "14", INPUT_PRUNE_UNUSED_CARGO: "false" });
    assert.equal(tcPost.status, 0, tcPost.stderr);
    assert.equal(fs.existsSync(oldTc), false);
    assert.equal(fs.existsSync(curTc), true);
    assert.equal(fs.existsSync(fresh), true, "toolchain expiry must not wipe active target/");
    assert.equal(fs.existsSync(tmpAsset), true);

    // Bumping rust-toolchain.toml clears dead compiler artifacts in main.mjs before the build, keeping target/tmp.
    fs.writeFileSync(path.join(tmp, "rust-toolchain.toml"), '[toolchain]\nchannel = "nightly-2026-12-12"\n');
    const bumped = run("main.mjs", { GITHUB_ENV: envFile, GITHUB_OUTPUT: path.join(tmp, "github_output") });
    assert.equal(bumped.status, 0, bumped.stderr);
    assert.match(bumped.stdout, /Rust toolchain changed .* cleared \d+ Cargo compiler artifact dir\(s\) before build/);
    assert.equal(fs.existsSync(fresh), false);
    assert.equal(fs.existsSync(tmpAsset), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
