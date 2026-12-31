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
// seal it for. What this code cannot read may be anybody's, and what it marks nothing of may be of
// anyone it holds the id of: a later release may mark it, and find it before a forgetting applied
// again since.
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

// How many slots the ids that unmarked events hold are kept in, by their hash: as many however many
// events there are, and none of what they say. Two that share one read as both.
const SLOTS = 2 ** 18;

const slotOf = (id: string): number => {
  let hash = 0x811c9dc5;
  for (let at = 0; at < id.length; at += 1) {
    hash = Math.imul(hash ^ id.charCodeAt(at), 0x01000193);
  }
  return (hash >>> 0) % SLOTS;
};

const idsIn = function* (value: unknown): Generator<string> {
  if (typeof value === "string" || typeof value === "number") yield String(value);
  else if (typeof value === "object" && value !== null) {
    for (const [key, held] of Object.entries(value)) {
      if (!Array.isArray(value)) yield key;
      yield* idsIn(held);
    }
  }
};

const holdsId = (aggregateId: string, payload: unknown, person: string): boolean => {
  if (aggregateId === person) return true;
  for (const id of idsIn(payload)) if (id === person) return true;
  return false;
};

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
  // When the last that marks nothing and holds an id of each slot was, in milliseconds.
  readonly unmarked: Float64Array;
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

  const isOf = (stored: StoredCommand, payload: unknown, person: string): boolean => {
    const whose = ofCommand(stored, payload);
    if (whose !== null) return whose === ANYBODY || whose === person;
    return holdsId(stored.aggregateId, payload, person);
  };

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
            if (whose === null) {
              const time = Date.parse(timestamp);
              const note = (id: string): void => {
                const slot = slotOf(id);
                into.unmarked[slot] = Math.max(into.unmarked[slot] ?? 0, time);
              };
              note(event.aggregateId);
              for (const id of idsIn(event.payload)) note(id);
            } else if (timestamp > (into.latest.get(whose) ?? "")) {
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
          : {
              low: end,
              high: end,
              lastId: null,
              oldest: null,
              latest: new Map(),
              unmarked: new Float64Array(SLOTS),
            };
      if (current === known) await take(current, current.high, end);
      while (current.low > 0 && (current.oldest === null || current.oldest > asked)) {
        const after = Math.max(current.low - batchSize, 0);
        await take(current, after, current.low);
        current.low = after;
      }
      read = current;
      if ((current.unmarked[slotOf(person)] ?? 0) > Date.parse(asked)) return true;
      return [person, ANYBODY].some((whose) => (current.latest.get(whose as string) ?? "") > asked);
    },
    scheduled: (entry, person) => isOf(scheduledCommandOf(entry), entry.command.payload, person),
    letter: (letter, person) =>
      letter.kind !== "scheduled" || isOf(letterCommandOf(letter), letter.payload, person),
  };
};
