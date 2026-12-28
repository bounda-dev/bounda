import { createApp, systemClock } from "@bounda-dev/core";
import type { Config } from "@bounda-dev/core/config";
import { registry } from "../.bounda/registry.ts";
import { planHistory, type Step, streamOf } from "./dataset.ts";

export interface SeedArgs {
  readonly config: Config;
  readonly env: Readonly<Record<string, string>>;
  readonly events: number;
  // How many commands run at once: they are for different streams, and an engine with one writer
  // gains nothing from more than one.
  readonly concurrency: number;
}

export interface SeedFunction {
  (args: SeedArgs): Promise<void>;
}

const START = Date.UTC(2025, 0, 1);
const YEAR_MS = 365 * 24 * 60 * 60 * 1000;

// Written by the app itself, one command an event, so what is stored is what an app stores: sealed,
// indexed and with its metadata. The clock covers one year from the first event to the last.
export const seed: SeedFunction = async ({ config, env, events, concurrency }) => {
  let written = 0;
  const app = await createApp({
    registry,
    config,
    env,
    clock: {
      ...systemClock,
      now: () => new Date(START + Math.floor((written / events) * YEAR_MS)),
    },
  });
  const run = async (steps: readonly Step[]): Promise<void> => {
    await Promise.all(
      steps.map(({ command, payload }) => {
        const dispatch: (payload: never) => Promise<unknown> = app.commands[command];
        return dispatch(payload as never);
      }),
    );
    written += steps.length;
  };
  try {
    let together: Step[] = [];
    let streams = new Set<string>();
    for (const step of planHistory(events)) {
      if (together.length === concurrency || streams.has(streamOf(step))) {
        await run(together);
        together = [];
        streams = new Set();
      }
      together.push(step);
      streams.add(streamOf(step));
    }
    await run(together);
  } finally {
    await app.stop();
  }
};
