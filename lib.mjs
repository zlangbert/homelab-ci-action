// Core logic for the macOS RunsOn-compatible sticky_cache action and `prune/` (zero external deps).

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Parses one cache per line. A version applies to all custom paths on its line. */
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
      const entry = { mode, paths: [] };
      for (const p of parts.slice(1)) {
        if (p.toLowerCase().startsWith("version=")) {
          const version = p.slice(8).trim();
          if (entry.version || !/^[a-zA-Z0-9][a-zA-Z0-9._+-]*$/.test(version)) {
            throw new Error(`expected one version with no path separators in ${JSON.stringify(line)}`);
          }
          entry.version = version;
          continue;
        }
        if (!p.toLowerCase().startsWith("path=")) {
          throw new Error(`custom entry expects path=... or version=..., got ${JSON.stringify(p)}`);
        }
        const val = p.slice(5).trim();
        if (!val) throw new Error(`empty path= in ${JSON.stringify(line)}`);
        entry.paths.push(val);
      }
      if (entry.paths.length === 0) {
        throw new Error(`custom entry requires at least one path=: ${JSON.stringify(line)}`);
      }
      entries.push(entry);
    } else {
      if (parts.length > 1) {
        throw new Error(`unexpected extra options on preset ${JSON.stringify(line)}`);
      }
      entries.push({ mode, paths: [] });
    }
  }
  return entries;
}

/** Expands `~` and resolves relative paths against `workspace`. */
export function resolveTargetPath(rawPath, { home = os.homedir(), workspace = process.cwd() } = {}) {
  if (rawPath === "~") return home;
  if (rawPath.startsWith("~/")) return path.join(home, rawPath.slice(2));
  if (path.isAbsolute(rawPath)) return rawPath;
  return path.resolve(workspace, rawPath);
}

/** Subdirectory name under `<stickyDir>/cache/custom/` for a custom path. */
export function customKeyFor(rawPath) {
  const slug = rawPath
    .replace(/^~\//, "home-")
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  const hash = crypto.createHash("sha256").update(rawPath).digest("hex").slice(0, 12);
  return `${slug || "path"}-${hash}`;
}

/** Replaces `targetPath` with a symlink to `stickyTarget`, first moving over files the disk lacks. */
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

/** The env exports, PATH additions and symlinks the `sticky_cache` entries ask for. */
export function planStickyMappings(entries, stickyDir, { home = os.homedir(), workspace = process.cwd() } = {}) {
  const cacheRoot = path.join(stickyDir, "cache");
  const envs = {};
  const addPaths = [];
  const links = []; // [targetPath, stickyTarget]
  const mkdirs = [cacheRoot];
  const customToolchains = [];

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
          const key = customKeyFor(raw);
          if (entry.version) {
            // Keep versions apart from the unversioned cache, whose subdirectories belong to the tool.
            const toolchainsDir = path.join(cacheRoot, "custom-versions", key);
            links.push([target, path.join(toolchainsDir, entry.version)]);
            customToolchains.push({ key, version: entry.version });
          } else {
            links.push([target, path.join(cacheRoot, "custom", key)]);
          }
        }
        break;
      }
      default:
        throw new Error(`unsupported sticky_cache mode: ${JSON.stringify(entry.mode)}`);
    }
  }

  return { mkdirs, envs, addPaths, links, customToolchains };
}

const GIB = 1024 ** 3;
const DAY_MS = 86_400_000;

/** `<profile>/incremental` and `<triple>/<profile>/incremental` under `targetDir`. */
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

/** The Cargo target directories that exist on the sticky disk and in the workspace. */
export function collectCargoTargetDirs(stickyDir, { cargoTargetDir = "", workspace = "" } = {}) {
  const raw = [];
  if (cargoTargetDir) raw.push(cargoTargetDir);
  if (stickyDir) raw.push(path.join(stickyDir, "cache", "cargo-target"));
  if (workspace) raw.push(path.join(workspace, "target"));

  // `<stickyDir>/_work/<repo>/<repo>/target`, when the disk holds the checkout (`:work`).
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
        // unreadable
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
      // keep the raw path
    }
    if (!seen.has(resolved)) {
      seen.add(resolved);
      result.push(dir);
    }
  }
  return result;
}

/**
 * Removes incremental session directories older than `maxAgeDays`, along with their matching
 * `.lock` files and any `<crate>-<hash>` directories left without sessions. Returns how many
 * session directories were removed.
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
      let entries;
      try {
        entries = fs.readdirSync(cratePath, { withFileTypes: true });
      } catch {
        continue;
      }
      let liveSessions = 0;
      const lockFiles = [];
      for (const entry of entries) {
        const entryPath = path.join(cratePath, entry.name);
        if (entry.isDirectory()) {
          try {
            const st = fs.statSync(entryPath);
            if (st.mtimeMs < cutoff) {
              fs.rmSync(entryPath, { recursive: true, force: true });
              removed += 1;
              const lockPrefix = entry.name.replace(/-(final|working)$/, "");
              try {
                fs.rmSync(path.join(cratePath, `${lockPrefix}.lock`), { force: true });
              } catch {
                // ignore
              }
            } else {
              liveSessions += 1;
            }
          } catch {
            // gone already
          }
        } else if (entry.name.endsWith(".lock")) {
          lockFiles.push(entryPath);
        }
      }
      if (liveSessions === 0) {
        for (const lockPath of lockFiles) {
          try {
            if (fs.statSync(lockPath).mtimeMs < cutoff) {
              fs.rmSync(lockPath, { force: true });
            }
          } catch {
            // gone already
          }
        }
        try {
          if (fs.readdirSync(cratePath).length === 0) {
            fs.rmdirSync(cratePath);
          }
        } catch {
          // ignore
        }
      }
    }
  }
  return removed;
}

/** `<profile>` and `<triple>/<profile>` under `targetDir` that have a `build/` directory. */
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
 * A unit is `<profile>/build/<package>/<hash>/` (cargo 1.100 and later). With `-Zmtime-on-use`
 * cargo touches `fingerprint/<kind>-<target>` in each unit it reuses. A stable cargo marks
 * nothing, so nothing is removed unless a unit built before `sinceMs` carries a later mark or,
 * with `allowUnmarked`, the job used at least one unit.
 *
 * `held`: nothing was removed for want of a mark. `liveCrates`: per profile directory, how many
 * kept units compile each crate.
 */
export function pruneUnusedCargoUnits(targetDir, sinceMs, { allowUnmarked = false } = {}) {
  const result = { marked: false, held: false, kept: 0, pruned: 0, liveCrates: new Map() };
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

  if (!result.marked && !(allowUnmarked && result.kept > 0)) {
    result.held = true;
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

const JOB_START_VAR = "HOMELAB_CI_JOB_START_MS";

/**
 * Environment for the job's later steps: makes a nightly cargo mark the units it reuses, and
 * records when the job began unless an earlier step already did.
 */
export function cargoStartEnv(env = process.env, nowMs = Date.now()) {
  const lines = ["CARGO_UNSTABLE_MTIME_ON_USE=true"];
  if (!(Number(env[JOB_START_VAR]) > 0)) lines.push(`${JOB_START_VAR}=${nowMs}`);
  return lines;
}

/**
 * Prunes the build units and incremental directories the job didn't use from `targetDirs`, and
 * logs what it did. Only after a job that passed: one that failed part way never reached some of
 * the units it would have used. Returns how many units it `kept` and `pruned`, and how many
 * `incremental` directories it removed.
 */
export function pruneUnusedCargo(targetDirs, { allowUnmarked = false, env = process.env, log = console.log } = {}) {
  const total = { kept: 0, pruned: 0, incremental: 0 };
  const status = (env.INPUT_JOB_STATUS ?? "").trim();
  if (status !== "success") {
    log(`Job status is "${status || "unknown"}": kept all Cargo build units (unused ones are pruned after a job that passed).`);
    return total;
  }
  const since = Number(env[JOB_START_VAR]);
  if (!(since > 0)) {
    log(`::warning::${JOB_START_VAR} is not set, so unused Cargo build units can't be told apart. Nothing pruned.`);
    return total;
  }
  for (const dir of targetDirs) {
    const res = pruneUnusedCargoUnits(dir, since, { allowUnmarked });
    total.kept += res.kept;
    total.pruned += res.pruned;
    if (res.kept + res.pruned === 0) {
      log(`${dir}: no build units found.`);
    } else if (res.held) {
      log(
        allowUnmarked
          ? `${dir}: kept all ${res.kept} build units. No cargo command has used them since the job began.`
          : `${dir}: kept all ${res.kept} build units. None built before this job was marked as used, so either everything was built in this job or cargo isn't marking units (that needs a nightly toolchain).`,
      );
    } else {
      let incremental = 0;
      for (const [profileDir, liveCrates] of res.liveCrates) {
        incremental += pruneOrphanedIncremental(profileDir, liveCrates);
      }
      total.incremental += incremental;
      log(
        `${dir}: kept ${res.kept} build units this job used, pruned ${res.pruned} it didn't and ${incremental} orphaned incremental director${incremental === 1 ? "y" : "ies"}.`,
      );
    }
  }
  return total;
}

/** Whether `cargo --version`'s output names a cargo that honors unstable flags. */
export function isNightlyCargoVersion(versionOutput) {
  return /^cargo \S+-(nightly|dev)\b/.test((versionOutput ?? "").trim());
}

/** `cargo --version` from `cwd`, where a `rust-toolchain.toml` applies. Empty if cargo won't run. */
export function readCargoVersion({ cwd, env = process.env } = {}) {
  const res = spawnSync("cargo", ["--version"], {
    cwd: cwd && fs.existsSync(cwd) ? cwd : undefined,
    env,
    encoding: "utf8",
    timeout: 30_000,
  });
  return res.status === 0 ? (res.stdout ?? "").trim() : "";
}

/** Whether cargo marks the units it reuses: the flag is on and cargo honors it. */
export function cargoMarksUnits({ cwd, env = process.env, readVersion = readCargoVersion } = {}) {
  if (!/^(true|1)$/i.test((env.CARGO_UNSTABLE_MTIME_ON_USE ?? "").trim())) return { marks: false, version: "" };
  let version = "";
  try {
    version = readVersion({ cwd, env }) ?? "";
  } catch {
    // no cargo
  }
  return { marks: isNightlyCargoVersion(version), version };
}

/** The target directories to prune: `input`'s lines, else cargo's environment, else `target`. */
export function resolveCargoPruneDirs(input, { env = process.env, workspace = process.cwd(), home = os.homedir() } = {}) {
  let raw = (input ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
  if (raw.length === 0) {
    raw = [env.CARGO_BUILD_BUILD_DIR || env.CARGO_TARGET_DIR || env.CARGO_BUILD_TARGET_DIR || "target"];
  }
  return [...new Set(raw.map((dir) => resolveTargetPath(dir, { home, workspace })))];
}

/**
 * Parses a rustc incremental directory name (`<crate>-<hash>`, `<crate>-<hash>-main`,
 * `<crate>-<hash>-lto`, …) into its crate name and per-unit hash. Rust crate names cannot
 * contain `-`, so the first hyphen always ends the crate name and the next segment is the hash.
 */
export function parseIncrementalDirName(name) {
  const firstDash = name.indexOf("-");
  if (firstDash <= 0) return null;
  const crate = name.slice(0, firstDash);
  const rest = name.slice(firstDash + 1);
  if (!rest) return null;
  const secondDash = rest.indexOf("-");
  const hash = secondDash === -1 ? rest : rest.slice(0, secondDash);
  if (!hash) return null;
  if (secondDash !== -1 && secondDash === rest.length - 1) return null;
  return { crate, hash };
}

/**
 * Removes the `incremental/<crate>-<hash>` (and `-main`/`-lto` sibling) directories no kept unit
 * can be using. Nothing ties the hash to cargo's unit, so of each crate's `<crate>-<hash>` unit
 * groups it keeps the most recently written, as many as `liveCrates` counts units.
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
    const parsed = parseIncrementalDirName(entry.name);
    if (!parsed) continue;
    const dir = path.join(incDir, entry.name);
    let hasSession = false;
    let written = 0;
    try {
      for (const child of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!child.isDirectory()) continue;
        hasSession = true;
        written = Math.max(written, fs.statSync(path.join(dir, child.name)).mtimeMs);
      }
      if (!hasSession) {
        written = fs.statSync(dir).mtimeMs;
      }
    } catch {
      continue;
    }
    let units = byCrate.get(parsed.crate);
    if (!units) {
      units = new Map();
      byCrate.set(parsed.crate, units);
    }
    let unit = units.get(parsed.hash);
    if (!unit) {
      unit = { dirs: [], hasSession: false, written: -Infinity };
      units.set(parsed.hash, unit);
    }
    unit.dirs.push(dir);
    if (hasSession && !unit.hasSession) {
      unit.hasSession = true;
      unit.written = written;
    } else if (hasSession === unit.hasSession) {
      unit.written = Math.max(unit.written, written);
    }
  }

  let removed = 0;
  for (const [crate, units] of byCrate) {
    const sorted = [...units.values()].sort((a, b) => Number(b.hasSession) - Number(a.hasSession) || b.written - a.written);
    for (const unit of sorted.slice(liveCrates.get(crate) ?? 0)) {
      for (const dir of unit.dirs) {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
          removed += 1;
        } catch {
          // gone already
        }
      }
    }
  }
  return removed;
}

export function clearAllCargoIncremental(targetDirs) {
  let removed = 0;
  for (const dir of targetDirs) {
    for (const incDir of findIncrementalDirs(dir)) {
      try {
        fs.rmSync(incDir, { recursive: true, force: true });
        removed += 1;
      } catch {
        // gone already
      }
    }
  }
  return removed;
}

const COMPILER_ARTIFACT_SUBDIRS = ["build", "deps", ".fingerprint", "incremental"];

/**
 * Removes Cargo's compiler output (`build`, `deps`, `.fingerprint`, `incremental`) inside each
 * profile under `targetDirs`, leaving non-compiler caches such as `target/tmp/` intact.
 */
export function clearCargoCompilerArtifacts(targetDirs) {
  let removed = 0;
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
  const hasArtifacts = (profileDir) =>
    COMPILER_ARTIFACT_SUBDIRS.some((name) => fs.existsSync(path.join(profileDir, name)));
  const clearProfile = (profileDir) => {
    for (const name of COMPILER_ARTIFACT_SUBDIRS) {
      const p = path.join(profileDir, name);
      if (!fs.existsSync(p)) continue;
      try {
        fs.rmSync(p, { recursive: true, force: true });
        removed += 1;
      } catch {
        // ignore
      }
    }
  };
  for (const dir of targetDirs) {
    if (!dir || !fs.existsSync(dir)) continue;
    for (const lvl1 of subdirs(dir)) {
      if (hasArtifacts(lvl1)) {
        clearProfile(lvl1);
        continue;
      }
      for (const lvl2 of subdirs(lvl1)) {
        if (hasArtifacts(lvl2)) clearProfile(lvl2);
      }
    }
  }
  return removed;
}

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
  return a.startsWith(`${b}-`) || b.startsWith(`${a}-`);
}

function activeRustToolchainStampPath(stickyDir) {
  return path.join(stickyDir, "cache", ".toolchain-stamps", "rustup-active");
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
  if (!stickyDir || !current) {
    return { changed: false, previous: "", current, cleared: 0 };
  }
  const stampPath = activeRustToolchainStampPath(stickyDir);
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
    fs.mkdirSync(path.dirname(stampPath), { recursive: true });
    fs.writeFileSync(stampPath, `${current}\n`, "utf8");
  } catch {
    // ignore
  }
  return { changed, previous, current, cleared };
}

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
 * Once usage passes `highWaterPct`, or free space drops under `minFreeBytes`, sheds caches
 * cheapest-first until 5 points under it: incremental directories, then re-downloadable caches,
 * then (when `allowTier3` is true) at `criticalPct`, the target directories.
 */
export function runHighWaterCleanup({
  stickyDir,
  targetDirs = [],
  highWaterPct = 80,
  criticalPct = 90,
  minFreeBytes = 20 * GIB,
  allowTier3 = true,
  statfs = fs.statfsSync,
}) {
  if (!stickyDir || highWaterPct <= 0) {
    return { triggered: false, initialUsage: null, finalUsage: null, actions: [] };
  }
  const initialUsage = readDiskUsage(stickyDir, statfs);
  if (!initialUsage) {
    return { triggered: false, initialUsage: null, finalUsage: null, actions: [] };
  }

  // A small disk is governed by percentage alone.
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

  // Tier 1
  const incRemoved = clearAllCargoIncremental(targetDirs);
  if (incRemoved > 0) {
    actions.push(`cleared ${incRemoved} Cargo incremental dir(s)`);
    usage = readDiskUsage(stickyDir, statfs) ?? usage;
    if (belowTarget(usage)) {
      return { triggered: true, initialUsage, finalUsage: usage, actions };
    }
  }

  // Tier 2, cheapest to restore first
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

  // Tier 3: one clean rebuild beats ENOSPC.
  if (allowTier3 && isCritical(usage)) {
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

export function touchToolchainStamp(stampsDir, name, nowMs = Date.now()) {
  if (!stampsDir || !name) return;
  fs.mkdirSync(stampsDir, { recursive: true });
  const p = stampPathFor(stampsDir, name);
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
    // Seed missing stamps, so a toolchain ages from when it was first seen.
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
      // First seen: age it from its install time.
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

  // Oldest first, always leaving one.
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

/** The rustup and zig toolchains the job is using, as far as can be told. */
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
    RUSTUP_AUTO_INSTALL: "0",
    ...(rustupHome ? { RUSTUP_HOME: rustupHome } : {}),
    ...(cargoHome ? { CARGO_HOME: cargoHome } : {}),
    PATH: extraPath,
  };

  // From the workspace, so that rust-toolchain.toml applies without triggering a download.
  const rRes = spawnSync("rustup", ["show", "active-toolchain"], {
    cwd: fs.existsSync(workspace) ? workspace : undefined,
    env: childEnv,
    encoding: "utf8",
    timeout: 5_000,
  });
  if (rRes.status === 0 && rRes.stdout) {
    const first = rRes.stdout.trim().split(/\s+/)[0];
    if (first) rustup.push(first);
  } else {
    const uninstalled = (rRes.stderr ?? "").match(/override toolchain '([^']+)' is not installed/);
    const fallback = uninstalled?.[1] || (env.RUSTUP_TOOLCHAIN ?? "").trim() || readRustToolchainChannel(workspace);
    if (fallback) rustup.push(fallback);
  }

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
