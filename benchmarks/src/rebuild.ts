// How long rebuilding a read model from the first event takes: README.md says what it measures.
// `pnpm bench:rebuild [--adapter sqlite] [--events 100000] [--runs 5] [--read-model returns] [--out <file>]`
import { execFile, execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { availableParallelism, cpus, totalmem } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs, promisify } from "node:util";
import { answersOf, READ_MODELS, type ReadModelName } from "./answers.ts";
import { planHistory } from "./dataset.ts";
import { openHistory, POSTGRESQL_IMAGE } from "./history.ts";
import { measure } from "./measure.ts";
import type { Measurement } from "./measure-process.ts";
import { seed } from "./seed.ts";
import { type Summary, summaryOf } from "./summary.ts";
import { ADAPTERS, type AdapterName, configOf, createMasterKey, envOf } from "./target.ts";

const { values } = parseArgs({
  options: {
    adapter: { type: "string", multiple: true, default: ["sqlite", "postgresql"] },
    events: { type: "string", default: "100000" },
    runs: { type: "string", default: "5" },
    "read-model": { type: "string", multiple: true, default: [...READ_MODELS] },
    out: { type: "string" },
  },
});

const oneOf = <T extends string>(option: string, known: readonly T[], given: string): T => {
  const found = known.find((name) => name === given);
  if (found === undefined) throw new Error(`--${option} is one of ${known.join(", ")}`);
  return found;
};

const count = (option: string, given: string): number => {
  const parsed = Number(given);
  if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`--${option} is a whole number`);
  return parsed;
};

const adapters = values.adapter.map((name) => oneOf("adapter", ADAPTERS, name));
const readModels = values["read-model"].map((name) => oneOf("read-model", READ_MODELS, name));
const events = count("events", values.events);
const runs = count("runs", values.runs);
const log = (line: string): void => console.error(line);
const answers = answersOf(planHistory(events));

type Once = (readModel: ReadModelName) => Promise<number>;

// Runs `once` over a history on the adapter: in memory, in this process, which holds it; on a
// database, in a new process each time.
const withHistory = async (
  adapter: AdapterName,
  work: (once: Once) => Promise<void>,
): Promise<void> => {
  if (adapter === "memory") {
    const target = { adapter, dir: "", masterKey: createMasterKey() };
    const [config, env] = [configOf(target), envOf(target)];
    log(`Writing ${events} events in memory`);
    await seed({ config, env, events });
    await work((readModel) => measure({ config, env, readModel, events, answers }));
    return;
  }
  const { target, close } = await openHistory({ adapter, events, log });
  try {
    await work(async (readModel) => {
      const measurement: Measurement = { target, readModel, events, answers };
      const { stdout } = await promisify(execFile)(process.execPath, [
        join(import.meta.dirname, "measure-process.ts"),
        JSON.stringify(measurement),
      ]);
      return Number(stdout);
    });
  } finally {
    await close();
  }
};

interface Result extends Summary {
  readonly adapter: AdapterName;
  readonly readModel: ReadModelName;
  readonly seconds: readonly number[];
}

const results: Result[] = [];
for (const adapter of adapters) {
  const taken = new Map<ReadModelName, number[]>(readModels.map((name) => [name, []]));
  await withHistory(adapter, async (once) => {
    // Every read model once, then every one again, so what slows the machine for a while does not
    // fall on one of them.
    for (let run = 1; run <= runs; run += 1) {
      for (const [readModel, seconds] of taken) {
        const took = await once(readModel);
        seconds.push(took);
        log(`${adapter} ${readModel} ${run}/${runs}: ${took.toFixed(2)} s`);
      }
    }
  });
  for (const [readModel, seconds] of taken) {
    results.push({ adapter, readModel, ...summaryOf({ seconds, events }), seconds });
  }
}

const git = (...args: readonly string[]): string =>
  execFileSync("git", args, { cwd: import.meta.dirname, encoding: "utf8" }).trim();

const report = {
  events,
  commit: `${git("rev-parse", "HEAD")}${git("status", "--porcelain", "--untracked-files=no") === "" ? "" : " and changes"}`,
  machine: {
    cpu: cpus()[0]?.model ?? "unknown",
    cores: availableParallelism(),
    memoryGb: Math.round(totalmem() / 2 ** 30),
    platform: `${process.platform} ${process.arch}`,
  },
  node: process.version,
  ...(adapters.includes("postgresql") ? { postgresql: POSTGRESQL_IMAGE } : {}),
  results,
};

if (values.out !== undefined) {
  // Against where the command was typed: pnpm runs it from this package's directory.
  const file = resolve(process.env.INIT_CWD ?? process.cwd(), values.out);
  writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
}
console.table(
  results.map(({ adapter, readModel, median, min, max, eventsPerSecond }) => ({
    adapter,
    "read model": readModel,
    "median (s)": Number(median.toFixed(2)),
    "min (s)": Number(min.toFixed(2)),
    "max (s)": Number(max.toFixed(2)),
    "events/s": eventsPerSecond,
  })),
);
