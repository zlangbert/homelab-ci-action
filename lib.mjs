// Core logic for the macOS RunsOn-compatible sticky_cache action (zero external deps).

import { spawnSync } from "node:child_process";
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

const GIB = 1024 ** 3;
const DAY_MS = 86_400_000;

/**
 * Finds Cargo `incremental` directories under `targetDir` (both `<profile>/incremental` and
 * `<triple>/<profile>/incremental`).
 */
export function findIncrementalDirs(targetDir) {
  const out = [];
  if (!targetDir || !fs.existsSync(targetDir)) return out;
  let entries;
  try {
    entries = fs.readdirSync(targetDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const lvl1 = path.join(targetDir, entry.name);
    const direct = path.join(lvl1, "incremental");
    if (fs.existsSync(direct)) {
      out.push(direct);
      continue;
    }
    let subEntries;
    try {
      subEntries = fs.readdirSync(lvl1, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const sub of subEntries) {
      if (!sub.isDirectory()) continue;
      const nested = path.join(lvl1, sub.name, "incremental");
      if (fs.existsSync(nested)) {
        out.push(nested);
      }
    }
  }
  return out;
}

/**
 * Collects existing Cargo `target/` directories associated with the sticky disk and workspace.
 */
export function collectCargoTargetDirs(stickyDir, { cargoTargetDir = "", workspace = "" } = {}) {
  const raw = [];
  if (cargoTargetDir) raw.push(cargoTargetDir);
  if (stickyDir) raw.push(path.join(stickyDir, "cache", "cargo-target"));
  if (workspace) raw.push(path.join(workspace, "target"));

  // Also discover `<stickyDir>/_work/<repo>/<repo>/target` when `:work` is enabled.
  if (stickyDir) {
    const workDir = path.join(stickyDir, "_work");
    if (fs.existsSync(workDir)) {
      try {
        for (const a of fs.readdirSync(workDir, { withFileTypes: true })) {
          if (!a.isDirectory() || a.name.startsWith("_")) continue;
          const aPath = path.join(workDir, a.name);
          for (const b of fs.readdirSync(aPath, { withFileTypes: true })) {
            if (!b.isDirectory()) continue;
            const candidate = path.join(aPath, b.name, "target");
            if (fs.existsSync(candidate)) raw.push(candidate);
          }
        }
      } catch {
        // ignore unreadable dirs
      }
    }
  }

  const seen = new Set();
  const result = [];
  for (const dir of raw) {
    if (!dir || !fs.existsSync(dir)) continue;
    let resolved = dir;
    try {
      resolved = fs.realpathSync(dir);
    } catch {
      // fall back to raw path
    }
    if (!seen.has(resolved)) {
      seen.add(resolved);
      result.push(dir);
    }
  }
  return result;
}

/**
 * Prunes Cargo incremental session subdirectories older than `maxAgeDays` under `targetDir`.
 * Returns the number of session directories removed.
 */
export function pruneCargoIncremental(targetDir, maxAgeDays, nowMs = Date.now()) {
  if (!targetDir || maxAgeDays <= 0 || !fs.existsSync(targetDir)) return 0;
  const cutoff = nowMs - maxAgeDays * DAY_MS;
  let removed = 0;

  for (const incDir of findIncrementalDirs(targetDir)) {
    let crateDirs;
    try {
      crateDirs = fs.readdirSync(incDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const crateDir of crateDirs) {
      if (!crateDir.isDirectory()) continue;
      const cratePath = path.join(incDir, crateDir.name);
      let sessions;
      try {
        sessions = fs.readdirSync(cratePath, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const session of sessions) {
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

/**
 * Finds Cargo profile directories under `targetDir` that hold build units: `<profile>` and
 * `<triple>/<profile>`, each with a `build/` directory.
 */
export function findCargoProfileDirs(targetDir) {
  const out = [];
  const subdirs = (dir) => {
    try {
      return fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => path.join(dir, e.name));
    } catch {
      return [];
    }
  };
  for (const lvl1 of subdirs(targetDir || "")) {
    if (fs.existsSync(path.join(lvl1, "build"))) {
      out.push(lvl1);
      continue;
    }
    for (const lvl2 of subdirs(lvl1)) {
      if (fs.existsSync(path.join(lvl2, "build"))) out.push(lvl2);
    }
  }
  return out;
}

const FINGERPRINT_KINDS = [
  "test-integration-test-",
  "test-lib-",
  "test-bin-",
  "test-example-",
  "test-bench-",
  "lib-",
  "bin-",
  "example-",
  "bench-",
  "build-script-",
];

/**
 * The rustc crate name a unit's `fingerprint/<kind>-<target>.json` compiles, or null for a unit
 * that runs no compiler (`run-build-script-*`).
 */
export function crateNameOfFingerprint(jsonName) {
  const base = jsonName.replace(/\.json$/, "");
  if (base.startsWith("run-build-script-")) return null;
  const kind = FINGERPRINT_KINDS.find((k) => base.startsWith(k));
  return (kind ? base.slice(kind.length) : base).replaceAll("-", "_");
}

/**
 * Removes the build units under `targetDir` that no cargo command has used since `sinceMs`.
 *
 * A unit is `<profile>/build/<package>/<hash>/` with a `fingerprint/` directory (the layout of
 * cargo 1.100 and later). With `-Zmtime-on-use` cargo touches `fingerprint/<kind>-<target>` in
 * each unit it finds fresh, so a unit with nothing there as new as `sinceMs` went unused.
 *
 * Without the flag, or on a stable toolchain that ignores it, no unit is ever marked and every
 * unit built before `sinceMs` would look unused. So nothing is removed unless at least one unit
 * built before `sinceMs` carries a mark from after it.
 *
 * Returns `{ marked, kept, pruned, liveCrates }`, where `liveCrates` maps each profile directory
 * to how many of its kept units compile each crate name.
 */
export function pruneUnusedCargoUnits(targetDir, sinceMs) {
  const result = { marked: false, kept: 0, pruned: 0, liveCrates: new Map() };
  if (!targetDir || !Number.isFinite(sinceMs) || sinceMs <= 0) return result;

  const unused = [];
  for (const profileDir of findCargoProfileDirs(targetDir)) {
    const crates = new Map();
    result.liveCrates.set(profileDir, crates);
    const buildDir = path.join(profileDir, "build");
    let packages;
    try {
      packages = fs.readdirSync(buildDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const pkg of packages) {
      if (!pkg.isDirectory()) continue;
      let units;
      try {
        units = fs.readdirSync(path.join(buildDir, pkg.name), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const unit of units) {
        if (!unit.isDirectory()) continue;
        const unitDir = path.join(buildDir, pkg.name, unit.name);
        let files;
        try {
          files = fs.readdirSync(path.join(unitDir, "fingerprint"));
        } catch {
          continue; // not a unit cargo keeps a fingerprint for
        }
        let lastUsed = 0;
        let built = 0;
        const names = [];
        for (const file of files) {
          let mtime;
          try {
            mtime = fs.statSync(path.join(unitDir, "fingerprint", file)).mtimeMs;
          } catch {
            continue;
          }
          lastUsed = Math.max(lastUsed, mtime);
          if (file.endsWith(".json")) {
            built = Math.max(built, mtime);
            names.push(file);
          }
        }
        if (lastUsed < sinceMs) {
          unused.push(unitDir);
          continue;
        }
        if (built > 0 && built < sinceMs) result.marked = true;
        result.kept += 1;
        for (const name of names) {
          const crate = crateNameOfFingerprint(name);
          if (crate) crates.set(crate, (crates.get(crate) ?? 0) + 1);
        }
      }
    }
  }

  if (!result.marked) {
    result.kept += unused.length;
    return result;
  }
  for (const unitDir of unused) {
    try {
      fs.rmSync(unitDir, { recursive: true, force: true });
      result.pruned += 1;
    } catch {
      result.kept += 1;
      continue;
    }
    try {
      fs.rmdirSync(path.dirname(unitDir)); // the package, once its last unit is gone
    } catch {
      // still has units
    }
  }
  return result;
}

/**
 * Removes the incremental compilation directories in `profileDir` that no kept unit can be using.
 *
 * rustc names them `<crate>-<hash>`, one per unit it compiles incrementally, and nothing ties the
 * hash to cargo's unit. A unit that was superseded leaves its directory behind and never writes
 * to it again, so of a crate's directories the most recently written belong to the live units:
 * keep as many as `liveCrates` counts units for that crate, newest first.
 */
export function pruneOrphanedIncremental(profileDir, liveCrates) {
  const incDir = path.join(profileDir, "incremental");
  let entries;
  try {
    entries = fs.readdirSync(incDir, { withFileTypes: true });
  } catch {
    return 0;
  }
  const byCrate = new Map();
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dash = entry.name.lastIndexOf("-");
    if (dash <= 0) continue;
    const dir = path.join(incDir, entry.name);
    let written;
    try {
      written = fs.statSync(dir).mtimeMs;
      for (const session of fs.readdirSync(dir)) {
        written = Math.max(written, fs.statSync(path.join(dir, session)).mtimeMs);
      }
    } catch {
      continue;
    }
    const crate = entry.name.slice(0, dash);
    if (!byCrate.has(crate)) byCrate.set(crate, []);
    byCrate.get(crate).push({ dir, written });
  }

  let removed = 0;
  for (const [crate, dirs] of byCrate) {
    dirs.sort((a, b) => b.written - a.written);
    for (const { dir } of dirs.slice(liveCrates.get(crate) ?? 0)) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        removed += 1;
      } catch {
        // ignore race
      }
    }
  }
  return removed;
}

/**
 * Removes all Cargo `incremental/` directories under `targetDirs`.
 * Returns the number of `incremental` directories removed.
 */
export function clearAllCargoIncremental(targetDirs) {
  let removed = 0;
  for (const dir of targetDirs) {
    for (const incDir of findIncrementalDirs(dir)) {
      try {
        fs.rmSync(incDir, { recursive: true, force: true });
        removed += 1;
      } catch {
        // ignore race
      }
    }
  }
  return removed;
}

/**
 * Returns disk usage statistics for `dir` via `statfsSync`.
 */
export function readDiskUsage(dir, statfs = fs.statfsSync) {
  if (!dir || !fs.existsSync(dir)) return null;
  try {
    const st = statfs(dir);
    const totalBytes = Number(st.blocks) * Number(st.bsize);
    const freeBytes = Number(st.bavail) * Number(st.bsize);
    if (!Number.isFinite(totalBytes) || totalBytes <= 0) return null;
    const usedBytes = Math.max(0, totalBytes - freeBytes);
    const usedPct = (usedBytes / totalBytes) * 100;
    return { totalBytes, freeBytes, usedBytes, usedPct };
  } catch {
    return null;
  }
}

/**
 * Tiered high-water mark safety valve for the sticky disk.
 *
 * Below `highWaterPct` (and above `minFreeBytes`), hot caches are left untouched.
 * Once triggered, sheds disposable caches cheapest-first until below `highWaterPct - 5`
 * (and `minFreeBytes`):
 *   Tier 1: all Cargo `target/<profile>/incremental` directories
 *   Tier 2: re-extractable/re-downloadable caches (cargo registry/src, zig cache, npm/pnpm/bun/uv/pip/homebrew/go/xcode, cargo registry/cache & git checkouts)
 *   Tier 3 (last resort, >= `criticalPct` or < `minFreeBytes`): Cargo `target/` directories
 */
export function runHighWaterCleanup({
  stickyDir,
  targetDirs = [],
  highWaterPct = 80,
  criticalPct = 90,
  minFreeBytes = 16 * GIB,
  statfs = fs.statfsSync,
}) {
  if (!stickyDir || highWaterPct <= 0) {
    return { triggered: false, initialUsage: null, finalUsage: null, actions: [] };
  }
  const initialUsage = readDiskUsage(stickyDir, statfs);
  if (!initialUsage) {
    return { triggered: false, initialUsage: null, finalUsage: null, actions: [] };
  }

  // Only enforce the 16 GiB floor on disks >= 40 GiB so small sticky disks are governed by percentage.
  const effectiveMinFree = initialUsage.totalBytes >= 40 * GIB ? minFreeBytes : 0;
  const targetPct = Math.max(0, highWaterPct - 5);

  const needsShedding = (u) =>
    u.usedPct >= highWaterPct || (effectiveMinFree > 0 && u.freeBytes < effectiveMinFree);
  const belowTarget = (u) =>
    u.usedPct < targetPct && (effectiveMinFree === 0 || u.freeBytes >= effectiveMinFree);
  const isCritical = (u) =>
    u.usedPct >= criticalPct || (effectiveMinFree > 0 && u.freeBytes < effectiveMinFree);

  if (!needsShedding(initialUsage)) {
    return { triggered: false, initialUsage, finalUsage: initialUsage, actions: [] };
  }

  const actions = [];
  let usage = initialUsage;

  // Tier 1: all Cargo incremental directories.
  const incRemoved = clearAllCargoIncremental(targetDirs);
  if (incRemoved > 0) {
    actions.push(`cleared ${incRemoved} Cargo incremental dir(s)`);
    usage = readDiskUsage(stickyDir, statfs) ?? usage;
    if (belowTarget(usage)) {
      return { triggered: true, initialUsage, finalUsage: usage, actions };
    }
  }

  // Tier 2: disposable caches from cheapest to most expensive to rebuild/re-fetch.
  const cacheRoot = path.join(stickyDir, "cache");
  const disposableCaches = [
    ["cargo/registry/src", path.join(cacheRoot, "cargo", "registry", "src")],
    ["zig/cache", path.join(cacheRoot, "zig", "cache")],
    ["npm", path.join(cacheRoot, "npm")],
    ["pnpm-store", path.join(cacheRoot, "pnpm-store")],
    ["bun", path.join(cacheRoot, "bun")],
    ["uv", path.join(cacheRoot, "uv")],
    ["pip", path.join(cacheRoot, "pip")],
    ["homebrew", path.join(cacheRoot, "homebrew")],
    ["go/build", path.join(cacheRoot, "go", "build")],
    ["go/mod", path.join(cacheRoot, "go", "mod")],
    ["xcode/DerivedData", path.join(cacheRoot, "xcode", "DerivedData")],
    ["xcode/swiftpm", path.join(cacheRoot, "xcode", "swiftpm")],
    ["cargo/git/checkouts", path.join(cacheRoot, "cargo", "git", "checkouts")],
    ["cargo/registry/cache", path.join(cacheRoot, "cargo", "registry", "cache")],
  ];

  for (const [label, dir] of disposableCaches) {
    if (!fs.existsSync(dir)) continue;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      actions.push(`cleared cache/${label}`);
    } catch {
      continue;
    }
    usage = readDiskUsage(stickyDir, statfs) ?? usage;
    if (belowTarget(usage)) {
      return { triggered: true, initialUsage, finalUsage: usage, actions };
    }
  }

  // Tier 3 (last resort): clear Cargo target/ so the next run takes one clean rebuild instead of ENOSPC.
  if (isCritical(usage)) {
    for (const dir of targetDirs) {
      if (!fs.existsSync(dir)) continue;
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        actions.push(`cleared target dir ${dir}`);
      } catch {
        // ignore
      }
    }
    usage = readDiskUsage(stickyDir, statfs) ?? usage;
  }

  return { triggered: true, initialUsage, finalUsage: usage, actions };
}

function stampPathFor(stampsDir, name) {
  return path.join(stampsDir, name.replaceAll("/", "_"));
}

/**
 * Touches a usage stamp file for a toolchain under `stampsDir`.
 */
export function touchToolchainStamp(stampsDir, name, nowMs = Date.now()) {
  if (!stampsDir || !name) return;
  fs.mkdirSync(stampsDir, { recursive: true });
  const p = stampPathFor(stampsDir, name);
  fs.writeFileSync(p, `${Math.floor(nowMs / 1000)}\n`, "utf8");
  const sec = nowMs / 1000;
  fs.utimesSync(p, sec, sec);
}

/**
 * Touches stamps for active toolchains and prunes toolchains under `toolchainsDir` untouched
 * for more than `ttlDays`. Never deletes an active toolchain or the sole remaining toolchain.
 * Returns the list of pruned toolchain names.
 */
export function pruneUnusedToolchains({
  toolchainsDir,
  stampsDir,
  activeNames = [],
  ttlDays = 14,
  nowMs = Date.now(),
}) {
  if (!toolchainsDir || !fs.existsSync(toolchainsDir)) return [];

  let entries;
  try {
    entries = fs.readdirSync(toolchainsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const installed = entries
    .filter((e) => e.isDirectory() && !e.name.startsWith("."))
    .map((e) => e.name)
    .sort();

  const installedSet = new Set(installed);
  const activeSet = new Set();
  for (const name of activeNames) {
    if (name && installedSet.has(name)) {
      activeSet.add(name);
      touchToolchainStamp(stampsDir, name, nowMs);
    }
  }

  if (ttlDays <= 0 || installed.length <= 1) {
    // Still seed missing stamps so toolchains age predictably from first observation.
    for (const name of installed) {
      const sp = stampPathFor(stampsDir, name);
      if (!fs.existsSync(sp)) {
        try {
          const st = fs.statSync(path.join(toolchainsDir, name));
          touchToolchainStamp(stampsDir, name, st.mtimeMs);
        } catch {
          // ignore
        }
      }
    }
    return [];
  }

  const cutoff = nowMs - ttlDays * DAY_MS;
  const candidates = [];

  for (const name of installed) {
    if (activeSet.has(name)) continue;
    const dirPath = path.join(toolchainsDir, name);
    const sp = stampPathFor(stampsDir, name);
    let lastUsedMs;
    if (fs.existsSync(sp)) {
      try {
        lastUsedMs = fs.statSync(sp).mtimeMs;
      } catch {
        continue;
      }
    } else {
      // First time seeing this toolchain: seed stamp from directory mtime so freshly installed
      // toolchains age from install time instead of being immediately removed.
      try {
        lastUsedMs = fs.statSync(dirPath).mtimeMs;
        touchToolchainStamp(stampsDir, name, lastUsedMs);
      } catch {
        continue;
      }
    }
    if (lastUsedMs < cutoff) {
      candidates.push({ name, dirPath, sp, lastUsedMs });
    }
  }

  // Sort oldest first and always preserve at least one installed toolchain.
  candidates.sort((a, b) => a.lastUsedMs - b.lastUsedMs);
  let remaining = installed.length;
  const removed = [];
  for (const c of candidates) {
    if (remaining <= 1) break;
    try {
      fs.rmSync(c.dirPath, { recursive: true, force: true });
      fs.rmSync(c.sp, { force: true });
      removed.push(c.name);
      remaining -= 1;
    } catch {
      // ignore
    }
  }
  return removed;
}

/**
 * Best-effort detection of active rustup and zig toolchains in the current job environment.
 */
export function detectActiveToolchains({
  stickyDir,
  workspace = process.cwd(),
  home = os.homedir(),
  env = process.env,
} = {}) {
  const rustup = [];
  const zig = [];

  const rustupHome = env.RUSTUP_HOME || (stickyDir ? path.join(stickyDir, "cache", "rustup") : "");
  const cargoHome = env.CARGO_HOME || (stickyDir ? path.join(stickyDir, "cache", "cargo") : "");
  const extraPath = [
    cargoHome ? path.join(cargoHome, "bin") : "",
    path.join(home, ".local", "bin"),
    env.PATH ?? "",
  ]
    .filter(Boolean)
    .join(path.delimiter);
  const childEnv = {
    ...env,
    ...(rustupHome ? { RUSTUP_HOME: rustupHome } : {}),
    ...(cargoHome ? { CARGO_HOME: cargoHome } : {}),
    PATH: extraPath,
  };

  // Detect active rustup toolchain (honors rust-toolchain.toml in workspace).
  const rRes = spawnSync("rustup", ["show", "active-toolchain"], {
    cwd: fs.existsSync(workspace) ? workspace : undefined,
    env: childEnv,
    encoding: "utf8",
    timeout: 5_000,
  });
  if (rRes.status === 0 && rRes.stdout) {
    const first = rRes.stdout.trim().split(/\s+/)[0];
    if (first) rustup.push(first);
  }

  // Detect active zig version from `zig version` and/or `~/.local/bin/zig` symlink target.
  const zRes = spawnSync("zig", ["version"], {
    cwd: fs.existsSync(workspace) ? workspace : undefined,
    env: childEnv,
    encoding: "utf8",
    timeout: 5_000,
  });
  if (zRes.status === 0 && zRes.stdout) {
    const ver = zRes.stdout.trim().split(/\s+/)[0];
    if (ver) zig.push(ver);
  }
  try {
    const zigLink = fs.readlinkSync(path.join(home, ".local", "bin", "zig"));
    // Matches `.../zig/<version>/zig` or `.../zig/toolchains/<version>/zig`.
    const parent = path.basename(path.dirname(zigLink));
    if (parent && parent !== "zig" && !zig.includes(parent)) {
      zig.push(parent);
    }
  } catch {
    // no symlink
  }

  return { rustup, zig };
}

export function appendGithubFile(filePath, lines) {
  if (!filePath || lines.length === 0) return;
  fs.appendFileSync(filePath, lines.join("\n") + "\n", "utf8");
}
