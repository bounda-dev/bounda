import type { StoredDeadLetter } from "../../adapter/storage/dead-letter-store.ts";
import type { EventStore } from "../../adapter/storage/event-store.ts";
import type { ScheduledCommand } from "../../adapter/storage/scheduler.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { isActivity } from "./activity.ts";

// Whose may be what names nobody yet, as stored before its type marked anything: of anyone it holds
// the id of, since what marks it later names its person by its stream or by a value it holds.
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
  // Lets go of what was read of the events, once a pass over the entries is done.
  release(): void;
}

export interface CreateYetNamedFunction {
  (): YetNamed;
}

// What was read of the events between two positions, so a pass over many entries reads them once.
interface Read {
  low: number;
  high: number;
  // The event at `high`: another there tells the database went back.
  lastId: string | null;
  // When the earliest was written.
  oldest: string | null;
  // When the last that may be of each id was.
  readonly latest: Map<string, string>;
}

const idsIn = function* (value: unknown): Generator<string> {
  if (typeof value === "string" || typeof value === "number") yield String(value);
  else if (typeof value === "object" && value !== null) {
    for (const held of Object.values(value)) yield* idsIn(held);
  }
};

const mayBeOf = (person: string, aggregateId: string, payload: unknown): boolean => {
  if (aggregateId === person) return true;
  for (const id of idsIn(payload)) if (id === person) return true;
  return false;
};

const note = (into: Read, event: StoredEvent): void => {
  const { timestamp } = event;
  if (into.oldest === null || timestamp < into.oldest) into.oldest = timestamp;
  const add = (id: string): void => {
    if (timestamp > (into.latest.get(id) ?? "")) into.latest.set(id, timestamp);
  };
  if (event.person !== null) {
    add(event.person);
    return;
  }
  add(event.aggregateId);
  for (const id of idsIn(event.payload)) add(id);
};

export const createYetNamed: CreateYetNamedFunction = () => {
  let read: Read | null = null;
  return {
    isWrittenSince: async (eventStore, person, asked, batchSize) => {
      const take = async (into: Read, after: number, through: number): Promise<void> => {
        for (let from = after; from < through; ) {
          const page = await eventStore.readAll({ afterPosition: from, limit: batchSize });
          for (const event of page) {
            if (event.position > through) return;
            if (event.position >= into.high) {
              into.high = event.position;
              into.lastId = event.id;
            }
            if (isActivity(event)) note(into, event);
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
      return (current.latest.get(person) ?? "") > asked;
    },
    scheduled: ({ command }, person) => mayBeOf(person, command.aggregateId, command.payload),
    letter: (letter, person) => mayBeOf(person, letter.aggregateId, letter.payload),
    release: () => {
      read = null;
    },
  };
};
