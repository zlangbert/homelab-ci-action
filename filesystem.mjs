import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export const pathsFor = (platform) => platform === "win32" ? path.win32 : path.posix;

/** Expands the home directory and resolves relative paths against the workspace. */
export function resolveTargetPath(rawPath, { home = os.homedir(), workspace = process.cwd(), platform = process.platform } = {}) {
  const paths = pathsFor(platform);
  if (rawPath === "~") return home;
  if (rawPath.startsWith("~/") || (platform === "win32" && rawPath.startsWith("~\\"))) {
    return paths.join(home, rawPath.slice(2));
  }
  return paths.resolve(workspace, rawPath);
}

export function isDescendant(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative !== "" && !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
}

/** Windows directory junctions work for a standard account without symlink privileges. */
export function createDirectoryLink(target, link) {
  fs.symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
}

/** Migrate tool caches only. A checkout must never merge two working trees. */
export function linkDir(targetPath, stickyTarget) {
  fs.mkdirSync(stickyTarget, { recursive: true });
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const stat = fs.lstatSync(targetPath, { throwIfNoEntry: false });
  if (!stat) return createDirectoryLink(stickyTarget, targetPath);

  if (stat.isSymbolicLink()) {
    if (fs.existsSync(targetPath) && fs.realpathSync.native(targetPath) === fs.realpathSync.native(stickyTarget)) return;
    fs.unlinkSync(targetPath);
    return createDirectoryLink(stickyTarget, targetPath);
  }
  if (!stat.isDirectory()) throw new Error("Expected a directory at " + targetPath);
  const source = fs.realpathSync.native(targetPath);
  const destination = fs.realpathSync.native(stickyTarget);
  if (!path.relative(source, destination)) return;
  if (isDescendant(source, destination) || isDescendant(destination, source)) {
    throw new Error("Overlapping cache directories at " + targetPath);
  }

  // Keep the original directory intact until both the copy and link succeed.
  mergeMissing(targetPath, stickyTarget);
  const backup = targetPath + ".sticky-" + crypto.randomUUID();
  fs.renameSync(targetPath, backup);
  try {
    createDirectoryLink(stickyTarget, targetPath);
  } catch (err) {
    fs.renameSync(backup, targetPath);
    throw err;
  }
  fs.rmSync(backup, { recursive: true, force: true });
}

function mergeMissing(srcDir, dstDir) {
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (fs.existsSync(dst)) {
      if (entry.isDirectory() && isDirectory(dst)) {
        mergeMissing(src, dst);
      }
      continue;
    }
    fs.cpSync(src, dst, { recursive: true, verbatimSymlinks: true });
  }
}

export function subdirs(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => path.join(dir, e.name));
  } catch {
    return [];
  }
}

export function isDirectory(dir) {
  try {
    return fs.lstatSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/** A mount path alone does not mean the guest has finished attaching the disk. */
export async function stickyDisk(env = process.env) {
  const dir = env.RUNS_ON_STICKYDISK_DIR;
  if (!dir) return { name: "" };
  const name = env.RUNS_ON_STICKYDISK_NAME ?? "";
  const ready = env.RUNS_ON_STICKYDISK_READY_FILE;
  const unavailable = env.RUNS_ON_STICKYDISK_UNAVAILABLE_FILE;
  const deadline = Date.now() + 15_000;
  for (;;) {
    if (unavailable && fs.existsSync(unavailable)) {
      return { name, warning: `Sticky disk ${name || "(default)"} is marked unavailable (${unavailable}).` };
    }
    if (!ready || fs.existsSync(ready)) return { name, dir };
    if (Date.now() >= deadline) return { name, warning: `Timed out waiting for sticky disk ready marker ${ready}.` };
    await delay(250);
  }
}

/** Check each component before descending into a restored disk, including when creating directories. */
export function stickyDirectory(stickyDir, parts, { create = false } = {}) {
  let dir = stickyDir;
  for (const part of parts) {
    if (!part || part === "." || part === ".." || /[\\/]/.test(part)) return null;
    dir = path.join(dir, part);
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (create && !stat) fs.mkdirSync(dir);
    else if (!stat?.isDirectory()) return null;
  }
  return dir;
}

/** Housekeeping skips inaccessible caches. Workspace setup propagates filesystem errors. */
export function cacheDirectory(stickyDir, relative, options) {
  try {
    return stickyDirectory(stickyDir, ["cache", ...relative.split("/")], options);
  } catch {
    return null;
  }
}

export function appendGithubFile(filePath, lines) {
  if (!filePath || lines.length === 0) return;
  fs.appendFileSync(filePath, lines.join("\n") + "\n", "utf8");
}
