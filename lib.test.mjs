import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { linkDir, parseStickyCache, planStickyMappings, pruneCargoIncremental } from "./lib.mjs";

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

test("pruneCargoIncremental deletes stale sessions and keeps fresh ones", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sticky-prune-"));
  try {
    const stale = path.join(tmp, "debug", "incremental", "my_crate-abc", "s-old");
    const fresh = path.join(tmp, "debug", "incremental", "my_crate-abc", "s-new");
    fs.mkdirSync(stale, { recursive: true });
    fs.mkdirSync(fresh, { recursive: true });
    const now = Date.now();
    const tenDaysAgo = (now - 10 * 86_400_000) / 1000;
    fs.utimesSync(stale, tenDaysAgo, tenDaysAgo);

    const removed = pruneCargoIncremental(tmp, 3, now);
    assert.equal(removed, 1);
    assert.equal(fs.existsSync(stale), false);
    assert.equal(fs.existsSync(fresh), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
