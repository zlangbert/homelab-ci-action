import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDirectory, resolveTargetPath, subdirs } from "./filesystem.mjs";

const DAY_MS = 86_400_000;

/** Cargo writes to <profile> or <triple>/<profile>. Never descend through a linked artifact directory. */
function findCargoProfileDirs(targetDir, markers = ["build"]) {
  if (!targetDir) return [];
  const hasMarker = (dir) => markers.some((name) => isDirectory(path.join(dir, name)));
  return subdirs(targetDir).flatMap((dir) => hasMarker(dir) ? [dir] : subdirs(dir).filter(hasMarker));
}

// A build/ or deps/ directory alone may belong to the repository. Require
// Cargo's profile lock before removing whole compiler output directories.
function compilerProfiles(targetDir, markers) {
  if (!isDirectory(targetDir)) return [];
  return findCargoProfileDirs(targetDir, markers).filter((profile) => {
    try {
      return fs.lstatSync(path.join(profile, ".cargo-lock")).isFile();
    } catch {
      return false;
    }
  });
}

function findIncrementalDirs(targetDir) {
  return compilerProfiles(targetDir, ["incremental"]).map((dir) => path.join(dir, "incremental"));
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
          const fingerprint = path.join(unitDir, "fingerprint");
          if (!isDirectory(fingerprint)) continue;
          files = fs.readdirSync(fingerprint);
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
function readCargoVersion({ cwd, env = process.env } = {}) {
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
  if (!isDirectory(incDir)) return 0;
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
  for (const dir of targetDirs) {
    for (const profile of compilerProfiles(dir, COMPILER_ARTIFACT_SUBDIRS)) {
      for (const name of COMPILER_ARTIFACT_SUBDIRS) {
        const artifact = path.join(profile, name);
        if (!isDirectory(artifact)) continue;
        try {
          fs.rmSync(artifact, { recursive: true, force: true });
          removed += 1;
        } catch {
          // Best effort, e.g. a file is still open on Windows.
        }
      }
    }
  }
  return removed;
}
