import fs from "node:fs";
import path from "node:path";
import { createDirectoryLink, isDirectory, isDescendant, pathsFor, stickyDirectory } from "./filesystem.mjs";

// Preserve the runner's _work/<repo>/<repo> suffix so existing checkouts and build paths survive.
function workspacePaths(stickyDir, workspace) {
  if (!workspace || !path.isAbsolute(workspace) || !path.isAbsolute(stickyDir)) {
    throw new Error("Expected absolute GITHUB_WORKSPACE and sticky disk paths");
  }
  const parent = path.dirname(workspace);
  const work = path.dirname(parent);
  const repo = path.basename(workspace);
  const validRepo = /^[\w.-]+$/.test(repo) && repo !== "." && repo !== "..";
  if (!validRepo || path.basename(work) !== "_work" || path.basename(parent) !== repo ||
      !isDirectory(work) || !isDirectory(parent) || !isDirectory(stickyDir)) {
    throw new Error("Expected real runner and disk directories and GITHUB_WORKSPACE at _work/<repo>/<repo>");
  }

  const disk = fs.realpathSync.native(stickyDir);
  const runner = fs.realpathSync.native(work);
  if (!path.relative(disk, runner) || isDescendant(disk, runner) || isDescendant(runner, disk)) {
    throw new Error("Overlapping runner and sticky disk directories");
  }
  return { disk, parent, repo };
}

export function mapWorkspace(stickyDir, workspace) {
  const { disk, parent, repo } = workspacePaths(stickyDir, workspace);
  const source = fs.lstatSync(workspace);
  const linked = source.isSymbolicLink();
  if (!linked && (!source.isDirectory() || fs.readdirSync(workspace).length)) {
    throw new Error("Expected an empty GITHUB_WORKSPACE. Run the workspace preset before checkout.");
  }

  const checkout = stickyDirectory(disk, ["_work", repo, repo], { create: !linked });
  if (!checkout) throw new Error("Expected a real checkout directory on the sticky disk");
  if (linked) {
    const link = path.resolve(parent, fs.readlinkSync(workspace));
    if (path.relative(checkout, link) || path.relative(checkout, fs.realpathSync.native(workspace))) {
      throw new Error("GITHUB_WORKSPACE already links to a different directory");
    }
  }
  // actions/checkout can clear a directory it doesn't recognize as a repository.
  if (!isDirectory(path.join(checkout, ".git")) && fs.readdirSync(checkout).length) {
    throw new Error("Expected an empty sticky checkout or a real .git directory at " + checkout);
  }
  if (linked) return checkout;

  // Node actions start in GITHUB_WORKSPACE. Release the Windows cwd handle
  // before rmdir. Never merge a checkout or recursively delete job files.
  process.chdir(parent);
  fs.rmdirSync(workspace);
  try {
    createDirectoryLink(checkout, workspace);
  } catch (err) {
    fs.mkdirSync(workspace, { recursive: true });
    throw err;
  }
  console.log(`Sticky workspace: ${workspace} -> ${checkout}`);
  return checkout;
}

// A restored checkout can belong to a previous VM's user. Git checks the physical
// path, and actions/checkout's temporary safe.directory ends with its own step.
export function workspaceGitEnv(checkout, env = process.env, platform = process.platform) {
  if (/[\r\n]/.test(checkout)) throw new Error("Sticky checkout path contains a line break");
  const directory = checkout.replaceAll(pathsFor(platform).sep, "/");
  const count = env.GIT_CONFIG_COUNT || "0";
  const index = Number(count);
  if (!/^\d+$/.test(count) || index >= 2147483647) throw new Error("Invalid GIT_CONFIG_COUNT");
  if (index > 0 && env[`GIT_CONFIG_KEY_${index - 1}`] === "safe.directory" &&
      env[`GIT_CONFIG_VALUE_${index - 1}`] === directory) return [];
  return [
    `GIT_CONFIG_COUNT=${index + 1}`,
    `GIT_CONFIG_KEY_${index}=safe.directory`,
    `GIT_CONFIG_VALUE_${index}=${directory}`,
  ];
}
