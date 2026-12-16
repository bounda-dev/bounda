// The local check before a push, one at a time across the clone's worktrees (heavy.ts):
// `node scripts/check.ts [--affected] [--base <ref>] [--dry-run]`.
//
// Lint, build, generate and typecheck run whole, as they are cheap and typecheck needs every
// package built. The whole Vitest run comes last; with `--affected`, only the projects the change
// since `--base` (origin/main) reaches (affected.ts), and the whole run when it reaches the
// toolchain or root config. `--dry-run` prints that choice and stops.
import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";
import { type CheckPlan, planCheck } from "./affected.ts";
import { runCommand, withHeavyRunLock } from "./heavy.ts";
import { changedFiles, readUnits } from "./workspace.ts";

const { values } = parseArgs({
  options: {
    affected: { type: "boolean", default: false },
    base: { type: "string", default: "origin/main" },
    "dry-run": { type: "boolean", default: false },
  },
});

const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();

const plan = (): CheckPlan => {
  if (!values.affected) return { kind: "full", reason: "" };
  const changed = changedFiles(root, values.base);
  if (changed === undefined)
    return { kind: "full", reason: `no commit shared with ${values.base}` };
  return planCheck(changed, readUnits(root));
};

const chosen = plan();
const label = values.affected ? "pnpm check:affected" : "pnpm check";
const tests: readonly (readonly string[])[] =
  chosen.kind === "full"
    ? [["test"]]
    : chosen.projects.length === 0
      ? []
      : [["exec", "vitest", "run", ...chosen.projects.flatMap((name) => ["--project", name])]];

process.stderr.write(
  chosen.kind === "full"
    ? `${label}: the whole suite${chosen.reason === "" ? "" : ` (${chosen.reason})`}.\n`
    : `${label}: tests of ${chosen.projects.join(", ") || "nothing"}, from the changes since ${values.base}.\n`,
);

if (!values["dry-run"]) {
  const steps = [["lint"], ["build"], ["generate"], ["typecheck"], ...tests];
  process.exitCode = await withHeavyRunLock(label, async () => {
    for (const step of steps) {
      const code = await runCommand("pnpm", step);
      if (code !== 0) return code;
    }
    return 0;
  });
}
