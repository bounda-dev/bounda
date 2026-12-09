import type { StoredRestriction } from "../../adapter/storage/person-store.ts";

export type RestrictionCell = Pick<StoredRestriction, "ground" | "category" | "since">;

export interface RestrictionCellsFunction {
  (rows: readonly RestrictionCell[]): readonly RestrictionCell[];
}

// A person's restrictions as they stand: one per ground and category, since the oldest of the rows
// the changes that restricted it made, and none for a category of a ground restricted as a whole,
// whose rows wait under it.
export const restrictionCells: RestrictionCellsFunction = (rows) => {
  const whole = new Set(rows.filter((row) => row.category === null).map((row) => row.ground));
  const cells = new Map<string, RestrictionCell>();
  for (const { ground, category, since } of rows) {
    if (category !== null && whole.has(ground)) continue;
    const key = JSON.stringify([ground, category]);
    const held = cells.get(key);
    if (held === undefined || since < held.since) cells.set(key, { ground, category, since });
  }
  return [...cells.values()];
};
