import type { StoredDeadLetter } from "../../adapter/storage/dead-letter-store.ts";
import type { EventStore } from "../../adapter/storage/event-store.ts";
import type { ScheduledCommand } from "../../adapter/storage/scheduler.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { unreadOf } from "../aggregate/unread.ts";
import {
  letterCommandOf,
  type StoredCommand,
  scheduledCommandOf,
  upcastCommand,
} from "../command/stored-commands.ts";
import { isRecord } from "../shared/merge-fields.ts";
import { isActivity } from "./activity.ts";
import type { PlacedValuesArgs } from "./held-records.ts";
import { planEventReseal, planUpcastReseal } from "./resealing.ts";

// Whose is what names nobody yet, as stored before its type marked anything, by what the walk would
// seal it for. What this code cannot read may be anybody's.
export interface YetNamed {
  // Whether the app wrote an event that is or may be the person's after `asked`.
  isWrittenSince(
    eventStore: Pick<EventStore, "readAll" | "lastPosition">,
    person: string,
    asked: string,
    batchSize: number,
  ): Promise<boolean>;
  scheduled(entry: ScheduledCommand, person: string): boolean;
  letter(letter: StoredDeadLetter, person: string): boolean;
}

export interface CreateYetNamedFunction {
  // Without what the code declares, all that names nobody may be anybody's.
  (declared: Pick<PlacedValuesArgs, "aggregates" | "processes"> | null): YetNamed;
}

const ANYBODY = Symbol("anybody");

type Whose = string | typeof ANYBODY | null;

// What was read of the events between two positions, so a pass over many entries reads them once.
interface Read {
  low: number;
  high: number;
  // The event at `high`: another there tells the database went back.
  lastId: string | null;
  // When the earliest was written.
  oldest: string | null;
  // When each person's last was.
  readonly latest: Map<Exclude<Whose, null>, string>;
}

export const createYetNamed: CreateYetNamedFunction = (declared) => {
  const ofEvent = (event: StoredEvent): Whose => {
    if (event.person !== null) return event.person;
    if (declared === null || unreadOf(event) !== undefined) return ANYBODY;
    const { aggregates, processes } = declared;
    try {
      const plan =
        planUpcastReseal({ event, aggregates }) ??
        planEventReseal({ event, aggregates, processes });
      return plan === null || plan === "unsealable" || "bare" in plan ? null : plan.person;
    } catch {
      return ANYBODY;
    }
  };

  const ofCommand = (stored: StoredCommand, payload: unknown): Whose => {
    const of = declared?.aggregates.commandLineage.get(stored.type);
    if (of === undefined || stored.schemaVersion > of.command.schemaVersion) return ANYBODY;
    const marks = of.command.personal;
    if (marks === null) return null;
    if (marks.person === null) return stored.aggregateId;
    try {
      const current = upcastCommand({ of, stored, payload });
      const named = isRecord(current) ? current[marks.person] : undefined;
      return typeof named === "string" || typeof named === "number" ? String(named) : null;
    } catch {
      return ANYBODY;
    }
  };

  let read: Read | null = null;

  const isTheirs = (whose: Whose, person: string): boolean => whose === ANYBODY || whose === person;

  return {
    isWrittenSince: async (eventStore, person, asked, batchSize) => {
      const take = async (into: Read, after: number, through: number): Promise<void> => {
        for (let from = after; from < through; ) {
          const page = await eventStore.readAll({ afterPosition: from, limit: batchSize });
          for (const event of page) {
            if (event.position > through) break;
            if (event.position >= into.high) {
              into.high = event.position;
              into.lastId = event.id;
            }
            if (!isActivity(event)) continue;
            const { timestamp } = event;
            if (into.oldest === null || timestamp < into.oldest) into.oldest = timestamp;
            const whose = ofEvent(event);
            if (whose !== null && timestamp > (into.latest.get(whose) ?? "")) {
              into.latest.set(whose, timestamp);
            }
          }
          const last = page.at(-1);
          if (last === undefined || page.length < batchSize) return;
          from = last.position;
        }
      };
      const known = read;
      const [last] =
        known === null || known.lastId === null
          ? []
          : await eventStore.readAll({ afterPosition: known.high - 1, limit: 1 });
      const end = await eventStore.lastPosition();
      const current: Read =
        known !== null && last?.id === known.lastId && last?.position === known.high
          ? known
          : { low: end, high: end, lastId: null, oldest: null, latest: new Map() };
      if (current === known) await take(current, current.high, end);
      while (current.low > 0 && (current.oldest === null || current.oldest > asked)) {
        const after = Math.max(current.low - batchSize, 0);
        await take(current, after, current.low);
        current.low = after;
      }
      read = current;
      return [person, ANYBODY].some((whose) => (current.latest.get(whose as string) ?? "") > asked);
    },
    scheduled: (entry, person) =>
      isTheirs(ofCommand(scheduledCommandOf(entry), entry.command.payload), person),
    letter: (letter, person) =>
      letter.kind !== "scheduled" ||
      isTheirs(ofCommand(letterCommandOf(letter), letter.payload), person),
  };
};
