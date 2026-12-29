import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { makeUnit, markProfile } from "./fixtures.mjs";
import { touchToolchainStamp } from "./toolchains.mjs";

const DAY_MS = 86_400_000;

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

function runSticky(tmp, script, env) {
  return spawnSync(process.execPath, [path.join(import.meta.dirname, script)], {
    encoding: "utf8",
    env: {
      HOME: tmp, USERPROFILE: tmp, GITHUB_WORKSPACE: tmp, RUNS_ON_STICKYDISK_DIR: tmp,
      INPUT_HIGH_WATER_PCT: "0", INPUT_PRUNE_UNUSED_CARGO: "false", ...env,
    },
  });
}

function readState(file) {
  const saved = {};
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean)) {
    const i = line.indexOf("=");
    saved["STATE_" + line.slice(0, i)] = line.slice(i + 1);
  }
  return saved;
}

test("sticky post only prunes after successful setup, including jobs with a failed build", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sticky-setup-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const workspace = path.join(tmp, "_work", "org", "repo");
  markProfile(path.join(workspace, "target", "debug"));
  const stale = path.join(workspace, "target", "debug", "incremental", "crate-abc", "s-old-final");
  fs.mkdirSync(stale, { recursive: true });
  const old = new Date(Date.now() - 10 * DAY_MS);
  fs.utimesSync(stale, old, old);
  const state = path.join(tmp, "state");
  const env = { GITHUB_STATE: state, GITHUB_WORKSPACE: workspace, INPUT_STICKY_CACHE: "rustup" };
  const setup = (extra, expected) => {
    fs.writeFileSync(state, "");
    const result = runSticky(tmp, "main.mjs", { ...env, ...extra });
    assert.equal(result.status, expected, result.stderr);
    const post = runSticky(tmp, "post.mjs", { GITHUB_WORKSPACE: workspace, ...extra, ...readState(state), INPUT_JOB_STATUS: "failure" });
    assert.equal(post.status, 0, post.stderr);
  };
  setup({ RUNS_ON_STICKYDISK_UNAVAILABLE_FILE: state }, 0);
  assert.ok(fs.existsSync(stale));
  setup({ RUNS_ON_STICKYDISK_UNAVAILABLE_FILE: state, INPUT_FAIL_IF_UNAVAILABLE: "true" }, 1);
  assert.ok(fs.existsSync(stale));
  setup({ INPUT_STICKY_CACHE: "unsupported" }, 1);
  assert.ok(fs.existsSync(stale));
  setup({ INPUT_PRUNE_INCREMENTAL_DAYS: "0" }, 0);
  assert.ok(fs.existsSync(stale));
  const envFile = path.join(tmp, "env");
  const pathFile = path.join(tmp, "path");
  setup({ GITHUB_ENV: envFile, GITHUB_PATH: pathFile }, 0);
  assert.ok(!fs.existsSync(stale));
  const lines = fs.readFileSync(envFile, "utf8").split("\n");
  assert.ok(lines.includes("CARGO_HOME=" + path.join(tmp, "cache", "cargo")));
  assert.ok(lines.includes("RUSTUP_HOME=" + path.join(tmp, "cache", "rustup")));
  assert.equal(fs.readFileSync(pathFile, "utf8").trim(), path.join(tmp, "cache", "cargo", "bin"));
});

test("sticky post prunes unused units on failure only with evidence of Cargo use", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sticky-failure-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const workspace = path.join(tmp, "_work", "org", "repo");
  const profile = path.join(workspace, "target", "debug");
  const start = Date.now() - 60_000;
  const built = start - DAY_MS;
  const stale = makeUnit(profile, "app", "aaaa", "test-lib-app", { built });
  const orphan = path.join(profile, "incremental", "app-aaaa");
  fs.mkdirSync(path.join(orphan, "s-recent-final"), { recursive: true });
  const state = path.join(tmp, "state");
  const setup = runSticky(tmp, "main.mjs", { GITHUB_WORKSPACE: workspace, GITHUB_STATE: state, INPUT_STICKY_CACHE: "rust" });
  assert.equal(setup.status, 0, setup.stderr);
  const saved = readState(state);
  const post = (extra = {}) => {
    const result = runSticky(tmp, "post.mjs", {
      ...saved, GITHUB_WORKSPACE: workspace, INPUT_PRUNE_UNUSED_CARGO: "true",
      HOMELAB_CI_JOB_START_MS: String(start), INPUT_JOB_STATUS: "failure", ...extra,
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };

  // Without a known marking toolchain, a fresh build alone is insufficient.
  const fresh = makeUnit(profile, "core", "bbbb", "lib-core", { built: start + 30_000 });
  assert.match(post(), /kept all 2 build units/);
  const reused = makeUnit(profile, "serde", "cccc", "lib-serde", { built, used: start + 30_000 });
  for (const status of ["cancelled", "skipped", "unexpected", ""]) {
    assert.match(post({ INPUT_JOB_STATUS: status }), /kept all Cargo build units/);
  }
  post({ INPUT_PRUNE_UNUSED_CARGO: "false" });
  post({ HOMELAB_CI_JOB_START_MS: "" });
  assert.ok(fs.existsSync(stale));
  assert.ok(fs.existsSync(orphan));

  assert.match(post(), /kept 2 build units this job used, pruned 1 it didn't and 1 orphaned incremental directory/);
  assert.ok(fs.existsSync(fresh));
  assert.ok(fs.existsSync(reused));
  assert.ok(!fs.existsSync(stale));
  assert.ok(!fs.existsSync(orphan));
});

test("sticky action reuses custom versions and retires only the unused ones", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sticky-versions-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const sdk = path.join(tmp, "sdk");
  const run = (script, env) => {
    const result = runSticky(tmp, script, env);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  };
  const job = (version, days = "14") => {
    const state = path.join(tmp, "state");
    fs.writeFileSync(state, "");
    const inputs = { INPUT_STICKY_CACHE: `custom,path=~/sdk,version=${version}`, INPUT_TOOLCHAIN_TTL_DAYS: days };
    run("main.mjs", { ...inputs, GITHUB_STATE: state });
    run("post.mjs", { ...inputs, ...readState(state) });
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
          INPUT_STICKY_CACHE: "rustup\nrust-target",
          INPUT_HIGH_WATER_PCT: "0",
          ...env,
        },
      });
    const envFile = path.join(tmp, "github_env");
    fs.writeFileSync(envFile, "");
    fs.writeFileSync(path.join(tmp, "rust-toolchain.toml"), '[toolchain]\nchannel = "nightly-2026-12-05"\n');
    const state = path.join(tmp, "state");
    const main = run("main.mjs", { GITHUB_ENV: envFile, GITHUB_STATE: state, GITHUB_OUTPUT: path.join(tmp, "github_output") });
    assert.equal(main.status, 0, main.stderr);
    assert.match(fs.readFileSync(envFile, "utf8"), /CARGO_UNSTABLE_MTIME_ON_USE=true\nHOMELAB_CI_JOB_START_MS=\d+\n$/);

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
        ...readState(state),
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

    // Nightly cargo after a full rebuild (no reuse mark): prune on either outcome, but only if Cargo ran.
    setCargo("cargo 1.103.0-nightly (a1b2c3d4e 2026-12-12)");
    const unused = post({ INPUT_JOB_STATUS: "failure", HOMELAB_CI_JOB_START_MS: String(Date.now()) });
    assert.match(unused.stdout, /No cargo command has used them/);
    assert.ok(fs.existsSync(old));
    const failed = post({ INPUT_JOB_STATUS: "failure" });
    assert.equal(failed.status, 0, failed.stderr);
    assert.ok(!fs.existsSync(old));
    assert.ok(fs.existsSync(fresh));

    makeUnit(debug, "serde", "aaaa", "lib-serde", { built: start - DAY_MS });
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

test("setup and post only export, probe and clean up tools chosen in setup", posixOnly, (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sticky-policy-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const workspace = path.join(tmp, "_work", "org", "repo");
  const profile = path.join(workspace, "target", "debug");
  const stale = path.join(profile, "incremental", "crate-abc", "s-old-final");
  markProfile(profile);
  const old = new Date(Date.now() - 30 * DAY_MS);
  const bin = path.join(tmp, "bin");
  fs.mkdirSync(bin);
  for (const tool of ["cargo", "rustup", "zig"]) {
    fs.writeFileSync(path.join(bin, tool), `#!/bin/sh\necho ${tool} >> "$HOME/probes"\necho current\n`, { mode: 0o755 });
  }
  const probes = path.join(tmp, "probes");
  const state = path.join(tmp, "state");
  const exports = path.join(tmp, "env");
  const tools = ["zig", "rustup"];
  const toolDir = (tool, version) => path.join(tmp, "cache", tool, "toolchains", version);
  const env = { PATH: bin, GITHUB_WORKSPACE: workspace, GITHUB_STATE: state, GITHUB_ENV: exports };
  for (const [preset, expected] of [
    ["", []], ["node", []], ["custom,path=~/sdk,version=1.0", []], ["zig", ["zig"]],
    ["rust", ["cargo", "rustup"]], ["cargo", ["cargo", "rustup"]], ["rustup", ["cargo", "rustup"]],
    ["rust-target", ["cargo", "rustup"]], ["cargo-target", ["cargo", "rustup"]],
  ]) {
    for (const file of [state, exports, probes]) fs.writeFileSync(file, "");
    fs.mkdirSync(stale, { recursive: true });
    fs.utimesSync(stale, old, old);
    for (const tool of tools) {
      fs.mkdirSync(toolDir(tool, "current"), { recursive: true });
      fs.mkdirSync(toolDir(tool, "old"), { recursive: true });
      fs.utimesSync(toolDir(tool, "old"), old, old);
    }
    const main = runSticky(tmp, "main.mjs", { ...env, INPUT_STICKY_CACHE: preset });
    assert.equal(main.status, 0, main.stderr);
    const vars = fs.readFileSync(exports, "utf8");
    for (const name of ["CARGO_UNSTABLE_MTIME_ON_USE", "HOMELAB_CI_JOB_START_MS"]) {
      assert.equal(vars.includes(name), expected.includes("cargo"), preset);
    }
    const post = runSticky(tmp, "post.mjs", {
      ...env, ...readState(state), INPUT_STICKY_CACHE: "rustup\nzig", INPUT_JOB_STATUS: "success",
      INPUT_PRUNE_UNUSED_CARGO: "true", HOMELAB_CI_JOB_START_MS: String(Date.now()), CARGO_UNSTABLE_MTIME_ON_USE: "true",
    });
    assert.equal(post.status, 0, post.stderr);
    const seen = new Set(fs.readFileSync(probes, "utf8").split("\n").filter(Boolean));
    assert.deepEqual([...seen].sort(), expected, preset);
    for (const tool of tools) {
      assert.equal(fs.existsSync(toolDir(tool, "old")), tool !== preset, preset);
    }
    assert.equal(fs.existsSync(stale), !["rust", "cargo", "rustup"].includes(preset), preset);
  }
});
