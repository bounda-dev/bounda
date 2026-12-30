import { appendFileSync } from "node:fs";

// What the two searches of random histories share: how a run is told what to search, and how it
// says what it found.

const ENV = "BOUNDA_GUARANTEES_";

export const env = (name: string): string | undefined => process.env[`${ENV}${name}`];

// A run draws the same histories unless told otherwise, so a pull request fails for what it changes;
// `.github/workflows/guarantees.yml` searches new ones every night. `BOUNDA_GUARANTEES_SEED`,
// `_RUNS`, `_LENGTH` and `_SECONDS`, of each search, look elsewhere, and `_REPORT` names a file the
// result is written to as Markdown.
export const SEED = Number(env("SEED") ?? 20_261_219);

export const TIMEOUT_MS = 600_000;

// Whether this run draws the histories every pull request does.
export const DEFAULT = ["SEED", "RUNS", "LENGTH", "SECONDS"].every(
  (name) => env(name) === undefined,
);

// Stryker runs what is pinned alone: a random search for every mutant costs more than the mutants
// it would add.
export const SEARCHES =
  env("REPLAY") === undefined && process.env.STRYKER_MUTATOR_WORKER === undefined;

export const report = (markdown: string): void => {
  const file = env("REPORT");
  if (file !== undefined) appendFileSync(file, `${markdown}\n\n`);
};

export const limitsOf = (runs: number) => {
  const seconds = env("SECONDS");
  return {
    seed: SEED,
    endOnFailure: true,
    numRuns: Number(env("RUNS") ?? runs),
    ...(seconds === undefined ? {} : { interruptAfterTimeLimit: Number(seconds) * 1_000 }),
  };
};

interface Found {
  readonly title: string;
  readonly steps: readonly unknown[];
  readonly why: string;
  // What the test named replays.
  readonly replay: unknown;
  readonly test: string;
}

export const foundBy = ({ title, steps, why, replay, test }: Found): string =>
  [
    `### ${title}`,
    `Seed \`${SEED}\`, shrunk to ${steps.length} steps:`,
    ["```json", ...steps.map((step) => JSON.stringify(step)), "```"].join("\n"),
    ["```text", why, "```"].join("\n"),
    "Replay it, from the repository's root:",
    [
      "```sh",
      `${ENV}REPLAY='${JSON.stringify(replay)}' pnpm --filter @bounda-dev/core exec vitest run src/kernel/personal-data/guarantees-model -t '${test}'`,
      "```",
    ].join("\n"),
  ].join("\n\n");

/**
 * Leaves out every step the history still breaks a promise without, halves first. fast-check would
 * shrink it within the time of the search, and stop midway.
 */
export const shortest = async <Step>(
  steps: readonly Step[],
  breaks: (steps: readonly Step[]) => Promise<boolean>,
): Promise<readonly Step[]> => {
  let left = steps;
  let size = Math.ceil(left.length / 2);
  while (size > 0) {
    const before = left.length;
    for (let end = left.length; end > 0; end -= size) {
      const without = [...left.slice(0, Math.max(end - size, 0)), ...left.slice(end)];
      if (await breaks(without)) left = without;
    }
    if (size > 1) size = Math.ceil(size / 2);
    else if (left.length === before) size = 0;
  }
  return left;
};
