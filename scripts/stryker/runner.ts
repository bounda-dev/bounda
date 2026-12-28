// Stryker's Vitest runner with two waits, a search and the work of other shards taken out of it, for the packages that name it
// in their `plugins`. Two keep Stryker's own: `cloudflare`, whose tests run in workerd, where the
// heartbeat does not, and `cli`, some of whose tests time how the reader of modules grows, which
// tests beside them on every core would disturb.
// - The initial test run, which every shard makes before its first mutant, takes one worker for each
//   core: Stryker starts no other runner until it ends. A mutant's run keeps the one worker, beside
//   the runners of other mutants.
// - A mutant that blocks its worker's event loop is a timeout once it has blocked it for longer than
//   the test may take (stall.ts). Stryker's own limit grows with the tests that cover the mutant, to
//   about ten minutes for one the whole of `core` covers.
// - Given a `killersFile`, as a shard of the mutation workflow has one, a mutant an earlier run
//   killed meets first the test file that killed it. The others that cover it follow if it survives
//   that one, so its verdict rests on the same tests.
// - Given `parts`, as a shard that shares a file with others is, it tests only the mutants of the
//   file in its part, and answers for the rest at once: the workflow takes their verdict from the
//   shard that holds them.
//
// Stryker's limit allows for the time Vitest takes to load the test files by what the initial run
// took beyond its tests, which several workers leave at nothing. Each package's `timeoutMS` holds
// that time instead, well over it: a limit too short would count a survivor as detected, and a
// longer one costs little now that a blocked mutant does not wait for it.
import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join, relative } from "node:path";
import {
  strykerPlugins as vitestPlugins,
  strykerValidationSchema as vitestSchema,
} from "@stryker-mutator/vitest-runner";
import type { TestSequencer, TestSpecification, Vitest } from "vitest/node";
import type { Killers } from "../../.github/scripts/mutation/killers.ts";
import { inPart, type Parts } from "../../.github/scripts/mutation/part.ts";
import {
  type Location,
  type MutantResult,
  mutantKey,
  type Position,
} from "../../.github/scripts/mutation/report.ts";
import { BEAT_MS, type Beat, watchStall } from "./stall.ts";

export const strykerValidationSchema = {
  ...vitestSchema,
  properties: {
    ...vitestSchema.properties,
    killersFile: { type: "string" },
    parts: { type: "object" },
  },
};

// What this module touches of the types of `@stryker-mutator/api`, which only Stryker's own packages
// install.
interface MutantRunResult {
  readonly status: string;
  readonly reason?: string;
  readonly killedBy?: readonly string[];
  readonly failureMessage?: string;
  readonly nrOfTests?: number;
}

interface MutantRunOptions {
  readonly activeMutant: {
    readonly fileName: string;
    readonly mutatorName: string;
    readonly replacement: string;
    // Counted from 0, where a report counts from 1.
    readonly location: Location;
  };
}

interface Runner {
  init: () => Promise<void>;
  dryRun: (options: unknown) => Promise<unknown>;
  mutantRun: (options: MutantRunOptions) => Promise<MutantRunResult>;
  dispose: () => Promise<void>;
  // Private to the runner, which has no option for either change.
  readonly ctx?: Vitest;
}

interface Injector {
  readonly resolve: (token: "options") => {
    readonly killersFile?: string;
    readonly parts?: Parts;
  };
}

interface CreateRunnerFunction {
  (injector: Injector): Runner;
  inject: readonly string[];
}

interface Plugin {
  readonly kind: string;
  readonly name: string;
  readonly factory: CreateRunnerFunction;
}

const [vitestPlugin] = vitestPlugins as unknown as readonly Plugin[];
if (vitestPlugin === undefined) throw new Error("@stryker-mutator/vitest-runner has no plugin");

const TIMED_OUT: MutantRunResult = {
  status: "timeout",
  reason: "Blocked the event loop for longer than a test may take",
};

// Killed, so that Stryker does not list it among the survivors the shard found.
const OTHERS: MutantRunResult = {
  status: "killed",
  killedBy: [],
  failureMessage: "In the part of another shard",
  nrOfTests: 0,
};

const vitestOf = ({ ctx }: Runner): Vitest => {
  if (ctx === undefined) {
    throw new Error("@stryker-mutator/vitest-runner no longer keeps Vitest as `ctx`");
  }
  return ctx;
};

const setMaxWorkers = (vitest: Vitest, maxWorkers: number): void => {
  for (const { config } of [vitest, ...vitest.projects]) config.maxWorkers = maxWorkers;
};

// Vitest ends the workers of a run it is told twice to cancel, and only then one whose event loop
// is blocked.
const endRun = async (vitest: Vitest): Promise<void> => {
  const cancelled = vitest.cancelCurrentRun("keyboard-input");
  await Promise.all([cancelled, vitest.cancelCurrentRun("keyboard-input")]);
};

const slashed = (path: string): string => path.replaceAll("\\", "/");

const fromOne = ({ line, column }: Position): Position => ({ line: line + 1, column: column + 1 });

interface Reported {
  readonly path: string;
  readonly mutant: Pick<MutantResult, "mutatorName" | "replacement" | "location">;
}

// The mutant as a report names it.
const reportedOf = ({ activeMutant }: MutantRunOptions): Reported => {
  const { fileName, location, mutatorName, replacement } = activeMutant;
  return {
    path: slashed(relative(process.cwd(), fileName)),
    mutant: {
      mutatorName,
      replacement,
      location: { start: fromOne(location.start), end: fromOne(location.end) },
    },
  };
};

// Runs first, of the files a run takes, the one `first` names, and the others in the order they had.
const putFirst = (vitest: Vitest, first: () => string | undefined): void => {
  const { sequence } = vitest.config;
  const Sequencer = sequence.sequencer;
  sequence.sequencer = class implements TestSequencer {
    readonly #inner: TestSequencer;

    constructor(ctx: Vitest) {
      this.#inner = new Sequencer(ctx);
    }

    async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
      return this.#inner.shard(files);
    }

    async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
      const sorted = await this.#inner.sort(files);
      const path = first();
      if (path === undefined) return sorted;
      const id = slashed(join(process.cwd(), path));
      const isFirst = ({ moduleId }: TestSpecification): boolean => moduleId === id;
      return [...sorted.filter(isFirst), ...sorted.filter((file) => !isFirst(file))];
    }
  };
};

const createRunner: CreateRunnerFunction = (injector) => {
  const runner = vitestPlugin.factory(injector);
  const { killersFile, parts = {} } = injector.resolve("options");
  const killers =
    killersFile === undefined ? {} : (JSON.parse(readFileSync(killersFile, "utf8")) as Killers);
  let killer: string | undefined;
  const heartbeat = `stryker-heartbeat-${process.pid}`;
  const channel = new BroadcastChannel(heartbeat);
  let onBeat: ((beat: Beat) => void) | undefined;
  channel.onmessage = ({ data }) => onBeat?.(data as Beat);

  const init = runner.init.bind(runner);
  const dryRun = runner.dryRun.bind(runner);
  const mutantRun = runner.mutantRun.bind(runner);
  const dispose = runner.dispose.bind(runner);

  runner.init = async () => {
    await init();
    const vitest = vitestOf(runner);
    vitest.provide("heartbeat", heartbeat);
    putFirst(vitest, () => killer);
    for (const { config } of vitest.projects) {
      config.setupFiles = [join(import.meta.dirname, "heartbeat.ts"), ...config.setupFiles];
    }
  };

  runner.dryRun = async (options) => {
    const vitest = vitestOf(runner);
    setMaxWorkers(vitest, availableParallelism());
    try {
      return await dryRun(options);
    } finally {
      setMaxWorkers(vitest, 1);
    }
  };

  runner.mutantRun = async (options) => {
    const { path, mutant } = reportedOf(options);
    if (!inPart(parts[path], mutant)) return OTHERS;
    const vitest = vitestOf(runner);
    const timeoutMs = Math.max(
      ...vitest.projects.flatMap(({ config }) => [config.testTimeout, config.hookTimeout]),
    );
    killer = killers[path]?.[mutantKey(mutant)];
    const watch = watchStall({ now: performance.now(), timeoutMs });
    onBeat = (beat) => watch.beat(beat, performance.now());
    let ending: Promise<void> | undefined;
    const timer = setInterval(() => {
      if (ending === undefined && watch.stalled(performance.now())) ending = endRun(vitest);
    }, BEAT_MS);
    try {
      const result = await mutantRun(options);
      if (ending === undefined) return result;
      await ending;
      return TIMED_OUT;
    } finally {
      clearInterval(timer);
      onBeat = undefined;
      killer = undefined;
    }
  };

  runner.dispose = async () => {
    channel.close();
    await dispose();
  };
  return runner;
};
createRunner.inject = vitestPlugin.factory.inject;

export const strykerPlugins: readonly Plugin[] = [{ ...vitestPlugin, factory: createRunner }];
