import type { StoredDeadLetter } from "../../adapter/storage/dead-letter-store.ts";
import type { ScheduledCommand } from "../../adapter/storage/scheduler.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import {
  letterCommandOf,
  type StoredCommand,
  scheduledCommandOf,
} from "../command/stored-commands.ts";
import { isRecord } from "../shared/merge-fields.ts";
import { olderCommandShapeOf } from "./command-shapes.ts";
import type { PlacedValuesArgs } from "./held-records.ts";
import { planEventReseal, planUpcastReseal } from "./resealing.ts";

// Whether what names nobody yet, as stored before its type marked anything, may be the person's once
// the walk seals it. What this code cannot read may be anybody's.
export interface YetNamed {
  event(event: StoredEvent, person: string): boolean;
  scheduled(entry: ScheduledCommand, person: string): boolean;
  letter(letter: StoredDeadLetter, person: string): boolean;
}

export interface CreateYetNamedFunction {
  (declared: Pick<PlacedValuesArgs, "aggregates" | "processes">): YetNamed;
}

export const createYetNamed: CreateYetNamedFunction = ({ aggregates, processes }) => {
  const command = (stored: StoredCommand, payload: unknown, person: string): boolean => {
    const of = aggregates.commandLineage.get(stored.type);
    if (of === undefined || stored.schemaVersion > of.command.schemaVersion) return true;
    const marks = of.command.personal;
    if (marks === null || !isRecord(payload)) return false;
    if (olderCommandShapeOf({ of, stored }) !== null) return true;
    return String(marks.person === null ? stored.aggregateId : payload[marks.person]) === person;
  };
  return {
    event: (event, person) => {
      try {
        const plan =
          planUpcastReseal({ event, aggregates }) ??
          planEventReseal({ event, aggregates, processes });
        return (
          plan !== null && plan !== "unsealable" && !("bare" in plan) && plan.person === person
        );
      } catch {
        return true;
      }
    },
    scheduled: (entry, person) => command(scheduledCommandOf(entry), entry.command.payload, person),
    letter: (letter, person) =>
      letter.kind !== "scheduled" || command(letterCommandOf(letter), letter.payload, person),
  };
};
