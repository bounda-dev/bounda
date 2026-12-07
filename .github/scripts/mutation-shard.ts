// Prepares one shard of a package's mutation run from the plan under `plan/<package>/`:
// `node .github/scripts/mutation-shard.ts <package> <shard>`, the shard counted from 1. It
// writes, in the package, the incremental file Stryker starts from (the plan's seed, under
// `regressions` with its survivors masked; none under `full`), `reports/mutation/files.json`, the
// files the shard mutates, and `reports/mutation/stryker.shard.json`, the package's Stryker
// configuration narrowed to them: `stryker run reports/mutation/stryker.shard.json` runs it.
//
// The shard never fails on the score: its report holds masked survivors as killed, or only its
// own files, so the break threshold is held to the merged report by mutation-report.ts.
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { maskSurvivors } from "./mutation/mask.ts";
import { planDirectory, readPlanned } from "./mutation/planned.ts";
import type { Report } from "./mutation/report.ts";

const [name = "", shardText = ""] = process.argv.slice(2);
const shard = Number(shardText);
if (name === "" || !Number.isInteger(shard) || shard < 1) {
  throw new Error("usage: mutation-shard.ts <package> <shard>");
}
const directory = join("packages", name);
const { mode, shards } = readPlanned(name);
const files = shards[shard - 1];
// With no file to narrow it to, Stryker would mutate the whole package.
if (files === undefined || files.length === 0) {
  throw new Error(`The plan gives shard ${shard} of ${name} no file`);
}

const config = JSON.parse(readFileSync(join(directory, "stryker.config.json"), "utf8")) as {
  readonly incrementalFile: string;
  readonly thresholds?: Readonly<Record<string, unknown>>;
  readonly [option: string]: unknown;
};
const incremental = join(directory, config.incrementalFile);
const seed = join(planDirectory(name), "seed.json");
rmSync(incremental, { force: true });
if (mode !== "full" && existsSync(seed)) {
  mkdirSync(dirname(incremental), { recursive: true });
  if (mode === "regressions") {
    const report = JSON.parse(readFileSync(seed, "utf8")) as Report;
    writeFileSync(incremental, JSON.stringify(maskSurvivors(report)));
  } else copyFileSync(seed, incremental);
}

const reports = join(directory, "reports", "mutation");
mkdirSync(reports, { recursive: true });
writeFileSync(join(reports, "files.json"), `${JSON.stringify(files)}\n`);
writeFileSync(
  join(reports, "stryker.shard.json"),
  `${JSON.stringify(
    {
      ...config,
      mutate: files,
      incremental: mode !== "full",
      // A shard may hold no file any test reaches, such as files of types only.
      allowEmpty: true,
      thresholds: { ...config.thresholds, break: null },
      reporters: ["clear-text", "progress", "json"],
      // The tests, thousands a package, and a score that counts masked survivors as killed
      // would bury the mutants the run found.
      clearTextReporter: { reportTests: false, reportScoreTable: false },
    },
    undefined,
    2,
  )}\n`,
);
