import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseEnv } from "node:util";
import { createDirectoryLink } from "./filesystem.mjs";
import { markProfile } from "./fixtures.mjs";
import { mapWorkspace, workspaceGitEnv } from "./workspace.mjs";

const runnerDirs = ["_actions", "_temp", "_tool"];

function job(t, disk) {
  const vm = fs.mkdtempSync(path.join(os.tmpdir(), "sticky-workspace-"));
  t.after(() => fs.rmSync(vm, { recursive: true, force: true }));
  disk ??= path.join(vm, "disk");
  const work = path.join(vm, "actions-runner", "_work");
  const workspace = path.join(work, "repo", "repo");
  const checkout = path.join(disk, "_work", "repo", "repo");
  const output = path.join(vm, "output");
  const envFile = path.join(vm, "env");
  const state = path.join(vm, "state");
  for (const dir of [workspace, disk, ...runnerDirs.map((name) => path.join(work, name))]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const run = (env = {}, error) => {
    fs.writeFileSync(envFile, "");
    const result = spawnSync(process.execPath, [path.join(import.meta.dirname, "main.mjs")], {
      cwd: workspace,
      encoding: "utf8",
      env: {
        HOME: vm, USERPROFILE: vm, GITHUB_WORKSPACE: workspace, GITHUB_STATE: state, GITHUB_OUTPUT: output,
        GITHUB_ENV: envFile,
        RUNS_ON_STICKYDISK_DIR: disk, INPUT_STICKY_CACHE: "workspace", INPUT_HIGH_WATER_PCT: "0", ...env,
      },
    });
    assert.equal(result.status, error ? 1 : 0, result.stderr || result.error?.message);
    if (error) assert.match(result.stderr, error);
    return parseEnv(fs.readFileSync(envFile, "utf8"));
  };
  return { vm, disk, work, workspace, checkout, run, output, state };
}

test("maps only the checkout from the action cwd and accepts the same mapping twice", (t) => {
  const cold = job(t);
  const { workspace, disk, checkout } = cold;
  cold.run();
  cold.run();
  assert.equal(fs.realpathSync.native(workspace), fs.realpathSync.native(checkout));
  assert.ok(fs.lstatSync(workspace).isSymbolicLink());
  assert.match(fs.readFileSync(cold.output, "utf8"), /stickydisk_active=true/);
  assert.ok(!fs.existsSync(cold.state), "mapping alone never arms post-job maintenance");
  for (const dir of ["", "repo", ...runnerDirs]) {
    assert.ok(fs.lstatSync(path.join(cold.work, dir)).isDirectory());
  }
  assert.deepEqual(fs.readdirSync(path.join(disk, "_work")), ["repo"]);
});

test("a dangling workspace link cannot create its missing target", (t) => {
  const { workspace, checkout, disk } = job(t);
  fs.rmdirSync(workspace);
  createDirectoryLink(checkout, workspace);
  assert.throws(() => mapWorkspace(disk, workspace), /real checkout directory/);
  assert.ok(fs.lstatSync(workspace).isSymbolicLink());
  assert.deepEqual(fs.readdirSync(disk), []);
});

test("a new job can use Git in a previous owner's checkout and nowhere else", (t) => {
  const cold = job(t);
  cold.run();
  const warm = job(t, cold.disk);
  const env = {
    PATH: process.env.PATH, HOME: warm.vm, USERPROFILE: warm.vm, LC_ALL: "C",
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "test.inherited", GIT_CONFIG_VALUE_0: "keep",
  };
  const other = path.join(cold.disk, "other");
  for (const dir of [cold.checkout, other]) execFileSync("git", ["init", "-q", dir], { env });
  const probe = (cwd, extra = {}) => spawnSync("git", ["rev-parse", "--is-shallow-repository"], {
    cwd, encoding: "utf8", env: { ...env, GIT_TEST_ASSUME_DIFFERENT_OWNER: "1", ...extra },
  });
  assert.match(probe(cold.checkout).stderr, /dubious ownership/);
  const exported = warm.run(env);
  assert.deepEqual(exported, {
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_1: "safe.directory",
    GIT_CONFIG_VALUE_1: fs.realpathSync.native(cold.checkout).replaceAll(path.sep, "/"),
  });
  for (const dir of [warm.workspace, cold.checkout]) {
    const result = probe(dir, exported);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), "false");
  }
  assert.match(probe(other, exported).stderr, /dubious ownership/);
  assert.match(probe(warm.workspace).stderr, /dubious ownership/);
  assert.deepEqual(warm.run({ ...env, ...exported }), {});
});

test("Git uses the Windows junction target with forward slashes and keeps paths on one line", () => {
  assert.deepEqual(workspaceGitEnv(String.raw`S:\CI disk\_work\repo\repo`, {}, "win32"), [
    "GIT_CONFIG_COUNT=1", "GIT_CONFIG_KEY_0=safe.directory", "GIT_CONFIG_VALUE_0=S:/CI disk/_work/repo/repo",
  ]);
  assert.throws(() => workspaceGitEnv("/disk\nOTHER=value", {}), /line break/);
  assert.throws(() => workspaceGitEnv("/disk", { GIT_CONFIG_COUNT: "1x" }), /GIT_CONFIG_COUNT/);
});

test("a warm checkout keeps Git data, ignored files and unchanged mtimes across revisions", (t) => {
  const cold = job(t);
  const { workspace, disk, checkout, vm } = cold;
  cold.run();
  const git = (cwd, ...args) => execFileSync("git", args, {
    cwd, encoding: "utf8", env: {
      PATH: process.env.PATH, HOME: vm, USERPROFILE: vm, GIT_CONFIG_NOSYSTEM: "1",
      GIT_DIR: path.join(cwd, ".git"), GIT_CONFIG_GLOBAL: path.join(vm, "empty-config"),
    },
  }).trim();
  git(workspace, "init", "-q");
  const commit = (version) => {
    fs.writeFileSync(path.join(workspace, "changed"), version);
    git(workspace, "add", ".");
    git(workspace, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", version);
    return git(workspace, "rev-parse", "HEAD");
  };
  fs.writeFileSync(path.join(workspace, "same"), "unchanged");
  fs.writeFileSync(path.join(workspace, ".gitignore"), "target/\n");
  const first = commit("first");
  const second = commit("second");
  git(workspace, "checkout", "-qf", first);
  const mtime = fs.statSync(path.join(workspace, "same"), { bigint: true }).mtimeNs;
  fs.mkdirSync(path.join(checkout, "target"));
  fs.writeFileSync(path.join(checkout, "target", "sccache"), "keep");
  fs.mkdirSync(path.join(checkout, ".git", "lfs", "objects"), { recursive: true });

  const warm = job(t, disk);
  warm.run();
  assert.equal(git(warm.workspace, "rev-parse", "HEAD"), first);
  git(warm.workspace, "checkout", "-qf", second);
  assert.equal(fs.statSync(path.join(warm.workspace, "same"), { bigint: true }).mtimeNs, mtime);
  assert.ok(fs.existsSync(path.join(warm.workspace, ".git", "lfs", "objects")));
  assert.equal(fs.readFileSync(path.join(warm.workspace, "changed"), "utf8"), "second");
  assert.equal(fs.readFileSync(path.join(warm.workspace, "target", "sccache"), "utf8"), "keep");
});

test("tool presets prune stale compiler output only after reading the new checkout", (t) => {
  const cold = job(t);
  cold.run();
  const { checkout, disk } = cold;
  fs.mkdirSync(path.join(checkout, ".git"));
  const tools = { INPUT_STICKY_CACHE: "rustup\nzig" };
  const channel = path.join(checkout, "rust-toolchain");
  fs.writeFileSync(channel, "1.90.0");
  cold.run(tools);
  const debug = path.join(checkout, "target", "debug");
  markProfile(debug);
  fs.mkdirSync(path.join(debug, "deps"));
  fs.writeFileSync(path.join(checkout, "target", "sccache"), "keep");

  const warm = job(t, disk);
  warm.run();
  assert.ok(fs.existsSync(path.join(debug, "deps")));
  fs.writeFileSync(path.join(warm.workspace, "rust-toolchain"), "1.91.0");
  warm.run(tools);
  assert.ok(!fs.existsSync(path.join(debug, "deps")), "the new toolchain clears old compiler output");
  assert.equal(fs.readFileSync(path.join(warm.workspace, "target", "sccache"), "utf8"), "keep");
});

test("unavailable disks leave an ordinary workspace and honor fail_if_unavailable", (t) => {
  const { run, vm, workspace, disk, output } = job(t);
  assert.deepEqual(run({ RUNS_ON_STICKYDISK_DIR: "" }), {});
  const unavailable = { RUNS_ON_STICKYDISK_UNAVAILABLE_FILE: vm };
  assert.deepEqual(run(unavailable), {});
  run({ ...unavailable, INPUT_FAIL_IF_UNAVAILABLE: "true" }, /unavailable/);
  assert.match(fs.readFileSync(output, "utf8"), /stickydisk_active=false/);
  assert.ok(fs.lstatSync(workspace).isDirectory());
  assert.deepEqual(fs.readdirSync(disk), []);
});

test("a failed link restores the runner directory and leaves the checkout intact", (t) => {
  const { workspace, disk, checkout } = job(t);
  fs.mkdirSync(path.join(checkout, ".git"), { recursive: true });
  const cwd = process.cwd();
  t.mock.method(fs, "symlinkSync", () => { throw new Error("junction creation failed"); });
  try {
    process.chdir(workspace);
    assert.throws(() => mapWorkspace(disk, workspace), /junction creation failed/);
  } finally {
    process.chdir(cwd);
  }
  assert.ok(fs.lstatSync(workspace).isDirectory());
  assert.deepEqual(fs.readdirSync(workspace), []);
  assert.ok(fs.existsSync(path.join(checkout, ".git")));
});

test("refuses a populated workspace, mixed presets and unrelated links without merging or replacing anything", (t) => {
  const { run, workspace, checkout, disk, vm } = job(t);
  run({ INPUT_STICKY_CACHE: "rustup\nworkspace" }, /alone/);
  run({ GITHUB_WORKSPACE: "" }, /GITHUB_WORKSPACE/);
  run({ GITHUB_WORKSPACE: vm }, /GITHUB_WORKSPACE/);
  fs.mkdirSync(path.join(checkout, ".git"), { recursive: true });
  fs.writeFileSync(path.join(checkout, "keep"), "old");
  fs.writeFileSync(path.join(workspace, "keep"), "new");
  run({}, /empty GITHUB_WORKSPACE/);
  assert.equal(fs.readFileSync(path.join(workspace, "keep"), "utf8"), "new");
  assert.equal(fs.readFileSync(path.join(checkout, "keep"), "utf8"), "old");
  fs.renameSync(workspace, workspace + "-saved");
  createDirectoryLink(disk, workspace);
  run({}, /different directory/);
  assert.equal(fs.realpathSync.native(workspace), fs.realpathSync.native(disk));
});

test("refuses links in the restored path and unexpected contents on disk", (t) => {
  for (const part of ["_work", "_work/repo", "_work/repo/repo", "_work/repo/repo/.git"]) {
    const { run, workspace, disk, vm } = job(t);
    const entry = path.join(disk, part);
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    createDirectoryLink(vm, entry);
    run({}, /real/);
    assert.ok(fs.lstatSync(workspace).isDirectory());
    assert.ok(!fs.existsSync(path.join(vm, "repo")));
  }
  const { run, checkout } = job(t);
  fs.mkdirSync(checkout, { recursive: true });
  fs.writeFileSync(path.join(checkout, "keep"), "keep");
  run({}, /empty sticky checkout/);
  assert.ok(fs.existsSync(path.join(checkout, "keep")));
});
