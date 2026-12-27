import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cacheDirectory, isDescendant, isDirectory, pathsFor, resolveTargetPath } from "./filesystem.mjs";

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

/** Subdirectory name under `<stickyDir>/cache/custom/` for a custom path. */
function customKeyFor(rawPath) {
  const slug = rawPath
    .replace(/^~[\\/]/, "home-")
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  const hash = crypto.createHash("sha256").update(rawPath).digest("hex").slice(0, 12);
  return `${slug || "path"}-${hash}`;
}

function customCachePath({ key, version }) {
  // A plain cache belongs to the tool, so it must never be treated as a list of versions.
  return version ? `custom-versions/${key}/${version}` : `custom/${key}`;
}

/** The env exports, PATH additions and symlinks the `sticky_cache` entries ask for. */
export function planStickyMappings(
  entries,
  stickyDir,
  { home = os.homedir(), workspace = process.cwd(), platform = process.platform } = {},
) {
  const { join } = pathsFor(platform);
  const cacheRoot = join(stickyDir, "cache");
  const envs = {};
  const addPaths = [];
  const links = []; // [targetPath, stickyTarget]
  const mkdirs = [cacheRoot];
  // Only successfully planned mappings authorize housekeeping. Save this policy for post.
  const disposable = new Set();
  const custom = [];
  let cargoSources = false;
  let zig = false;
  const warnings = [];

  const addEnvDir = (key, rel) => {
    const dir = join(cacheRoot, rel);
    mkdirs.push(dir);
    envs[key] = dir;
    return dir;
  };

  const addCache = (key, rel) => {
    addEnvDir(key, rel);
    disposable.add(rel);
  };

  for (const entry of entries) {
    switch (entry.mode) {
      case "rust":
      case "cargo": {
        cargoSources = true;
        links.push([join(home, ".cargo", "registry"), join(cacheRoot, "cargo", "registry")]);
        links.push([join(home, ".cargo", "git"), join(cacheRoot, "cargo", "git")]);
        break;
      }
      case "rust-target":
      case "cargo-target": {
        addEnvDir("CARGO_TARGET_DIR", "cargo-target");
        break;
      }
      case "rustup": {
        addEnvDir("RUSTUP_HOME", "rustup");
        cargoSources = true;
        const cargoBin = join(addEnvDir("CARGO_HOME", "cargo"), "bin");
        mkdirs.push(cargoBin);
        addPaths.push(cargoBin);
        break;
      }
      case "zig": {
        addCache("ZIG_GLOBAL_CACHE_DIR", "zig/cache");
        if (platform !== "win32") {
          zig = true;
          links.push([join(home, ".local", "share", "zig"), join(cacheRoot, "zig", "toolchains")]);
        }
        break;
      }
      case "go": {
        addCache("GOMODCACHE", "go/mod");
        addCache("GOCACHE", "go/build");
        break;
      }
      case "node":
      case "npm": {
        addCache("npm_config_cache", "npm");
        break;
      }
      case "pnpm": {
        addCache("PNPM_STORE_DIR", "pnpm-store");
        break;
      }
      case "bun": {
        addCache("BUN_INSTALL_CACHE_DIR", "bun");
        break;
      }
      case "uv": {
        addCache("UV_CACHE_DIR", "uv");
        break;
      }
      case "python":
      case "pip": {
        addCache("PIP_CACHE_DIR", "pip");
        break;
      }
      case "homebrew":
      case "brew": {
        if (platform === "win32") {
          warnings.push("Homebrew is unavailable on Windows, skipping this preset.");
          break;
        }
        addCache("HOMEBREW_CACHE", "homebrew");
        break;
      }
      case "xcode":
      case "spm": {
        if (platform !== "darwin") {
          warnings.push(`sticky_cache preset ${JSON.stringify(entry.mode)} is macOS-only; skipping on ${platform}.`);
          break;
        }
        disposable.add("xcode/DerivedData").add("xcode/swiftpm");
        links.push([
          join(home, "Library", "Developer", "Xcode", "DerivedData"),
          join(cacheRoot, "xcode", "DerivedData"),
        ]);
        links.push([
          join(home, "Library", "Caches", "org.swift.swiftpm"),
          join(cacheRoot, "xcode", "swiftpm"),
        ]);
        break;
      }
      case "custom": {
        for (const raw of entry.paths) {
          const target = resolveTargetPath(raw, { home, workspace, platform });
          const mapping = { key: customKeyFor(raw), version: entry.version };
          custom.push(mapping);
          links.push([target, join(cacheRoot, customCachePath(mapping))]);
        }
        break;
      }
      default:
        throw new Error(`unsupported sticky_cache mode: ${JSON.stringify(entry.mode)}`);
    }
  }

  const cargoTarget = Boolean(envs.CARGO_TARGET_DIR);
  const policy = {
    cargo: cargoSources || cargoTarget,
    cargoTarget,
    rustup: Boolean(envs.RUSTUP_HOME),
    zig,
    custom,
    disposable: cargoSources
      ? ["cargo/registry/src", ...disposable, "cargo/git/checkouts", "cargo/registry/cache"]
      : [...disposable],
  };
  return { mkdirs, envs, addPaths, links, policy, warnings };
}

/** Select the current job's Cargo output for artifact pruning, never a root to delete. */
export function collectCargoTargetDirs(stickyDir, { policy, workspace, cargoTargetDir = "" }) {
  if (!policy.cargo) return [];
  if (policy.cargoTarget) {
    const managed = cacheDirectory(stickyDir, "cargo-target");
    return managed ? [managed] : [];
  }

  try {
    // The workspace can be a junction or symlink. Resolve it before
    // comparing paths, including absolute CARGO_TARGET_DIR values.
    const disk = fs.realpathSync.native(stickyDir);
    const work = path.join(disk, "_work");
    const checkout = fs.realpathSync.native(workspace);
    const target = fs.realpathSync.native(path.resolve(workspace, cargoTargetDir || "target"));
    if (!isDirectory(target) || !isDescendant(disk, target)) return [];
    if (!path.relative(checkout, target) || isDescendant(target, checkout)) return [];
    if (isDirectory(work) && isDescendant(work, checkout) && isDescendant(checkout, target)) {
      return [target];
    }
    // A workflow can explicitly link target onto the disk, even with an ephemeral checkout.
    for (const mapping of policy.custom) {
      const mapped = cacheDirectory(disk, customCachePath(mapping));
      if (mapped && !path.relative(mapped, target)) return [target];
    }
  } catch {
    // The target may not exist yet.
  }
  return [];
}
