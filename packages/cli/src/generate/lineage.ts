import { BOUNDA_EVENTS } from "@bounda-dev/core";
import type { AggregateModel } from "./model.ts";

// What a type an aggregate's events may be stored under, or a trigger may name, stands for now.
export interface LineageEntry {
  // The key of its current event, or of the retired event it became.
  readonly key: string;
  readonly typeName: string;
  readonly retired: boolean;
}

export type Lineage = ReadonlyMap<string, LineageEntry>;

export interface LineageOfFunction {
  (aggregate: Pick<AggregateModel, "events" | "retired">): Lineage;
}

/**
 * Every type name an aggregate's events answer to, current, retired and former, as core's
 * `lineageOf` reads the registry. A current or retired name wins over a former one, which the
 * rules of `formerly` refuse anyway.
 */
export const lineageOf: LineageOfFunction = ({ events, retired }) => {
  const lineage = new Map<string, LineageEntry>();
  const owners = [
    ...events.map((event) => ({ event, retired: false })),
    ...retired.map((event) => ({ event, retired: true })),
  ];
  for (const { event, retired } of owners) {
    for (const name of event.upcasts?.formerly ?? []) {
      lineage.set(name, { key: event.key, typeName: event.typeName, retired });
    }
  }
  for (const { event, retired } of owners) {
    lineage.set(event.typeName, { key: event.key, typeName: event.typeName, retired });
  }
  return lineage;
};

// The runtime's own events, which it never renames nor retires.
export const BOUNDA_LINEAGE: Lineage = new Map(
  Object.entries(BOUNDA_EVENTS).map(([key, typeName]) => [
    typeName,
    { key, typeName, retired: false },
  ]),
);
