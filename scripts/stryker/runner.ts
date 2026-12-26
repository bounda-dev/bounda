// Stryker's Vitest runner with two waits taken out of it, for the packages that name it in their
// `plugins`. Two keep Stryker's own: `cloudflare`, whose tests run in workerd, where the heartbeat
// does not, and `cli`, some of whose tests time how the reader of modules grows, which tests beside
// them on every core would disturb.
// - The initial test run, which every shard makes before its first mutant, takes one worker for each
//   core: Stryker starts no other runner until it ends. A mutant's run keeps the one worker, beside
//   the runners of other mutants.
// - A mutant that blocks its worker's event loop is a timeout once it has blocked it for longer than
//   the test may take (stall.ts). Stryker's own limit grows with the tests that cover the mutant, to
//   about ten minutes for one the whole of `core` covers.
//
// Stryker's limit allows for the time Vitest takes to load the test files by what the initial run
// took beyond its tests, which several workers leave at nothing. Each package's `timeoutMS` holds
// that time instead, well over it: a limit too short would count a survivor as detected, and a
// longer one costs little now that a blocked mutant does not wait for it.
import { availableParallelism } from "node:os";
import { join } from "node:path";
import {
  strykerValidationSchema,
  strykerPlugins as vitestPlugins,
} from "@stryker-mutator/vitest-runner";
import type { Vitest } from "vitest/node";
import { BEAT_MS, type Beat, watchStall } from "./stall.ts";

export { strykerValidationSchema };

// What this module touches of the types of `@stryker-mutator/api`, which only Stryker's own packages
// install.
interface MutantRunResult {
  readonly status: string;
  readonly reason?: string;
}

interface Runner {
  init: () => Promise<void>;
  dryRun: (options: unknown) => Promise<unknown>;
  mutantRun: (options: unknown) => Promise<MutantRunResult>;
  dispose: () => Promise<void>;
  // Private to the runner, which has no option for either change.
  readonly ctx?: Vitest;
}

interface CreateRunnerFunction {
  (injector: unknown): Runner;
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

const createRunner: CreateRunnerFunction = (injector) => {
  const runner = vitestPlugin.factory(injector);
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
    const vitest = vitestOf(runner);
    const timeoutMs = Math.max(
      ...vitest.projects.flatMap(({ config }) => [config.testTimeout, config.hookTimeout]),
    );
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
