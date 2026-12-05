import type { Storage } from "../adapter/adapter.ts";
import type { EventTypeMarks, ResealedEvent } from "../adapter/storage/event-store.ts";
import type { Clock } from "../contracts/clock.ts";
import { ConfigurationError } from "../contracts/errors.ts";
import type { StoredEvent } from "../contracts/event.ts";
import type { EventMetadata } from "../contracts/metadata.ts";
import type { AggregatesRuntime } from "../kernel/aggregate/runtime.ts";
import { isSealed, seal } from "../kernel/personal-data/crypto.ts";
import { fieldCategory, type PersonalMarks } from "../kernel/personal-data/marks.ts";
import { markSet } from "../kernel/personal-data/stored-marks.ts";
import type { PersonalKeys } from "../kernel/personal-data/wrapped-keys.ts";
import { marksOfSeed, personOfSeed, seedProblems, storedSeedsProblem } from "./seed-checks.ts";

/**
 * What the payload schema of the version that stored a seeded event marked as personal data.
 */
export interface SeededMarks {
  /**
   * The field marked `person()`, whose value names the person; `null`, the default, when the
   * stream's id does.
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
   * One the registry has.
   */
  readonly aggregateType: string;
  readonly aggregateId: string;
  /**
   * The event's type as stored, `OrderPaid`: one a module of the aggregate reads, or one it
   * retired.
   */
  readonly type: string;
  /**
   * The payload as it was stored, in the shape of `schemaVersion`.
   */
  readonly payload: unknown;
  /**
   * The schema version the payload is written in, a positive integer. Defaults to 1. A version
   * above what the code reads makes `createTestApp` refuse to boot, as it would for an event newer
   * code wrote.
   */
  readonly schemaVersion?: number;
  /**
   * When the event was stored. Defaults to the test clock's start.
   */
  readonly timestamp?: Date;
  /**
   * The rest of the event's metadata, `actor` among it; the ids default to the event's own and
   * the depth to 0.
   */
  readonly metadata?: Partial<Omit<EventMetadata, "schemaVersion">>;
  /**
   * What the version that stored the event marked in it. The fields given are stored sealed for
   * its person, and the start finds the marks recorded, as that version's start recorded them.
   * Defaults to `null`: nothing marked, as history stored before its schema marked any, whose
   * values stay in the clear until the backfill walk seals them under today's marks.
   */
  readonly marks?: SeededMarks | null;
  /**
   * The person the event names, as `marks` name them: the value of their `person` field, or the
   * stream's id. Given, it must be that one; without `marks`, the event names nobody.
   */
  readonly person?: string;
}

export interface SeedEventsArgs {
  readonly storage: Storage;
  readonly aggregates: AggregatesRuntime;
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

// The sets the versions that stored the seeds recorded, each once, in the order first met: a
// retired type's, which no start of this code records, and any other type's given marks.
const seededSets = (
  events: readonly SeededEvent[],
  aggregates: AggregatesRuntime,
  clock: Clock,
): readonly { readonly set: EventTypeMarks; readonly at: string }[] => {
  const sets = new Map<string, { readonly set: EventTypeMarks; readonly at: string }>();
  for (const seeded of events) {
    const { aggregateType, type } = seeded;
    const marks = marksOfSeed(seeded);
    if (marks === null && !aggregates.byName[aggregateType]?.retired.has(type)) continue;
    const set = markSet({ aggregateType, type, marks, begins: false });
    const key = JSON.stringify([aggregateType, type, set.fingerprint]);
    if (sets.has(key)) continue;
    sets.set(key, { set, at: (seeded.timestamp ?? clock.now()).toISOString() });
  }
  return [...sets.values()];
};

interface ToSeal {
  readonly event: StoredEvent;
  readonly marks: PersonalMarks;
  readonly person: string;
}

// The checks refused marks that name nobody.
const toSealOf = (event: StoredEvent, seeded: SeededEvent): readonly ToSeal[] => {
  const marks = marksOfSeed(seeded);
  return marks === null || marks.fields.length === 0
    ? []
    : [{ event, marks, person: personOfSeed(seeded) as string }];
};

// Only what is still in the clear: an earlier boot may have sealed some, a walk or a forget since.
const sealing = (storage: Storage, toSeal: readonly ToSeal[]): SeededHistory => ({
  seal: async (keys) => {
    const resealed: ResealedEvent[] = [];
    for (const { event, marks, person } of toSeal) {
      const payload: Record<string, unknown> = { ...(event.payload as Record<string, unknown>) };
      const clear = marks.fields.filter(
        (field) => payload[field] !== undefined && !isSealed(payload[field]),
      );
      for (const field of clear) {
        const category = fieldCategory(marks, field);
        const key = (await keys.held(person, category)) ?? (await keys.create(person, category));
        payload[field] = await seal({ key, person, category, value: payload[field] });
      }
      if (clear.length > 0) resealed.push({ position: event.position, payload, person });
    }
    if (resealed.length > 0) await storage.eventStore.reseal(resealed);
  },
});

// Ids run from `seed-1` in the order given, never meeting an app's `id-N`: they are what tells that
// an earlier boot seeded the store, so a later one appends none again.
export const seedEvents: SeedEventsFunction = async ({ storage, aggregates, events, clock }) => {
  if (events.length === 0) return NOTHING_TO_SEAL;
  const problems = seedProblems({ events, aggregates });
  if (problems.length > 0) {
    throw new ConfigurationError(
      `createTestApp cannot store these events:\n${problems.map((problem) => `- ${problem}`).join("\n")}`,
    );
  }
  const stored = await storedSeeds(storage);
  if (stored.length > 0) {
    const problem = storedSeedsProblem({ stored, events });
    if (problem !== null) throw new ConfigurationError(problem);
    // A boot refused after it appended them left them to this one to seal.
    return sealing(
      storage,
      events.flatMap((seeded, index) => toSealOf(stored[index] as StoredEvent, seeded)),
    );
  }
  for (const { set, at } of seededSets(events, aggregates, clock)) {
    await storage.eventStore.recordMarks({ marks: [set], at });
  }
  const toSeal: ToSeal[] = [];
  const versions = new Map<string, number>();
  for (const [index, seeded] of events.entries()) {
    const { aggregateType, aggregateId } = seeded;
    const stream = JSON.stringify([aggregateType, aggregateId]);
    const known =
      versions.get(stream) ??
      (await storage.eventStore.load({ aggregateType, aggregateId })).version;
    const id = `seed-${index + 1}`;
    const {
      version,
      events: [event],
    } = await storage.eventStore.append({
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
            system: seeded.metadata?.system ?? false,
            schemaVersion: seeded.schemaVersion ?? 1,
          },
          person: personOfSeed(seeded),
        },
      ],
    });
    versions.set(stream, version);
    if (event !== undefined) toSeal.push(...toSealOf(event, seeded));
  }
  return sealing(storage, toSeal);
};
