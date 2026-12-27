import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { parseStickyCache, planStickyMappings } from "./cache.mjs";
import { linkDir } from "./filesystem.mjs";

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
  const plan = (line) => planStickyMappings(parseStickyCache(line), "/disk", { home: "/home", platform: "linux" }).links;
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
    platform: "darwin",
  });
  assert.equal(plan.envs.RUSTUP_HOME, "/Volumes/Sticky/cache/rustup");
  assert.equal(plan.envs.CARGO_HOME, "/Volumes/Sticky/cache/cargo");
  assert.equal(plan.envs.ZIG_GLOBAL_CACHE_DIR, "/Volumes/Sticky/cache/zig/cache");
  assert.equal(plan.envs.HOMEBREW_CACHE, "/Volumes/Sticky/cache/homebrew");
  assert.deepEqual(plan.addPaths, ["/Volumes/Sticky/cache/cargo/bin"]);
  assert.ok(plan.links.some(([t, s]) => t === "/Users/admin/.cargo/registry" && s === "/Volumes/Sticky/cache/cargo/registry"));
  assert.ok(plan.links.some(([t]) => t === "/Users/admin/work/repo/target"));
});

test("Windows uses the shared cache layout and exports only requested tool paths", () => {
  const plan = (input) => planStickyMappings(parseStickyCache(input), "S:\\CI", {
    home: "C:\\Users\\ci-runner",
    workspace: "C:\\actions-runner\\_work\\org\\repo",
    platform: "win32",
  });
  const tools = plan("rustup\r\nzig");
  assert.deepEqual(tools.envs, {
    RUSTUP_HOME: "S:\\CI\\cache\\rustup",
    CARGO_HOME: "S:\\CI\\cache\\cargo",
    ZIG_GLOBAL_CACHE_DIR: "S:\\CI\\cache\\zig\\cache",
  });
  assert.deepEqual(tools.addPaths, ["S:\\CI\\cache\\cargo\\bin"]);
  assert.deepEqual(tools.links, []);
  assert.deepEqual(tools.warnings, []);
  assert.equal(tools.policy.zig, false, "the Windows image owns the Zig installation");
  assert.ok(tools.policy.disposable.includes("zig/cache"));
  const other = plan("node\nbrew\nspm\ncustom,path=~\\sdk,path=build\\cache,version=1.2.3");
  assert.deepEqual(other.envs, { npm_config_cache: "S:\\CI\\cache\\npm" });
  assert.deepEqual(other.addPaths, []);
  assert.equal(other.warnings.length, 2);
  assert.deepEqual(other.links.map(([target]) => target), [
    "C:\\Users\\ci-runner\\sdk", "C:\\actions-runner\\_work\\org\\repo\\build\\cache",
  ]);
  for (const [, dir] of other.links) assert.match(dir, /^S:\\CI\\cache\\custom-versions\\[^\\]+\\1\.2\.3$/);
  const cargo = plan("cargo\nrust-target");
  assert.equal(cargo.envs.CARGO_TARGET_DIR, "S:\\CI\\cache\\cargo-target");
  assert.deepEqual(cargo.links[0], ["C:\\Users\\ci-runner\\.cargo\\registry", "S:\\CI\\cache\\cargo\\registry"]);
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
    linkDir(target, sticky); // repeated setup preserves a junction or symlink
    assert.equal(fs.realpathSync.native(target), fs.realpathSync.native(sticky));
    assert.equal(fs.readFileSync(path.join(target, "new.txt"), "utf8"), "from-work");
    assert.equal(fs.readFileSync(path.join(target, "keep.txt"), "utf8"), "from-sticky");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("planStickyMappings supports Linux /mnt/ci-sticky layout and skips macOS-only presets with warnings", () => {
  const entries = parseStickyCache(
    "rust\nrust-target\nrustup\nzig\ngo\nnode\npnpm\nbun\nuv\npython\nhomebrew\nxcode\nspm\ncustom,path=~/.cache/tool,version=1.0",
  );
  const linuxPlan = planStickyMappings(entries, "/mnt/ci-sticky", {
    home: "/home/runner",
    workspace: "/mnt/ci-sticky/_work/org/repo",
    platform: "linux",
  });
  assert.equal(linuxPlan.envs.CARGO_TARGET_DIR, "/mnt/ci-sticky/cache/cargo-target");
  assert.equal(linuxPlan.envs.RUSTUP_HOME, "/mnt/ci-sticky/cache/rustup");
  assert.equal(linuxPlan.envs.CARGO_HOME, "/mnt/ci-sticky/cache/cargo");
  assert.equal(linuxPlan.envs.ZIG_GLOBAL_CACHE_DIR, "/mnt/ci-sticky/cache/zig/cache");
  assert.equal(linuxPlan.envs.GOMODCACHE, "/mnt/ci-sticky/cache/go/mod");
  assert.equal(linuxPlan.envs.GOCACHE, "/mnt/ci-sticky/cache/go/build");
  assert.equal(linuxPlan.envs.npm_config_cache, "/mnt/ci-sticky/cache/npm");
  assert.equal(linuxPlan.envs.PNPM_STORE_DIR, "/mnt/ci-sticky/cache/pnpm-store");
  assert.equal(linuxPlan.envs.BUN_INSTALL_CACHE_DIR, "/mnt/ci-sticky/cache/bun");
  assert.equal(linuxPlan.envs.UV_CACHE_DIR, "/mnt/ci-sticky/cache/uv");
  assert.equal(linuxPlan.envs.PIP_CACHE_DIR, "/mnt/ci-sticky/cache/pip");
  assert.equal(linuxPlan.envs.HOMEBREW_CACHE, "/mnt/ci-sticky/cache/homebrew");
  assert.deepEqual(linuxPlan.addPaths, ["/mnt/ci-sticky/cache/cargo/bin"]);
  assert.ok(linuxPlan.links.some(([t, s]) => t === "/home/runner/.cargo/registry" && s === "/mnt/ci-sticky/cache/cargo/registry"));
  assert.ok(linuxPlan.links.some(([t, s]) => t === "/home/runner/.local/share/zig" && s === "/mnt/ci-sticky/cache/zig/toolchains"));
  assert.ok(linuxPlan.links.some(([t, s]) => t === "/home/runner/.cache/tool" && s.endsWith("/1.0")));
  assert.ok(!linuxPlan.links.some(([t]) => t.includes("/Library/")));
  assert.equal(linuxPlan.warnings.length, 2);
  assert.match(linuxPlan.warnings[0], /"xcode" is macOS-only; skipping on linux/);
  assert.match(linuxPlan.warnings[1], /"spm" is macOS-only; skipping on linux/);

  const macPlan = planStickyMappings(parseStickyCache("xcode\nspm"), "/Volumes/Sticky", {
    home: "/Users/admin",
    workspace: "/Volumes/Sticky/_work/org/repo",
    platform: "darwin",
  });
  assert.equal(macPlan.warnings.length, 0);
  assert.equal(macPlan.links.length, 4);
  assert.ok(macPlan.links.some(([t]) => t === "/Users/admin/Library/Developer/Xcode/DerivedData"));
  assert.ok(macPlan.links.some(([t]) => t === "/Users/admin/Library/Caches/org.swift.swiftpm"));
});
