import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Mode, parseMode } from "./mode.ts";

// A package's plan as `plan/<package>/plan.json` holds it. mutation-plan.ts writes it once, and
// every shard and the report read it, so none takes the mode or the tree from anywhere else.
export interface Planned {
  readonly mode: Mode;
  // Names all the package's results depend on, as the workflow fingerprints it: a report of the
  // same tree holds this run's results.
  readonly tree: string;
  // The files each shard mutates; none when an earlier report already holds the tree.
  readonly shards: readonly (readonly string[])[];
}

export interface PlanDirectoryFunction {
  (name: string): string;
}

export const planDirectory: PlanDirectoryFunction = (name) => join("plan", name);

export interface ReadPlannedFunction {
  (name: string): Planned;
}

export const readPlanned: ReadPlannedFunction = (name) => {
  const { mode, tree, shards } = JSON.parse(
    readFileSync(join(planDirectory(name), "plan.json"), "utf8"),
  ) as { readonly mode: string; readonly tree: string; readonly shards: Planned["shards"] };
  return { mode: parseMode(mode), tree, shards };
};
