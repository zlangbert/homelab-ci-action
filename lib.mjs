// Core logic for the macOS RunsOn-compatible sticky_cache action (zero external deps).

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Parses `sticky_cache` input (one entry per non-empty, non-comment line).
 * Returns an array of `{ mode, paths }`.
 */
export function parseStickyCache(input) {
  const entries = [];
  for (const rawLine of (input ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    const parts = line
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const mode = parts[0].toLowerCase();
    if (mode === "custom") {
      const paths = [];
      for (const p of parts.slice(1)) {
        if (!p.toLowerCase().startsWith("path=")) {
          throw new Error(`custom entry expects path=..., got ${JSON.stringify(p)}`);
        }
        const val = p.slice(5).trim();
        if (!val) throw new Error(`empty path= in ${JSON.stringify(line)}`);
        paths.push(val);
      }
      if (paths.length === 0) {
        throw new Error(`custom entry requires at least one path=: ${JSON.stringify(line)}`);
      }
      entries.push({ mode: "custom", paths });
    } else {
      if (parts.length > 1) {
        throw new Error(`unexpected extra options on preset ${JSON.stringify(line)}`);
      }
      entries.push({ mode, paths: [] });
    }
  }
  return entries;
}

/**
 * Expands `~` and resolves relative paths against `workspace`.
 */
export function resolveTargetPath(rawPath, { home = os.homedir(), workspace = process.cwd() } = {}) {
  if (rawPath === "~") return home;
  if (rawPath.startsWith("~/")) return path.join(home, rawPath.slice(2));
  if (path.isAbsolute(rawPath)) return rawPath;
  return path.resolve(workspace, rawPath);
}

/**
 * Deterministic, collision-free subdir name under `<stickyDir>/cache/custom/` for a custom path.
 */
export function customKeyFor(rawPath) {
  const slug = rawPath
    .replace(/^~\//, "home-")
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  const hash = crypto.createHash("sha256").update(rawPath).digest("hex").slice(0, 12);
  return `${slug || "path"}-${hash}`;
}

/**
 * Replaces `targetPath` with a symlink to `stickyTarget`, migrating any existing files that
 * don't already exist on the sticky disk.
 */
export function linkDir(targetPath, stickyTarget) {
  fs.mkdirSync(stickyTarget, { recursive: true });
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });

  let stat = null;
  try {
    stat = fs.lstatSync(targetPath);
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }

  if (stat) {
    if (stat.isSymbolicLink()) {
      if (fs.readlinkSync(targetPath) === stickyTarget) {
        return;
      }
      fs.unlinkSync(targetPath);
    } else if (stat.isDirectory()) {
      // Preserve any files created before this step if not already present on sticky disk.
      mergeMissing(targetPath, stickyTarget);
      fs.rmSync(targetPath, { recursive: true, force: true });
    } else {
      fs.unlinkSync(targetPath);
    }
  }

  fs.symlinkSync(stickyTarget, targetPath, "dir");
}

function mergeMissing(srcDir, dstDir) {
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (fs.existsSync(dst)) {
      if (entry.isDirectory()) {
        mergeMissing(src, dst);
      }
      continue;
    }
    fs.cpSync(src, dst, { recursive: true, verbatimSymlinks: true });
  }
}

/**
 * Computes env exports, PATH additions, and directory symlinks for all requested `sticky_cache` entries.
 */
export function planStickyMappings(entries, stickyDir, { home = os.homedir(), workspace = process.cwd() } = {}) {
  const cacheRoot = path.join(stickyDir, "cache");
  const envs = {};
  const addPaths = [];
  const links = []; // Array<[targetPath, stickyTarget]>
  const mkdirs = [cacheRoot];

  const addEnvDir = (key, rel) => {
    const dir = path.join(cacheRoot, rel);
    mkdirs.push(dir);
    envs[key] = dir;
    return dir;
  };

  for (const entry of entries) {
    switch (entry.mode) {
      case "rust":
      case "cargo": {
        links.push([path.join(home, ".cargo", "registry"), path.join(cacheRoot, "cargo", "registry")]);
        links.push([path.join(home, ".cargo", "git"), path.join(cacheRoot, "cargo", "git")]);
        break;
      }
      case "rust-target":
      case "cargo-target": {
        addEnvDir("CARGO_TARGET_DIR", "cargo-target");
        break;
      }
      case "rustup": {
        addEnvDir("RUSTUP_HOME", "rustup");
        const cargoHome = addEnvDir("CARGO_HOME", "cargo");
        const cargoBin = path.join(cargoHome, "bin");
        mkdirs.push(cargoBin);
        addPaths.push(cargoBin);
        break;
      }
      case "zig": {
        addEnvDir("ZIG_GLOBAL_CACHE_DIR", "zig/cache");
        links.push([path.join(home, ".local", "share", "zig"), path.join(cacheRoot, "zig", "toolchains")]);
        break;
      }
      case "go": {
        addEnvDir("GOMODCACHE", "go/mod");
        addEnvDir("GOCACHE", "go/build");
        break;
      }
      case "node":
      case "npm": {
        addEnvDir("npm_config_cache", "npm");
        break;
      }
      case "pnpm": {
        addEnvDir("PNPM_STORE_DIR", "pnpm-store");
        break;
      }
      case "bun": {
        addEnvDir("BUN_INSTALL_CACHE_DIR", "bun");
        break;
      }
      case "uv": {
        addEnvDir("UV_CACHE_DIR", "uv");
        break;
      }
      case "python":
      case "pip": {
        addEnvDir("PIP_CACHE_DIR", "pip");
        break;
      }
      case "homebrew":
      case "brew": {
        addEnvDir("HOMEBREW_CACHE", "homebrew");
        break;
      }
      case "xcode":
      case "spm": {
        links.push([
          path.join(home, "Library", "Developer", "Xcode", "DerivedData"),
          path.join(cacheRoot, "xcode", "DerivedData"),
        ]);
        links.push([
          path.join(home, "Library", "Caches", "org.swift.swiftpm"),
          path.join(cacheRoot, "xcode", "swiftpm"),
        ]);
        break;
      }
      case "custom": {
        for (const raw of entry.paths) {
          const target = resolveTargetPath(raw, { home, workspace });
          const sticky = path.join(cacheRoot, "custom", customKeyFor(raw));
          links.push([target, sticky]);
        }
        break;
      }
      default:
        throw new Error(`unsupported sticky_cache mode: ${JSON.stringify(entry.mode)}`);
    }
  }

  return { mkdirs, envs, addPaths, links };
}

/**
 * Prunes Cargo incremental session subdirectories older than `maxAgeDays` under `targetDir`.
 * Returns the number of session directories removed.
 */
export function pruneCargoIncremental(targetDir, maxAgeDays, nowMs = Date.now()) {
  if (!targetDir || maxAgeDays <= 0 || !fs.existsSync(targetDir)) return 0;
  const cutoff = nowMs - maxAgeDays * 86_400_000;
  let removed = 0;

  for (const profile of fs.readdirSync(targetDir, { withFileTypes: true })) {
    if (!profile.isDirectory()) continue;
    const incDir = path.join(targetDir, profile.name, "incremental");
    if (!fs.existsSync(incDir)) continue;
    for (const crateDir of fs.readdirSync(incDir, { withFileTypes: true })) {
      if (!crateDir.isDirectory()) continue;
      const cratePath = path.join(incDir, crateDir.name);
      for (const session of fs.readdirSync(cratePath, { withFileTypes: true })) {
        if (!session.isDirectory()) continue;
        const sessionPath = path.join(cratePath, session.name);
        try {
          const st = fs.statSync(sessionPath);
          if (st.mtimeMs < cutoff) {
            fs.rmSync(sessionPath, { recursive: true, force: true });
            removed += 1;
          }
        } catch {
          // ignore race
        }
      }
    }
  }
  return removed;
}

export function appendGithubFile(filePath, lines) {
  if (!filePath || lines.length === 0) return;
  fs.appendFileSync(filePath, lines.join("\n") + "\n", "utf8");
}
