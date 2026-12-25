import type { Storage } from "../adapter/adapter.ts";
import type { EventTypeMarks, ResealedEvent } from "../adapter/storage/event-store.ts";
import type { Clock } from "../contracts/clock.ts";
import { ConfigurationError } from "../contracts/errors.ts";
import type { StoredEvent } from "../contracts/event.ts";
import type { EventMetadata } from "../contracts/metadata.ts";
import { isRetiredType } from "../kernel/aggregate/build-aggregates.ts";
import type { AggregatesRuntime } from "../kernel/aggregate/runtime.ts";
import type { StreamNames } from "../kernel/events/stream-lineage.ts";
import { isSealed, seal } from "../kernel/personal-data/crypto.ts";
import { fieldCategory, type PersonalMarks } from "../kernel/personal-data/marks.ts";
import { eventPlaces } from "../kernel/personal-data/places.ts";
import { lifecycleStateOf, sealState } from "../kernel/personal-data/process-state.ts";
import { markSet } from "../kernel/personal-data/stored-marks.ts";
import type { PersonalKeys } from "../kernel/personal-data/wrapped-keys.ts";
import { PROCESS_STATE_TYPES, processOfStream } from "../kernel/process/lifecycle.ts";
import { marksOfSeed, personOfSeed, seedProblems, storedSeedsProblem } from "./seed-checks.ts";

/**
 * What the payload schema of the version that stored a seeded event marked as personal data, or,
 * for a process's lifecycle event, its state schema.
 */
export interface SeededMarks {
  /**
   * The field marked `person()`, whose value names the person; `null`, the default, when the
   * stream's id does, which for a process's state is the instance's id while a field marked
   * `personal()` holds a value.
   */
  readonly person?: string | null;
  /**
   * The fields marked `personal()`.
   */
  readonly fields: readonly string[];
  /**
   * The category of each field marked in one other than the default.
   */
  readonly categories?: Readonly<Record<string, string>>;
}

/**
 * One event of history `createTestApp` writes before the app boots, as an older version of the
 * code stored it.
 */
export interface SeededEvent {
  /**
   * An aggregate the registry has, or the stream of one of its processes,
   * `process:<aggregate>.<process>`, `process:order.orderPayment`, whose instance `aggregateId`
   * is; each by any name it had, a retired one's too. It is stored under the first name of its
   * lineage, as the app stores it.
   */
  readonly aggregateType: string;
  readonly aggregateId: string;
  /**
   * The event's type as stored, `OrderPaid`: one a module of the aggregate reads, one it retired,
   * or a former name of either; on a process's stream, one of its lifecycle events,
   * `ProcessStarted` or `ProcessHandled` among them.
   */
  readonly type: string;
  /**
   * The payload as it was stored, in the shape of `schemaVersion`. A lifecycle event that carries
   * the process's state, `ProcessStarted`, `ProcessHandled`, `ProcessDeadlineReached` and
   * `ProcessTimedOut`, holds it as `state`.
   */
  readonly payload: unknown;
  /**
   * The schema version the payload is written in, a positive integer. Defaults to 1. A version
   * above what the code reads makes `createTestApp` refuse to boot, as it would for an event newer
   * code wrote. A process's lifecycle event that carries its state is written in the state's
   * version, as its `state.upcast.ts` counts it; any other only in 1.
   */
  readonly schemaVersion?: number;
  /**
   * When the event was stored. Defaults to the test clock's start.
   */
  readonly timestamp?: Date;
  /**
   * The rest of the event's metadata, `actor` among it; the ids default to the event's own, the
   * depth to 0, and `system` to whether the stream is a process's, whose events the runtime writes.
   */
  readonly metadata?: Partial<Omit<EventMetadata, "schemaVersion">>;
  /**
   * What the version that stored the event marked in it: in its payload, or in the state a
   * process's lifecycle event carries. The fields given are stored sealed for its person, and the
   * start finds them recorded, as that version's start recorded them. Defaults to `null`: nothing
   * marked, as history stored before its schema marked any, whose values stay in the clear until
   * the backfill walk seals them under today's marks.
   */
  readonly marks?: SeededMarks | null;
  /**
   * The person the event names, as `marks` name them: the value of their `person` field, or the
   * stream's id. Given, it must be that one; without `marks`, the event names nobody.
   */
  readonly person?: string;
  /**
   * Whether the event's module exported `begin` in the version that stored it, as that version's
   * start recorded. Defaults to `false`, the only value a process's lifecycle event takes. A seed
   * of a retired type that began its stream refuses the boot, as the start of code that retired
   * it would.
   */
  readonly begins?: boolean;
}

export interface SeedEventsArgs {
  readonly storage: Storage;
  readonly aggregates: AggregatesRuntime;
  readonly streams: StreamNames;
  readonly events: readonly SeededEvent[];
  readonly clock: Clock;
}

// What is left once the app's keys open: sealing the fields the seeds' marks name.
export interface SeededHistory {
  seal(keys: Pick<PersonalKeys, "held" | "create">): Promise<void>;
}

export interface SeedEventsFunction {
  (args: SeedEventsArgs): Promise<SeededHistory>;
}

const NOTHING_TO_SEAL: SeededHistory = { seal: async () => {} };

const storedSeeds = async (storage: Storage): Promise<readonly StoredEvent[]> => {
  const seeds: StoredEvent[] = [];
  for (let after = 0; ; ) {
    const page = await storage.eventStore.readAll({ afterPosition: after, limit: 500 });
    seeds.push(...page.filter(({ id }) => /^seed-[1-9]\d*$/.test(id)));
    const last = page.at(-1);
    if (last === undefined) return seeds;
    after = last.position;
  }
};

// The set the version that stored a seed recorded: a retired type's, or one a retired type was
// formerly or merged in, which no start of this code records, and any other type's given marks or
// `begins`; for a process's lifecycle event that carries its state, a retired process's, and the
// state's given marks of any other, as a start records them for every type that carries it.
// The checks refused an aggregate the registry lacks.
const seededSet = (seeded: SeededEvent, aggregates: AggregatesRuntime): EventTypeMarks | null => {
  const { aggregateType, type } = seeded;
  if (processOfStream(aggregateType) !== null) {
    if (!PROCESS_STATE_TYPES.has(type)) return null;
    const marks = marksOfSeed(seeded);
    return marks === null && !isRetiredType(aggregates, aggregateType, type)
      ? null
      : markSet({ aggregateType, type, marks, begins: false });
  }
  const marks = marksOfSeed(seeded);
  // Every type of a retired aggregate is retired with it.
  const retired = aggregates.byName[aggregateType]?.lineage.get(type)?.retired ?? true;
  const begins = seeded.begins ?? false;
  return marks === null && !begins && !retired
    ? null
    : markSet({ aggregateType, type, marks, begins });
};

interface ToSeal {
  readonly event: StoredEvent;
  readonly marks: PersonalMarks;
  readonly person: string;
}

// The checks refused marks that name nobody, but in a process's state that holds nothing of anyone.
const toSealOf = (event: StoredEvent, seeded: SeededEvent): readonly ToSeal[] => {
  const marks = marksOfSeed(seeded);
  const person = personOfSeed(seeded);
  return marks === null || person === null ? [] : [{ event, marks, person }];
};

// The payload with each marked field it holds in the clear sealed, as the runtime seals it: of a
// process's lifecycle event, those of its state that hold a value; `null` when none is.
const sealedPayload = async (
  { event, marks, person }: ToSeal,
  aggregates: AggregatesRuntime,
  keys: Pick<PersonalKeys, "held" | "create">,
): Promise<object | null> => {
  const places = eventPlaces(aggregates, event);
  const key = async (person: string, category: string) =>
    (await keys.held(person, category)) ?? (await keys.create(person, category));
  if (processOfStream(event.aggregateType) !== null) {
    const state = lifecycleStateOf(event.payload) as Readonly<Record<string, unknown>>;
    const sealed = await sealState({
      marks,
      state,
      places,
      person,
      key: async (named, category) => ({ key: await key(named, category), category }),
    });
    return marks.fields.every((field) => sealed[field] === state[field])
      ? null
      : { ...(event.payload as object), state: sealed };
  }
  const payload: Record<string, unknown> = { ...(event.payload as Record<string, unknown>) };
  const clear = marks.fields.filter(
    (field) => payload[field] !== undefined && !isSealed(payload[field]),
  );
  for (const field of clear) {
    const category = fieldCategory(marks, field);
    payload[field] = await seal({
      key: await key(person, category),
      place: places(field).place,
      person,
      category,
      value: payload[field],
    });
  }
  return clear.length === 0 ? null : payload;
};

// Only what is still in the clear: an earlier boot may have sealed some, a walk or a forget since.
const sealing = (
  { storage, aggregates }: Pick<SeedEventsArgs, "storage" | "aggregates">,
  toSeal: readonly ToSeal[],
): SeededHistory => ({
  seal: async (keys) => {
    const resealed: ResealedEvent[] = [];
    for (const each of toSeal) {
      const payload = await sealedPayload(each, aggregates, keys);
      if (payload !== null) {
        resealed.push({ position: each.event.position, payload, person: each.person });
      }
    }
    if (resealed.length > 0) await storage.eventStore.reseal(resealed);
  },
});

// Ids run from `seed-1` in the order given, never meeting an app's `id-N`: they are what tells that
// an earlier boot seeded the store, so a later one appends none again.
export const seedEvents: SeedEventsFunction = async ({
  storage,
  aggregates,
  streams,
  events,
  clock,
}) => {
  if (events.length === 0) return NOTHING_TO_SEAL;
  const problems = seedProblems({ events, aggregates, streams });
  if (problems.length > 0) {
    throw new ConfigurationError(
      `createTestApp cannot store these events:\n${problems.map((problem) => `- ${problem}`).join("\n")}`,
    );
  }
  const stored = await storedSeeds(storage);
  if (stored.length > 0) {
    const problem = storedSeedsProblem({ stored, events, streams });
    if (problem !== null) throw new ConfigurationError(problem);
    // A boot refused after it appended them left them to this one to seal.
    return sealing(
      { storage, aggregates },
      events.flatMap((seeded, index) => toSealOf(stored[index] as StoredEvent, seeded)),
    );
  }
  // Recording a set again keeps when it was first seen.
  for (const seeded of events) {
    const set = seededSet(seeded, aggregates);
    const at = (seeded.timestamp ?? clock.now()).toISOString();
    if (set !== null) await storage.eventStore.recordMarks({ marks: [set], at });
  }
  const toSeal: ToSeal[] = [];
  for (const [index, seeded] of events.entries()) {
    const { aggregateType, aggregateId } = seeded;
    const known = (await storage.eventStore.load({ aggregateType, aggregateId })).version;
    const id = `seed-${index + 1}`;
    const appended = await storage.eventStore.append({
      aggregateType,
      aggregateId,
      expectedVersion: known,
      events: [
        {
          id,
          aggregateType,
          aggregateId,
          version: known + 1,
          type: seeded.type,
          payload: seeded.payload,
          timestamp: (seeded.timestamp ?? clock.now()).toISOString(),
          metadata: {
            ...seeded.metadata,
            correlationId: seeded.metadata?.correlationId ?? id,
            causationId: seeded.metadata?.causationId ?? id,
            depth: seeded.metadata?.depth ?? 0,
            system: seeded.metadata?.system ?? processOfStream(aggregateType) !== null,
            schemaVersion: seeded.schemaVersion ?? 1,
          },
          person: personOfSeed(seeded),
        },
      ],
    });
    toSeal.push(...toSealOf(appended.events[0] as StoredEvent, seeded));
  }
  return sealing({ storage, aggregates }, toSeal);
};
