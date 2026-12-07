// What a mutation run tests again of what an earlier report already holds.
// - regressions: only what a change can have made worse, which is every mutant of new or changed
//   code and every detected mutant whose detecting tests changed. A mutant that survived is not
//   tested against the tests changed since: undetected is the worst it can be, so its result is a
//   floor for the score. What every pull request and every push to main runs.
// - incremental: all that Stryker's incremental mode would, which adds the survivors a changed
//   test may now kill. What gives the score back its exact value, off the path of a merge.
// - full: every mutant, nothing reused. What finds a result gone stale for a reason an
//   incremental run cannot see, such as a test helper or a dependency.
export const MODES = ["regressions", "incremental", "full"] as const;

export type Mode = (typeof MODES)[number];

export interface ParseModeFunction {
  (text: string | undefined): Mode;
}

export const parseMode: ParseModeFunction = (text) => {
  const mode = MODES.find((known) => known === text);
  if (mode === undefined) throw new Error(`Unknown mode "${text}": one of ${MODES.join(", ")}`);
  return mode;
};
