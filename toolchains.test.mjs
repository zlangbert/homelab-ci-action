import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { linkDir } from "./filesystem.mjs";
import { markProfile } from "./fixtures.mjs";
import {
  pruneUnusedToolchains, readRustToolchainChannel, reconcileActiveRustToolchain,
  sameRustToolchain, touchToolchainStamp,
} from "./toolchains.mjs";

const DAY_MS = 86_400_000;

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

test("rust toolchain change detection clears dead compiler artifacts while keeping target/tmp", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sticky-tc-change-"));
  try {
    assert.equal(sameRustToolchain("nightly-2026-12-12-aarch64-apple-darwin", "nightly-2026-12-12"), true);
    assert.equal(sameRustToolchain("nightly-2026-12-12", "nightly-2026-12-12-aarch64-apple-darwin"), true);
    assert.equal(sameRustToolchain("nightly-2026-12-05-aarch64-apple-darwin", "nightly-2026-12-12"), false);
    assert.equal(sameRustToolchain("1.88.0-aarch64-apple-darwin", "1.89.0"), false);

    assert.equal(sameRustToolchain("nightly", "nightly-2026-12-23-x86_64-pc-windows-msvc"), false);
    assert.equal(sameRustToolchain("nightly", "nightly-x86_64-pc-windows-msvc"), true);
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
    markProfile(path.join(target, "debug"));
    markProfile(path.dirname(nestedBuild));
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

test("a short Rust channel keeps the active host install even when its stamp is old", (t) => {
  const disk = fs.mkdtempSync(path.join(os.tmpdir(), "sticky-active-"));
  t.after(() => fs.rmSync(disk, { recursive: true, force: true }));
  const toolchainsDir = path.join(disk, "toolchains");
  const stampsDir = path.join(disk, "stamps");
  const active = "nightly-2026-12-23-x86_64-pc-windows-msvc";
  for (const name of [active, "stable-x86_64-pc-windows-msvc"]) fs.mkdirSync(path.join(toolchainsDir, name), { recursive: true });
  touchToolchainStamp(stampsDir, active, Date.now() - 30 * DAY_MS);
  assert.deepEqual(pruneUnusedToolchains({
    toolchainsDir, stampsDir, activeNames: ["nightly-2026-12-23"], matches: sameRustToolchain,
  }), []);
  assert.ok(fs.existsSync(path.join(toolchainsDir, active)));
});

test("a linked toolchain stamp directory cannot trigger cleanup or overwrite files outside the disk", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sticky-stamps-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const disk = path.join(tmp, "disk");
  const outside = path.join(tmp, "elsewhere");
  linkDir(path.join(disk, "cache", ".toolchain-stamps"), outside);
  const stamp = path.join(outside, "rustup-active");
  fs.writeFileSync(stamp, "stable");
  const result = reconcileActiveRustToolchain({ stickyDir: disk, activeToolchain: "nightly" });
  assert.equal(result.changed, false);
  assert.equal(fs.readFileSync(stamp, "utf8"), "stable");
});
