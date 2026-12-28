// Prepares one shard of a package's mutation run from the plan under `plan/<package>/`:
// `node .github/scripts/mutation-shard.ts <package> <shard>`, the shard counted from 1. It
// writes, in the package, the incremental file Stryker starts from (the plan's seed under the
// mask of mutation/mask.ts; none under `full`), `reports/mutation/files.json`, the
// files the shard mutates and the part it takes of those it shares, `reports/mutation/killers.json`,
// the test file each of their mutants is to meet first (mutation/killers.ts), and
// `reports/mutation/stryker.shard.json`, the package's Stryker configuration narrowed to them:
// `stryker run reports/mutation/stryker.shard.json` runs it.
//
// The shard never fails on the score: its report holds masked mutants as killed, and only its
// own files are its to tell, so the break threshold is held to the merged report by
// mutation-report.ts.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { killersOf } from "./mutation/killers.ts";
import { maskVerdicts } from "./mutation/mask.ts";
import { type Held, planDirectory, readPlanned } from "./mutation/planned.ts";
import type { Report } from "./mutation/report.ts";

const [name = "", shardText = ""] = process.argv.slice(2);
const shard = Number(shardText);
if (name === "" || !Number.isInteger(shard) || shard < 1) {
  throw new Error("usage: mutation-shard.ts <package> <shard>");
}
const directory = join("packages", name);
const { mode, shards, parts } = readPlanned(name);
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
const report = existsSync(seed) ? (JSON.parse(readFileSync(seed, "utf8")) as Report) : undefined;
const sourceOf = (path: string): string | undefined =>
  existsSync(join(directory, path)) ? readFileSync(join(directory, path), "utf8") : undefined;
rmSync(incremental, { force: true });
if (mode !== "full" && report !== undefined) {
  mkdirSync(dirname(incremental), { recursive: true });
  writeFileSync(incremental, JSON.stringify(maskVerdicts({ report, testSource: sourceOf, mode })));
}

const reports = join(directory, "reports", "mutation");
const killers = join(reports, "killers.json");
mkdirSync(reports, { recursive: true });
writeFileSync(killers, JSON.stringify(killersOf({ report, files, sourceOf })));
const held: Held = { files, parts: parts[shard - 1] ?? {} };
writeFileSync(join(reports, "files.json"), `${JSON.stringify(held)}\n`);
writeFileSync(
  join(reports, "stryker.shard.json"),
  `${JSON.stringify(
    {
      ...config,
      mutate: files,
      killersFile: resolve(killers),
      parts: held.parts,
      incremental: mode !== "full",
      // A shard may hold no file any test reaches, such as files of types only.
      allowEmpty: true,
      thresholds: { ...config.thresholds, break: null },
      reporters: ["clear-text", "progress", "json"],
      // The tests, thousands a package, and a score that counts masked mutants as killed
      // would bury the mutants the run found.
      clearTextReporter: { reportTests: false, reportScoreTable: false },
    },
    undefined,
    2,
  )}\n`,
);
