// Plans a package's mutation run and writes it under `plan/<package>/`: `plan.json`, the mode,
// the tree and the files of each shard, with the part it takes of those it shares, and `seed.json`, the report the shards start from, when
// an earlier run left one:
// `node .github/scripts/mutation-plan.ts <package> <mode> <tree> <report.json>...`, with the
// most shards the package may take in MUTATION_MAX_SHARDS, the minutes its slowest should take
// in MUTATION_TARGET_MINUTES and the mutation job's timeout in MUTATION_TIMEOUT_MINUTES.
//
// The reports are the package's from earlier runs, the closest to this one first; those missing
// are skipped. Beside each, `<report>.tree` names the tree the report holds whole, as <tree> names
// this run's: the package's sources and all its results depend on. Beside it too may be
// `<report>.pace.json`, the pace the run that wrote it measured (mutation/pace.ts): the plan
// predicts by the closest report's that has one, and copies it to `plan/<package>/pace.json`,
// where the report of this run reads it to measure its own. A report of this very tree leaves
// nothing to test, so the plan takes no shard and the report stands as the run's own;
// under `incremental` only once no survivor in it awaits a test. Every shard reads the same plan,
// made once, so no mutant is tested twice or never. It prints what it planned, each shard with
// the time its job should take.
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mutateFiles, sharesFiles } from "./mutation/files.ts";
import { owesSurvivors } from "./mutation/mask.ts";
import { parseMode } from "./mutation/mode.ts";
import { DEFAULT_PACE, parsePace } from "./mutation/pace.ts";
import { INITIAL_RUN_MUTANTS, planFewestShards, type Shard } from "./mutation/plan.ts";
import { type Planned, planDirectory } from "./mutation/planned.ts";
import type { Report } from "./mutation/report.ts";
import { seedReport } from "./mutation/seed.ts";

// A shard predicted past this share of its job's timeout may not finish within it.
const NEAR_TIMEOUT = 0.8;

const [name = "", modeText, tree = "", ...reports] = process.argv.slice(2);
const mode = parseMode(modeText);
const maxShards = Number(process.env.MUTATION_MAX_SHARDS);
const targetMinutes = Number(process.env.MUTATION_TARGET_MINUTES);
const timeoutMinutes = Number(process.env.MUTATION_TIMEOUT_MINUTES);
if (
  name === "" ||
  tree === "" ||
  !Number.isInteger(maxShards) ||
  maxShards < 1 ||
  !(targetMinutes > 0) ||
  !(timeoutMinutes > 0)
) {
  throw new Error(
    "usage: MUTATION_MAX_SHARDS=<shards> MUTATION_TARGET_MINUTES=<minutes> MUTATION_TIMEOUT_MINUTES=<minutes> mutation-plan.ts <package> <mode> <tree> <report.json>...",
  );
}
const directory = join("packages", name);
const output = planDirectory(name);
mkdirSync(output, { recursive: true });
const read = (path: string): string | undefined =>
  existsSync(path) ? readFileSync(path, "utf8") : undefined;
const parsed = new Map<string, Report>();
const readReport = (path: string): Report => {
  const report = parsed.get(path) ?? (JSON.parse(readFileSync(path, "utf8")) as Report);
  parsed.set(path, report);
  return report;
};
const writePlan = (shards: readonly Shard[]): void => {
  const planned: Planned = {
    mode,
    tree,
    shards: shards.map(({ files }) => files),
    parts: shards.map(({ parts }) => parts),
    work: shards.map(({ work }) => work),
  };
  writeFileSync(join(output, "plan.json"), `${JSON.stringify(planned)}\n`);
};
const treeOf = (report: string): string | undefined =>
  read(report.replace(/\.json$/, ".tree"))?.trim();
const say = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

const found = reports.filter((path) => existsSync(path));
const paced = found
  .map((path) => path.replace(/\.json$/, ".pace.json"))
  .find((path) => existsSync(path));
const measured = paced === undefined ? undefined : parsePace(readFileSync(paced, "utf8"));
if (measured !== undefined)
  writeFileSync(join(output, "pace.json"), `${JSON.stringify(measured)}\n`);
const pace = measured ?? DEFAULT_PACE;
const whole =
  mode === "full"
    ? undefined
    : found.find(
        (path) =>
          treeOf(path) === tree && (mode === "regressions" || !owesSurvivors(readReport(path))),
      );
if (whole !== undefined) {
  copyFileSync(whole, join(output, "seed.json"));
  writePlan([]);
  say(`${name}: nothing to test, ${whole} holds the results of this tree`);
} else {
  const files = mutateFiles(directory).map((path) => ({
    path,
    source: readFileSync(join(directory, path), "utf8"),
  }));
  const testSource = (path: string): string | undefined => read(join(directory, path));
  const seed = seedReport({ candidates: found.map(readReport), files, testSource, mode });
  const [only] = found;
  // A lone report is the seed as it stands: copied, a hundred megabytes are not written anew.
  if (only !== undefined && found.length === 1) copyFileSync(only, join(output, "seed.json"));
  else if (seed !== undefined) writeFileSync(join(output, "seed.json"), JSON.stringify(seed));
  // The code before the change is the furthest report's, main's: a run of the change may have
  // tested already what it left of the files it moved code out of.
  const furthest = found.at(-1);
  const base = found.length > 1 && furthest !== undefined ? readReport(furthest) : seed;
  const plan = planFewestShards({
    files,
    report: seed,
    base,
    testSource,
    mode,
    maxShards,
    targetMinutes,
    splits: sharesFiles(directory),
    pace,
  });
  writePlan(plan);
  say(
    found.length === 0
      ? `${name}: no earlier report, every mutant is tested`
      : `${name}: from ${found.join(", ")}`,
  );
  say(
    `${name}: ${pace.setupMinutes} minutes of setup a shard, ${pace.factor} minutes a minute of work${measured === undefined ? " (no run has measured it yet)" : ""}`,
  );
  for (const [index, { files: paths, parts, mutants, instrumented, minutes }] of plan.entries()) {
    const shared = Object.entries(parts).map(
      ([path, { index: part, of }]) => `, part ${part + 1} of ${of} of ${path}`,
    );
    say(
      `${name} ${index + 1}/${plan.length}: ${paths.length} files holding ${Math.round(instrumented)} mutants, ${Math.round(mutants)} to run, about ${Math.ceil(minutes)} minutes${shared.join("")}`,
    );
    // The most shards allowed were not enough to keep its initial test run within the heap.
    if (instrumented > INITIAL_RUN_MUTANTS && paths.length > 1) {
      say(
        `::warning::Shard ${index + 1}/${plan.length} of ${name} holds ${Math.round(instrumented)} mutants, past the ${INITIAL_RUN_MUTANTS} its initial test run fits: raise the package's most shards`,
      );
    }
    // Every file that could be shared out was: the package needs more shards, or fewer minutes a
    // mutant.
    if (minutes > timeoutMinutes * NEAR_TIMEOUT) {
      say(
        `::warning::Shard ${index + 1}/${plan.length} of ${name} is predicted to take ${Math.ceil(minutes)} of its ${timeoutMinutes} minutes`,
      );
    }
  }
}
