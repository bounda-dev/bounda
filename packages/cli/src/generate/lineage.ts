import { BOUNDA_EVENTS } from "@bounda-dev/core";
import type { AggregateModel } from "./model.ts";

// What a type an aggregate's events may be stored under, or a trigger may name, stands for now.
export interface LineageEntry {
  // The key of its current event, or of the retired event it became.
  readonly key: string;
  readonly typeName: string;
  readonly retired: boolean;
  // Whether the type is one its event's `merged` lists, as core's `EventLineage` says.
  readonly merged: boolean;
}

export type Lineage = ReadonlyMap<string, LineageEntry>;

export interface LineageOfFunction {
  (aggregate: Pick<AggregateModel, "events" | "retired">): Lineage;
}

// Every type name an aggregate's events answer to, current, retired, former and merged, as core's
// `lineageOf` reads the registry. A current or retired name wins over a former or merged one,
// which the rules of `formerly` and `merged` refuse anyway.
export const lineageOf: LineageOfFunction = ({ events, retired }) => {
  const lineage = new Map<string, LineageEntry>();
  const owners = [
    ...events.map((event) => ({ event, retired: false })),
    ...retired.map((event) => ({ event, retired: true })),
  ];
  for (const { event, retired } of owners) {
    const of = { key: event.key, typeName: event.typeName, retired };
    for (const name of event.upcasts?.formerly ?? []) lineage.set(name, { ...of, merged: false });
    for (const name of event.upcasts?.merged ?? []) lineage.set(name, { ...of, merged: true });
  }
  for (const { event, retired } of owners) {
    lineage.set(event.typeName, {
      key: event.key,
      typeName: event.typeName,
      retired,
      merged: false,
    });
  }
  return lineage;
};

// The runtime's own events, which it never renames, merges nor retires.
export const BOUNDA_LINEAGE: Lineage = new Map(
  Object.entries(BOUNDA_EVENTS).map(([key, typeName]) => [
    typeName,
    { key, typeName, retired: false, merged: false },
  ]),
);
