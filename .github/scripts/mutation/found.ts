import type { ShardReport } from "./merge.ts";
import { type MutantResult, mutantKey, type Report } from "./report.ts";

export interface Undetected {
  readonly path: string;
  readonly mutant: MutantResult;
}

export interface UndetectedByArgs {
  readonly shards: readonly ShardReport[];
  // The report the run started from.
  readonly seed: Report | undefined;
}

export interface UndetectedByFunction {
  (args: UndetectedByArgs): readonly Undetected[];
}

// What this run found undetected, apart from what the report it started from already said: the
// mutants it tested and that survived, which carry the duration Stryker writes on a mutant it
// tests, and those no test covers that the seed did not already hold so. In a file whose source
// changed a mutant cannot be told from the seed's, so every uncovered one counts.
export const undetectedBy: UndetectedByFunction = ({ shards, seed }) =>
  shards.flatMap(({ report, files }) =>
    Object.entries(report.files)
      .filter(([path]) => files.has(path))
      .flatMap(([path, { source, mutants }]) => {
        const before = seed?.files[path];
        const uncovered = new Set(
          before?.source === source
            ? before.mutants.filter(({ status }) => status === "NoCoverage").map(mutantKey)
            : [],
        );
        return mutants
          .filter((mutant) =>
            mutant.status === "Survived"
              ? mutant.duration !== undefined
              : mutant.status === "NoCoverage" && !uncovered.has(mutantKey(mutant)),
          )
          .map((mutant): Undetected => ({ path, mutant }));
      }),
  );
