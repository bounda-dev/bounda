// Turns what the shards of a package's mutation run left into the run's report:
// `node .github/scripts/mutation-report.ts <package>`. It reads the plan under `plan/<package>/`
// and each shard's `mutation.json` and `files.json` under
// `shards/mutation-<package>-<shard>-of-<shards>/`, and writes:
// - `mutation/out/<package>.json`, the report of the whole package as one run would write it,
//   the mutants the run masked given back their verdict: the next run's seed;
// - `mutation/out/<package>.tree`, naming the plan's tree as the one the report holds whole, or
//   no tree when a shard left no report, as its files keep the results the seed had;
// - `mutation/out/<package>.pace.json`, the pace the plan used moved toward the one the shards'
//   `timing.json` measured (mutation/pace.ts);
// - `mutation/view/<package>.html` and `mutation/view/<package>.json`, the report without its
//   tests, to open in a browser and to send to the Stryker dashboard.
// It prints the summary as Markdown: the score, and the mutants this run found undetected.
//
// It exits with BELOW_BREAK when the score is under the `thresholds.break` of the package's
// Stryker configuration, which no shard holds on its own.
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { mutateFiles } from "./mutation/files.ts";
import { undetectedBy } from "./mutation/found.ts";
import {
  NOT_TESTED_AGAIN,
  owesSurvivors,
  settleSurvivors,
  unmaskVerdicts,
} from "./mutation/mask.ts";
import { mergeReports, type ShardReport } from "./mutation/merge.ts";
import { measurePace, parsePace, type ShardTiming } from "./mutation/pace.ts";
import { ownResults } from "./mutation/part.ts";
import { type Held, planDirectory, readPlanned } from "./mutation/planned.ts";
import { type Report, scoreOf } from "./mutation/report.ts";
import { reportHtml, viewOf } from "./mutation/view.ts";

const BELOW_BREAK = 2;
// The mutants the summary lists; the report holds them all.
const LISTED = 100;

const [name = ""] = process.argv.slice(2);
if (name === "") throw new Error("usage: mutation-report.ts <package>");
const directory = join("packages", name);
const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, "utf8")) as T;
const say = (line = ""): void => {
  process.stdout.write(`${line}\n`);
};

const { mode, tree, shards: plan, parts: planParts, work } = readPlanned(name);
const planned = plan.length;
const seedPath = join(planDirectory(name), "seed.json");
const seed = existsSync(seedPath) ? readJson<Report>(seedPath) : undefined;
const shardDirectories = Array.from({ length: planned }, (_, index) =>
  join("shards", `mutation-${name}-${index + 1}-of-${planned}`),
);
const shards = shardDirectories.flatMap((shard, index): readonly ShardReport[] => {
  if (!existsSync(join(shard, "mutation.json"))) return [];
  const held = readJson<Held>(join(shard, "files.json"));
  const { parts } = held;
  // Left by an earlier attempt of the run, whose plan shared the files out otherwise: its parts and
  // those of the others may leave mutants out between them.
  if (!isDeepStrictEqual(parts, planParts[index])) return [];
  const files = new Set(held.files);
  // What is not the shard's own is let go here: a package of many shards is not held in memory
  // once for each.
  const report = ownResults({
    report: readJson<Report>(join(shard, "mutation.json")),
    files,
    parts,
  });
  const unmasked =
    mode === "full" || seed === undefined ? report : unmaskVerdicts({ report, seed });
  return [{ report: mode === "regressions" ? unmasked : settleSurvivors(unmasked), files, parts }];
});

// Nothing to tell: a run stopped before any shard of a package no earlier run knows had ended.
if (shards.length === 0 && seed === undefined) {
  say(`### ${name}: no report`);
  say();
  say(`None of its ${planned} shards left a report, and no earlier run had.`);
  say();
  process.exit();
}

const output = join("mutation", "out");
const view = join("mutation", "view");
mkdirSync(output, { recursive: true });
mkdirSync(view, { recursive: true });

const pacePath = join(planDirectory(name), "pace.json");
const pace = measurePace({
  previous: existsSync(pacePath) ? parsePace(readFileSync(pacePath, "utf8")) : undefined,
  timings: shardDirectories.flatMap((shard, index): ShardTiming[] => {
    const timing = join(shard, "timing.json");
    return existsSync(timing)
      ? [{ ...readJson<Omit<ShardTiming, "work">>(timing), work: work[index] ?? 0 }]
      : [];
  }),
});
if (pace !== undefined) {
  writeFileSync(join(output, `${name}.pace.json`), `${JSON.stringify(pace)}\n`);
}
// With no shard planned the seed already holds this tree's results, and is the run's report.
const report =
  planned === 0 && seed !== undefined
    ? seed
    : mergeReports({
        shards,
        previous: seed,
        keep: mutateFiles(directory).map((path) => ({
          path,
          source: readFileSync(join(directory, path), "utf8"),
        })),
        testSource: (path) =>
          existsSync(join(directory, path))
            ? readFileSync(join(directory, path), "utf8")
            : undefined,
      });
if (planned === 0) copyFileSync(seedPath, join(output, `${name}.json`));
else writeFileSync(join(output, `${name}.json`), JSON.stringify(report));
writeFileSync(join(output, `${name}.tree`), shards.length === planned ? `${tree}\n` : "");

const readable = viewOf(report);
writeFileSync(join(view, `${name}.json`), JSON.stringify(readable));
const stryker = createRequire(
  createRequire(import.meta.url).resolve("@stryker-mutator/core/package.json"),
);
writeFileSync(
  join(view, `${name}.html`),
  reportHtml({
    report: readable,
    elements: readFileSync(
      stryker.resolve("mutation-testing-elements/dist/mutation-test-elements.js"),
      "utf8",
    ),
  }),
);

const { score, detected, valid, survived, noCoverage } = scoreOf(report);
const { thresholds } = readJson<{ readonly thresholds?: { readonly break?: number | null } }>(
  join(directory, "stryker.config.json"),
);
const below = typeof thresholds?.break === "number" && score < thresholds.break;
const awaiting = Object.values(report.files).reduce(
  (count, { mutants }) =>
    count + mutants.filter(({ statusReason }) => statusReason === NOT_TESTED_AGAIN).length,
  0,
);
say(`### ${name}: ${score.toFixed(2)}`);
say();
say(
  `${detected} of ${valid} mutants detected, ${survived} survived, ${noCoverage} without coverage.`,
);
if (below) say(`**Under the break threshold of ${thresholds?.break}.**`);
if (planned === 0) say("Nothing to test: an earlier run already holds the results of this tree.");
else if (shards.length < planned) {
  say(
    `**${planned - shards.length} of ${planned} shards left no report:** their files keep the results the run started from.`,
  );
}
if (owesSurvivors(report)) {
  say(
    `The score is a floor: ${awaiting} survivors were not tested against the tests changed since they survived, which an \`incremental\` run does.`,
  );
}
const undetected = undetectedBy({ shards, seed });
if (undetected.length > 0) {
  const oneLine = (text: string | undefined): string => {
    const [first = ""] = (text ?? "").split("\n");
    return first.length > 80 ? `${first.slice(0, 80)}…` : first;
  };
  say();
  say(`<details><summary>${undetected.length} undetected mutants this run found</summary>`);
  say();
  say("```text");
  for (const { path, mutant } of undetected.slice(0, LISTED)) {
    const { line, column } = mutant.location?.start ?? { line: 0, column: 0 };
    say(
      `${path}:${line}:${column} ${mutant.status} ${mutant.mutatorName ?? ""} ${oneLine(mutant.replacement)}`,
    );
  }
  if (undetected.length > LISTED) say(`and ${undetected.length - LISTED} more, in the report`);
  say("```");
  say();
  say("</details>");
}
say();
if (below) process.exitCode = BELOW_BREAK;
