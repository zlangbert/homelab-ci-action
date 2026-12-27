import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cacheDirectory, subdirs } from "./filesystem.mjs";
import { clearCargoCompilerArtifacts } from "./cargo.mjs";

const DAY_MS = 86_400_000;

/** Reads the channel from `rust-toolchain.toml` or `rust-toolchain` in `workspace`, if present. */
export function readRustToolchainChannel(workspace) {
  if (!workspace) return "";
  for (const file of ["rust-toolchain.toml", "rust-toolchain"]) {
    const p = path.join(workspace, file);
    let content;
    try {
      content = fs.readFileSync(p, "utf8");
    } catch {
      continue;
    }
    const tomlMatch = content.match(/^\s*channel\s*=\s*["']([^"']+)["']/m);
    if (tomlMatch) return tomlMatch[1].trim();
    if (file === "rust-toolchain") {
      const line = content
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l && !l.startsWith("#") && !l.startsWith("["));
      if (line) return line;
    }
  }
  return "";
}

/** Whether two rustup toolchain identifiers refer to the same channel (with or without host triple). */
export function sameRustToolchain(a, b) {
  if (!a || !b) return true;
  if (a === b) return true;
  const [short, full] = a.length < b.length ? [a, b] : [b, a];
  return full.startsWith(`${short}-`) && /^[a-z][\w.]*-[\w.]+-[\w.-]+$/i.test(full.slice(short.length + 1));
}

function safeStamp(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  return !stat || (stat.isFile() && stat.nlink === 1);
}

/**
 * Records the active rustup toolchain on the sticky disk. When `clearOnChange` is true and the
 * toolchain differs from the previously recorded one, clears dead Cargo compiler output before the
 * build starts so a toolchain bump doesn't double-buffer `target/` on disk.
 */
export function reconcileActiveRustToolchain({
  stickyDir,
  targetDirs = [],
  activeToolchain = "",
  clearOnChange = true,
} = {}) {
  const current = (activeToolchain ?? "").trim();
  const dir = stickyDir && current && cacheDirectory(stickyDir, ".toolchain-stamps", { create: true });
  const stampPath = dir && path.join(dir, "rustup-active");
  if (!stampPath || !safeStamp(stampPath)) {
    return { changed: false, previous: "", current, cleared: 0 };
  }
  let previous = "";
  try {
    previous = fs.readFileSync(stampPath, "utf8").trim();
  } catch {
    // first run
  }
  const changed = Boolean(previous && !sameRustToolchain(previous, current));
  let cleared = 0;
  if (changed && clearOnChange) {
    cleared = clearCargoCompilerArtifacts(targetDirs);
  }
  try {
    fs.writeFileSync(stampPath, `${current}\n`, "utf8");
  } catch {
    // ignore
  }
  return { changed, previous, current, cleared };
}

function stampPathFor(stampsDir, name) {
  return path.join(stampsDir, name.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").replace(/[. ]+$/, "_"));
}

export function touchToolchainStamp(stampsDir, name, nowMs = Date.now()) {
  if (!stampsDir || !name) return;
  fs.mkdirSync(stampsDir, { recursive: true });
  const p = stampPathFor(stampsDir, name);
  if (!safeStamp(p)) return;
  fs.writeFileSync(p, `${Math.floor(nowMs / 1000)}\n`, "utf8");
  const sec = nowMs / 1000;
  fs.utimesSync(p, sec, sec);
}

/**
 * Stamps the active toolchains and removes those unstamped for `ttlDays`, never an active one or
 * the last one. Returns the names removed.
 */
export function pruneUnusedToolchains({
  toolchainsDir,
  stampsDir,
  activeNames = [],
  matches = (a, b) => a === b,
  ttlDays = 14,
  nowMs = Date.now(),
}) {
  if (!toolchainsDir) return [];
  const installed = subdirs(toolchainsDir).filter((dir) => !path.basename(dir).startsWith("."));
  const cutoff = nowMs - ttlDays * DAY_MS;
  const candidates = [];

  for (const dirPath of installed) {
    const name = path.basename(dirPath);
    const sp = stampPathFor(stampsDir, name);
    try {
      if (activeNames.some((active) => active && matches(name, active))) {
        touchToolchainStamp(stampsDir, name, nowMs);
        continue;
      }
      const stamp = fs.lstatSync(sp, { throwIfNoEntry: false });
      if (stamp && !stamp.isFile()) continue;
      // Age previously unseen installs from their install time.
      const lastUsedMs = (stamp ?? fs.statSync(dirPath)).mtimeMs;
      if (!stamp) touchToolchainStamp(stampsDir, name, lastUsedMs);
      if (ttlDays > 0 && lastUsedMs < cutoff) candidates.push({ name, dirPath, sp, lastUsedMs });
    } catch {
      // Leave an install alone if we cannot tell when it was used.
    }
  }

  // Oldest first, always leaving one.
  candidates.sort((a, b) => a.lastUsedMs - b.lastUsedMs || a.name.localeCompare(b.name));
  let remaining = installed.length;
  const removed = [];
  for (const c of candidates) {
    if (remaining <= 1) break;
    try {
      fs.rmSync(c.dirPath, { recursive: true, force: true });
      removed.push(c.name);
      remaining -= 1;
      fs.rmSync(c.sp, { force: true });
    } catch {
      // ignore
    }
  }
  return removed;
}

function probe(tool, args, workspace, env, bin) {
  return spawnSync(tool, args, {
    cwd: fs.existsSync(workspace) ? workspace : undefined,
    env: { ...env, PATH: [bin, env.PATH ?? env.Path].filter(Boolean).join(path.delimiter) },
    encoding: "utf8",
    timeout: 5_000,
  });
}

function activeRustToolchain(workspace, env) {
  const bin = env.CARGO_HOME && path.join(env.CARGO_HOME, "bin");
  const result = probe("rustup", ["show", "active-toolchain"], workspace, { ...env, RUSTUP_AUTO_INSTALL: "0" }, bin);
  if (result.status === 0 && result.stdout) return result.stdout.trim().split(/\s+/)[0];
  const missing = result.stderr?.match(/override toolchain '([^']+)' is not installed/);
  return missing?.[1] || env.RUSTUP_TOOLCHAIN?.trim() || readRustToolchainChannel(workspace);
}

function activeZigVersions(workspace, env) {
  const bin = path.join(os.homedir(), ".local", "bin");
  const result = probe("zig", ["version"], workspace, env, bin);
  const versions = new Set();
  if (result.status === 0 && result.stdout) versions.add(result.stdout.trim().split(/\s+/)[0]);
  try {
    const parent = path.basename(path.dirname(fs.readlinkSync(path.join(bin, "zig"))));
    if (parent && parent !== "zig") versions.add(parent);
  } catch {
    // No symlink.
  }
  return [...versions];
}

/** Track compiler changes for every Rust preset. Expire only the installs we mapped. */
export function maintainToolchains({ stickyDir, policy, workspace, targetDirs, beforeBuild, env = process.env }) {
  const ttlDays = Number.parseInt(env.INPUT_TOOLCHAIN_TTL_DAYS ?? "14", 10);
  const maintain = (dir, tool, names, matches) => {
    const stampsDir = cacheDirectory(stickyDir, `.toolchain-stamps/${tool}`, { create: true });
    if (!stampsDir) return;
    if (beforeBuild) {
      for (const name of names) touchToolchainStamp(stampsDir, name);
    } else if (ttlDays > 0) {
      const removed = pruneUnusedToolchains({
        toolchainsDir: cacheDirectory(stickyDir, dir), stampsDir, activeNames: names, matches, ttlDays,
      });
      if (removed.length) console.log(`Pruned unused versions of ${tool} older than ${ttlDays}d: ${removed.join(", ")}`);
    }
  };

  if (policy.cargo) {
    const activeToolchain = activeRustToolchain(workspace, env);
    const tc = reconcileActiveRustToolchain({ stickyDir, targetDirs, activeToolchain, clearOnChange: beforeBuild });
    if (beforeBuild && tc.changed) {
      console.log(
        `Rust toolchain changed (${tc.previous} -> ${tc.current}): cleared ${tc.cleared} Cargo compiler artifact dir(s) before build.`,
      );
    }
    if (policy.rustup) maintain("rustup/toolchains", "rustup", [activeToolchain], sameRustToolchain);
  }
  if (policy.zig) maintain("zig/toolchains", "zig", activeZigVersions(workspace, env));
  for (const { key, version } of policy.custom) {
    if (version) maintain(`custom-versions/${key}`, `custom/${key}`, [version]);
  }
}
