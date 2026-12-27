import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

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
export function linkDir(targetPath, stickyTarget) {
  fs.mkdirSync(stickyTarget, { recursive: true });
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const stat = fs.lstatSync(targetPath, { throwIfNoEntry: false });
  const link = (file) => fs.symlinkSync(stickyTarget, file, process.platform === "win32" ? "junction" : "dir");
  if (!stat) return link(targetPath);

  if (stat.isSymbolicLink()) {
    if (fs.existsSync(targetPath) && fs.realpathSync.native(targetPath) === fs.realpathSync.native(stickyTarget)) return;
    fs.unlinkSync(targetPath);
    return link(targetPath);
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
    link(targetPath);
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

/** Never follow links when maintaining or evicting managed caches. */
export function cacheDirectory(stickyDir, relative, { create = false } = {}) {
  let dir = stickyDir;
  for (const part of ["cache", ...relative.split("/")]) {
    if (!part || part === "." || part === ".." || part.includes("\\")) return null;
    dir = path.join(dir, part);
    if (create && !fs.existsSync(dir)) {
      try {
        fs.mkdirSync(dir);
      } catch {
        return null;
      }
    }
    if (!isDirectory(dir)) return null;
  }
  return dir;
}

export function appendGithubFile(filePath, lines) {
  if (!filePath || lines.length === 0) return;
  fs.appendFileSync(filePath, lines.join("\n") + "\n", "utf8");
}
