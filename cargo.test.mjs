import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  cargoMarksUnits, crateNameOfFingerprint, isNightlyCargoVersion,
  parseIncrementalDirName, pruneCargoIncremental, pruneOrphanedIncremental, pruneUnusedCargoUnits,
  resolveCargoPruneDirs,
} from "./cargo.mjs";
import { makeUnit, markProfile } from "./fixtures.mjs";

const DAY_MS = 86_400_000;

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
    markProfile(path.join(tmp, "debug"));
    markProfile(path.join(tmp, "aarch64-apple-darwin", "release"));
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

test("Cargo incremental and unused-unit pruning work across Linux and Windows target triples", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sticky-triples-"));
  try {
    const start = Date.now() - 60_000;
    const before = start - DAY_MS;
    const during = start + 30_000;
    const workRepo = path.join(tmp, "_work", "org", "repo");
    const target = path.join(workRepo, "target");

    const triples = ["aarch64-unknown-linux-gnu", "x86_64-unknown-linux-gnu", "x86_64-pc-windows-msvc", "aarch64-pc-windows-msvc"];
    for (const triple of triples) {
      const release = path.join(target, triple, "release");
      const stale = makeUnit(release, "serde", "aaaa", "lib-serde", { built: before });
      const reused = makeUnit(release, "serde", "bbbb", "lib-serde", { built: before, used: during });
      const oldInc = path.join(release, "incremental", "serde-old", "s-1-final");
      fs.mkdirSync(oldInc, { recursive: true });
      fs.utimesSync(oldInc, (Date.now() - 10 * DAY_MS) / 1000, (Date.now() - 10 * DAY_MS) / 1000);
      assert.equal(fs.existsSync(stale), true);
      assert.equal(fs.existsSync(reused), true);
    }

    assert.equal(pruneCargoIncremental(target, 3), triples.length);
    const res = pruneUnusedCargoUnits(target, start);
    assert.deepEqual([res.marked, res.pruned, res.kept], [true, triples.length, triples.length]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
