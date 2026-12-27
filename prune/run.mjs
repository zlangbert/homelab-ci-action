import { appendGithubFile } from "../filesystem.mjs";
import { cargoMarksUnits, cargoStartEnv, pruneUnusedCargo, resolveCargoPruneDirs } from "../cargo.mjs";

const TOOLS = ["cargo"];

// A mistake in the workflow: fails the step. Anything else only warns.
class UsageError extends Error {}

function start() {
  const lines = cargoStartEnv();
  appendGithubFile(process.env.GITHUB_ENV, lines);
  console.log(lines.join("\n"));
}

function prune() {
  const workspace = process.env.GITHUB_WORKSPACE || process.cwd();
  const { marks, version } = cargoMarksUnits({ cwd: workspace });
  console.log(`${version || "cargo: not run"}${marks ? "" : " (not marking units: pruning only where a reused unit carries a mark)"}`);
  const total = pruneUnusedCargo(resolveCargoPruneDirs(process.env.INPUT_TARGET_DIRS, { workspace }), {
    allowUnmarked: marks,
  });
  appendGithubFile(process.env.GITHUB_OUTPUT, [`kept=${total.kept}`, `pruned=${total.pruned}`]);
}

/** `start` in the action's pre step, at the beginning of the job; `prune` where the step is placed. */
export function run(phase) {
  try {
    const tools = (process.env.INPUT_TOOLS || "cargo").toLowerCase().split(/[\s,]+/).filter(Boolean);
    const unknown = tools.find((tool) => !TOOLS.includes(tool));
    if (unknown) throw new UsageError(`unsupported tool ${JSON.stringify(unknown)} (supported: ${TOOLS.join(", ")})`);
    if (!tools.includes("cargo")) return;
    if (phase === "start") start();
    else prune();
  } catch (err) {
    if (err instanceof UsageError) {
      console.log(`::error::${err.message}`);
      process.exit(1);
    }
    console.log(`::warning::cache prune failed: ${err?.stack ?? err}`);
  }
}
