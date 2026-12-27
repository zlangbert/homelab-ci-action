import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { collectCargoTargetDirs, parseStickyCache, planStickyMappings } from "./cache.mjs";
import { markProfile } from "./fixtures.mjs";
import { pruneCargoIncremental } from "./cargo.mjs";
import { linkDir } from "./filesystem.mjs";
import { runHighWaterCleanup } from "./pressure.mjs";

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

function policyFor(input) {
  return planStickyMappings(parseStickyCache(input), "/disk").policy;
}

const policy = policyFor("rust\nzig\nhomebrew");

test("collectCargoTargetDirs resolves a linked workspace under _work", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sticky-targets-"));
  try {
    const workRepo = path.join(tmp, "_work", "roundhouse", "roundhouse");
    const target = path.join(workRepo, "target");
    fs.mkdirSync(target, { recursive: true });

    const workspace = path.join(tmp, "linked-workspace");
    linkDir(workspace, workRepo);
    const dirs = collectCargoTargetDirs(tmp, { policy, workspace });
    assert.equal(dirs.length, 1);
    assert.equal(fs.realpathSync(dirs[0]), fs.realpathSync(target));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("sticky cleanup skips linked targets and incremental sessions outside the disk", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sticky-links-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const disk = path.join(tmp, "disk");
  const workspace = path.join(disk, "_work", "org", "repo");
  const outside = path.join(tmp, "outside");
  linkDir(path.join(workspace, "target"), outside);
  assert.deepEqual(collectCargoTargetDirs(disk, { policy, workspace, cargoTargetDir: disk }), []);
  linkDir(path.join(workspace, "target"), path.join(disk, "_work", "sibling"));
  assert.deepEqual(collectCargoTargetDirs(disk, { policy, workspace }), []);
  const plan = planStickyMappings(parseStickyCache("rust\ncustom,path=target"), disk, { workspace });
  const custom = plan.links.at(-1)[1];
  linkDir(path.join(workspace, "target"), custom);
  assert.deepEqual(collectCargoTargetDirs(disk, { policy, workspace }), []);
  const targetDirs = collectCargoTargetDirs(disk, { policy: plan.policy, workspace });
  assert.deepEqual(targetDirs, [fs.realpathSync.native(custom)]);
  fs.writeFileSync(path.join(custom, "keep"), "data");
  runHighWaterCleanup({ stickyDir: disk, policy: plan.policy, targetDirs, statfs: fakeStatfs(100, { value: 1 }) });
  assert.ok(fs.existsSync(path.join(custom, "keep")));
  const target = path.join(disk, "cache", "cargo-target");
  markProfile(path.join(target, "debug"));
  linkDir(path.join(target, "debug", "incremental"), outside);
  const stale = path.join(outside, "crate-abc", "s-old-final");
  fs.mkdirSync(stale, { recursive: true });
  assert.equal(pruneCargoIncremental(target, 1, Date.now() + 10 * DAY_MS), 0);
  assert.ok(fs.existsSync(stale));
  assert.throws(() => linkDir(target, path.join(target, "nested")), /Overlapping/);

  linkDir(path.join(disk, "cache", "zig"), outside);
  const cache = path.join(outside, "cache");
  fs.mkdirSync(cache);
  const statfs = fakeStatfs(100, { value: 1 });
  const { triggered, actions } = runHighWaterCleanup({ stickyDir: disk, policy, statfs });
  assert.ok(triggered);
  assert.deepEqual(actions, []);
  assert.ok(fs.existsSync(cache));
});

test("runHighWaterCleanup leaves caches alone below threshold", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sticky-hwm-ok-"));
  try {
    const target = path.join(tmp, "_work", "r", "r", "target");
    markProfile(path.join(target, "debug"));
    const inc = path.join(target, "debug", "incremental", "c", "s");
    const src = path.join(tmp, "cache", "cargo", "registry", "src");
    fs.mkdirSync(inc, { recursive: true });
    fs.mkdirSync(src, { recursive: true });

    const free = { value: 30 }; // 62.5% used on 80 GiB
    const res = runHighWaterCleanup({
      stickyDir: tmp,
      policy,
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
    markProfile(path.join(target, "debug"));
    const inc = path.join(target, "debug", "incremental");
    const regSrc = path.join(tmp, "cache", "cargo", "registry", "src");
    const zigCache = path.join(tmp, "cache", "zig", "cache");
    const brewCache = path.join(tmp, "cache", "homebrew");
    for (const d of [inc, regSrc, zigCache, brewCache]) fs.mkdirSync(d, { recursive: true });

    // Start at 82.5% used (14 GiB free on 80 GiB). Removing incremental frees 4 GiB (77.5% used),
    // removing cargo/registry/src frees 4 GiB (72.5% used < 75% target AND 22 GiB >= 20 GiB free) -> stops!
    const statfs = () => {
      let freeGiB = 14;
      if (!fs.existsSync(inc)) freeGiB += 4;
      if (!fs.existsSync(regSrc)) freeGiB += 4;
      if (!fs.existsSync(zigCache)) freeGiB += 4;
      return fakeStatfs(80, { value: freeGiB })();
    };

    const res = runHighWaterCleanup({
      stickyDir: tmp,
      policy,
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

test("runHighWaterCleanup clears compiler output at Tier 3 while preserving user files and toolchains", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sticky-hwm-tier3-"));
  try {
    const target = path.join(tmp, "_work", "r", "r", "target");
    markProfile(path.join(target, "debug"));
    const deps = path.join(target, "debug", "deps");
    const asset = path.join(target, "tmp", "tool", "build");
    fs.mkdirSync(asset, { recursive: true });
    const regSrc = path.join(tmp, "cache", "cargo", "registry", "src");
    const rustup = path.join(tmp, "cache", "rustup", "toolchains", "1.88.0");
    for (const d of [deps, regSrc, rustup]) fs.mkdirSync(d, { recursive: true });

    // Stuck at 92.5% used (6 GiB free) until compiler output is cleared.
    const statfs = () => {
      let freeGiB = 6;
      if (!fs.existsSync(regSrc)) freeGiB += 2;
      if (!fs.existsSync(deps)) freeGiB += 45;
      return fakeStatfs(80, { value: freeGiB })();
    };

    const res = runHighWaterCleanup({
      stickyDir: tmp,
      policy,
      targetDirs: [target],
      highWaterPct: 80,
      criticalPct: 90,
      statfs,
    });
    assert.equal(res.triggered, true);
    assert.equal(fs.existsSync(regSrc), false);
    assert.equal(fs.existsSync(deps), false);
    assert.ok(fs.existsSync(asset));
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
    markProfile(path.join(target, "debug"));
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
      policy,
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

test("critical pressure cannot promote a workspace, ancestor, sibling or foreign cache to a Cargo target", (t) => {
  const disk = fs.mkdtempSync(path.join(os.tmpdir(), "sticky-boundary-"));
  t.after(() => fs.rmSync(disk, { recursive: true, force: true }));
  const work = path.join(disk, "_work");
  const checkout = path.join(work, "org", "repo");
  const sibling = path.join(work, "org", "other", "target");
  const workspace = path.join(disk, "runner", "_work", "org", "repo");
  linkDir(path.join(disk, "runner", "_work"), work);
  const cache = path.join(disk, "cache", "rustup", "toolchains");
  const managed = path.join(disk, "cache", "cargo-target");
  const protectedDirs = [disk, work, path.dirname(checkout), checkout, sibling, cache, managed];
  for (const dir of protectedDirs) {
    markProfile(path.join(dir, "debug"));
    fs.mkdirSync(path.join(dir, "debug", "deps"));
  }
  linkDir(path.join(checkout, "other"), path.dirname(sibling));
  const statfs = fakeStatfs(100, { value: 5 });
  for (const cargoTargetDir of [
    ".", "..", "../..", disk, checkout, "../other/target", "other/target", cache, managed,
  ]) {
    const targetDirs = collectCargoTargetDirs(disk, { policy, workspace, cargoTargetDir });
    assert.deepEqual(targetDirs, [], cargoTargetDir);
    assert.deepEqual(runHighWaterCleanup({ stickyDir: disk, policy, targetDirs, statfs }).actions, []);
  }
  for (const dir of protectedDirs) assert.ok(fs.existsSync(path.join(dir, "debug", "deps")), dir);
});

test("a workspace target allows only Cargo artifacts to be shed, including a custom CARGO_TARGET_DIR", (t) => {
  const disk = fs.mkdtempSync(path.join(os.tmpdir(), "sticky-scoped-"));
  t.after(() => fs.rmSync(disk, { recursive: true, force: true }));
  const workspace = path.join(disk, "_work", "org", "repo");
  for (const cargoTargetDir of ["", "out"]) {
    const target = path.join(workspace, cargoTargetDir || "target");
    const profile = path.join(target, "debug");
    const assets = path.join(target, "assets", "build");
    const deps = path.join(profile, "deps");
    fs.mkdirSync(assets, { recursive: true });
    fs.mkdirSync(deps, { recursive: true });
    const targetDirs = collectCargoTargetDirs(disk, { policy, workspace, cargoTargetDir });
    assert.deepEqual(targetDirs, [fs.realpathSync.native(target)]);
    const cleanup = () => runHighWaterCleanup({ stickyDir: disk, policy, targetDirs, statfs: fakeStatfs(100, { value: 5 }) });
    assert.deepEqual(cleanup().actions, []);
    markProfile(profile);
    cleanup();
    assert.ok(!fs.existsSync(deps));
    assert.ok(fs.existsSync(assets));
  }
});

test("only the managed target preset permits whole-target eviction, never through a link", (t) => {
  const disk = fs.mkdtempSync(path.join(os.tmpdir(), "sticky-owned-"));
  t.after(() => fs.rmSync(disk, { recursive: true, force: true }));
  const workspace = path.join(disk, "_work", "org", "repo");
  const managed = path.join(disk, "cache", "cargo-target");
  const policy = policyFor("cargo-target");
  fs.mkdirSync(managed, { recursive: true });
  const targetDirs = collectCargoTargetDirs(disk, { policy, workspace, cargoTargetDir: "." });
  const cleanup = (allowTier3) => runHighWaterCleanup({
    stickyDir: disk, policy, targetDirs, statfs: fakeStatfs(100, { value: 1 }), allowTier3,
  });
  cleanup(false);
  assert.ok(fs.existsSync(managed));
  cleanup(true);
  assert.ok(!fs.existsSync(managed));
  linkDir(managed, workspace);
  markProfile(path.join(workspace, "debug"));
  const inc = path.join(workspace, "debug", "incremental");
  fs.mkdirSync(inc);
  assert.deepEqual(collectCargoTargetDirs(disk, { policy, workspace }), []);
  cleanup(true);
  assert.ok(fs.lstatSync(managed).isSymbolicLink());
  assert.ok(fs.existsSync(inc));
});

test("disk pressure in a Node job can only evict the selected npm cache", (t) => {
  const disk = fs.mkdtempSync(path.join(os.tmpdir(), "sticky-node-"));
  t.after(() => fs.rmSync(disk, { recursive: true, force: true }));
  for (const rel of ["npm", "zig/cache", "cargo/registry/src", "cargo-target", "custom", "go/mod"]) {
    fs.mkdirSync(path.join(disk, "cache", rel), { recursive: true });
  }
  const result = runHighWaterCleanup({ stickyDir: disk, policy: policyFor("node"), statfs: fakeStatfs(100, { value: 1 }) });
  assert.deepEqual(result.actions, ["cleared cache/npm"]);
  assert.ok(!fs.existsSync(path.join(disk, "cache", "npm")));
});
