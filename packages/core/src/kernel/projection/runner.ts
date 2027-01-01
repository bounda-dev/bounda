import type { ReadModelTransaction } from "../../adapter/adapter.ts";
import type { CheckpointStore } from "../../adapter/storage/checkpoint-store.ts";
import type { EventStore } from "../../adapter/storage/event-store.ts";
import type { KeyedPerson, SealedValue } from "../../adapter/storage/personal-key-store.ts";
import { unsourcedMark } from "../../adapter/unsourced-rows.ts";
import type { ErrorText } from "../../config/types.ts";
import type { Clock } from "../../contracts/clock.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import type { Logger } from "../../contracts/logger.ts";
import {
  BOUNDA_AGGREGATE,
  PERSONAL_DATA_FORGOTTEN_EVENT,
  PERSONAL_DATA_REDACTED_EVENT,
  type PersonalDataRedactedPayload,
} from "../../modules/bounda-events.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import { readOrThrow } from "../aggregate/unread.ts";
import {
  type CheckpointClaim,
  type CheckpointedSubscriber,
  createCheckpointedSubscriber,
  PartialBatchError,
} from "../dispatch/delivery.ts";
import type { BlindIndexer, DatabaseIndexer } from "../personal-data/blind-index.ts";
import { openedFieldsOf, openedUnder } from "../personal-data/event-store.ts";
import { noteReads } from "../personal-data/reads.ts";
import type { ProjectionRuntime, ReadModelRuntime } from "../read-model/build-read-models.ts";
import { createGiving, givenKnownMark, givenPrefix } from "../read-model/given-to-others.ts";
import { takeTable } from "../read-model/newer-table.ts";
import { projectsAny } from "../read-model/projected-events.ts";
import { type Seals, setSeals } from "../read-model/seal-marks.ts";
import { sealedClient } from "../read-model/sealed-client.ts";
import { applyForgetting, isForgetting } from "../read-model/sealed-forgetting.ts";
import { applyRedaction, isRedaction } from "../read-model/sealed-redaction.ts";
import type { PersonalWrite, SealedLayout, SealingContext } from "../read-model/sealed-rows.ts";
import { settleUnsettled } from "../read-model/sealed-settle.ts";
import { openAll, sealedTable } from "../read-model/sealed-table.ts";
import {
  createSealingKeyRing,
  KeysMissingError,
  type SealingKeySource,
  type SealingKeys,
} from "../read-model/sealing-keys.ts";
import { filledRows, noteBatch, setRows, unsettledColumns } from "../read-model/sourced-columns.ts";
import { withStoredMarks } from "../read-model/stored-marks.ts";
import { markedCompareAndSet } from "../read-model/stream-marks.ts";
import { tableIndexer } from "../read-model/table-indexer.ts";
import type { Handling, ReadValue } from "../read-model/written-key.ts";
import { qualifiedEventType } from "../shared/qualified-event.ts";
import { asError } from "../shared/retry.ts";
import { ATTRIBUTES, actorAttribute, type TracerFunction, traced } from "../telemetry.ts";

export interface ProjectionTarget {
  readonly name: string;
  readonly projectionsByEvent: Readonly<Record<string, readonly ProjectionRuntime[]>>;
}

/**
 * How a batch's writes are sealed: the read model's layout, the keys fetched for the batch, and
 * the database's blind indexes.
 */
export interface BatchSealing {
  readonly layout: SealedLayout;
  readonly keys: SealingKeys;
  readonly indexer: BlindIndexer | null;
  /**
   * The old values each redaction of the batch kept, by the id of its `PersonalDataRedacted`.
   */
  readonly redacted?: RedactedValues;
}

/**
 * The old values redactions kept, sealed under their persons' keys, by the id of each
 * `PersonalDataRedacted`.
 */
export type RedactedValues = ReadonlyMap<string, readonly SealedValue[]>;

export interface ProjectBatchArgs {
  readonly readModel: ProjectionTarget;
  readonly events: readonly StoredEvent[];
  /**
   * The read model's transaction, as its adapter gives it, on the stored fields.
   */
  readonly transaction: Pick<ReadModelTransaction, "table" | "client" | "unsettled">;
  readonly sealing: BatchSealing;
  readonly logger: Logger;
  readonly errorText: ErrorText;
  readonly tracer: TracerFunction;
  /**
   * Stop after `maxMs` on `clock`, once the event in hand is projected.
   */
  readonly budget: ProjectionBudget;
  /**
   * Where the stream stood when the rebuild whose shadow the batch goes into started. A redaction
   * committed before then reads as redacted to the whole rebuild, so it only writes over what
   * quotes an old value; one committed after may find what the shadow derived from an old value
   * it read before, so it hides the person's values there as in the live table.
   */
  readonly rebuilding?: { readonly startedAt: number };
  // The columns whose rows from before their mark wait in the clear for a rebuild, which would all
  // be sealed here with what was written around the runtime.
  readonly awaiting?: () => Promise<readonly string[]>;
  // Told of each personal value an event gives a row, `null` for one written through the driver.
  readonly onGiven?: (event: StoredEvent, write: PersonalWrite | null) => void;
}

export interface ProjectionBudget {
  readonly clock: Clock;
  readonly maxMs: number;
}

export interface ProjectBatchFunction {
  (args: ProjectBatchArgs): Promise<number>;
}

export interface ProjectsRedactedFunction {
  (readModel: ProjectionTarget, event: StoredEvent): boolean;
}

/**
 * Whether the read model projects an event type a redaction reached: what it holds of the person
 * may derive from an old value without quoting it, so it is rebuilt.
 */
export const projectsRedacted: ProjectsRedactedFunction = (readModel, event) =>
  (event.payload as PersonalDataRedactedPayload).events.some(
    ({ aggregateType, type }) =>
      (readModel.projectionsByEvent[qualifiedEventType(aggregateType, type)]?.length ?? 0) > 0,
  );

export interface BatchPersonsFunction {
  (events: readonly StoredEvent[]): readonly string[];
}

/**
 * The persons whose keys a batch is likely to seal or open with: those its events were opened for,
 * and those a forgetting in it names, whose kept keys say which category each of its fingerprints
 * is.
 */
export const batchPersons: BatchPersonsFunction = (events) => [
  ...new Set(
    events.flatMap((event) => [
      ...openedUnder(event).map(({ person }) => person),
      ...(isForgetting(event) || isRedaction(event)
        ? [(event.payload as { personId: string }).personId]
        : []),
    ]),
  ),
];

/**
 * Resolves to how many events it got through: fewer when the budget ran out, never none. A
 * projection that throws rejects the batch with a `PartialBatchError`, but a `KeysMissingError`,
 * which names every person of the batch, rejects it as it is. Values written through `client.raw`
 * into personal fields are sealed before it resolves.
 */
export const projectBatch: ProjectBatchFunction = async ({
  readModel,
  events,
  transaction,
  sealing,
  logger,
  errorText,
  tracer,
  budget: { clock, maxMs },
  rebuilding,
  awaiting = async () => [],
  onGiven,
}) => {
  const started = clock.now().getTime();
  let current: StoredEvent | null = null;
  // The projection at work on the event, and those that took `client.raw`, whose values are sealed
  // once the batch is through.
  let handling: (Handling & { readonly reads: ReadValue[] }) | null = null;
  const raw: Handling[] = [];
  let sealingRaw = false;
  // The values of the rows the event's projections read: an error they throw may quote any of
  // them, so it is sealed under those persons too.
  let opened: KeyedPerson[];
  const context: SealingContext = {
    ...sealing,
    event: () => current,
    handlings: () => {
      if (sealingRaw) return raw;
      return handling === null ? [] : [handling];
    },
    unsettled: () => raw,
    onRead: (read) => {
      handling?.reads.push(read);
    },
    onOpen: (read) => {
      opened.push(read);
    },
    onWrite: (write) => {
      if (current !== null) onGiven?.(current, write);
    },
  };
  const table = sealedTable({ context, table: transaction.table });
  const client = sealedClient({
    context,
    client: transaction.client,
    read: async (rows) =>
      openAll(
        context,
        await withStoredMarks({ layout: context.layout, table: transaction.table, rows }),
        true,
      ),
    onRaw: () => {
      if (handling !== null && !raw.includes(handling)) raw.push(handling);
      if (current !== null) onGiven?.(current, null);
    },
    // Under the key a value of the person in the category is written under now: one they no
    // longer hold reads as forgotten, as such a value would.
    rawRead: async (reads) => {
      for (const { person, categories } of reads) {
        for (const category of categories) {
          const key = await sealing.keys.forWrite(person, category, current);
          opened.push({
            person,
            fingerprint: key.fingerprint,
            ...(key.retained ? { retained: true as const } : {}),
          });
        }
      }
    },
  });
  const settleRaw = async (): Promise<void> => {
    if (raw.length === 0 || sealing.layout.personal.length === 0) return;
    const left = await awaiting();
    sealingRaw = true;
    await settleUnsettled({ context, transaction, awaiting: left });
    sealingRaw = false;
  };
  const settled = async (count: number): Promise<number> => {
    await settleRaw();
    return count;
  };
  let done = 0;
  for (const event of events) {
    if (done > 0 && clock.now().getTime() - started >= maxMs) return settled(done);
    current = event;
    handling = null;
    opened = [];
    const projections =
      readModel.projectionsByEvent[qualifiedEventType(event.aggregateType, event.type)] ?? [];
    try {
      // One nothing here takes passes by, whatever kept it from being read.
      if (projections.length > 0 || isForgetting(event) || isRedaction(event)) readOrThrow(event);
      if (isForgetting(event) && sealing.layout.personal.length > 0) {
        // It finds a copy by whom the row says it is of, which one written around the runtime
        // does not say until it is settled.
        await settleRaw();
        await applyForgetting({
          layout: sealing.layout,
          table: transaction.table,
          keys: sealing.keys,
          event,
        });
      }
      if (isRedaction(event)) {
        await applyRedaction({
          context,
          table: transaction.table,
          event,
          values: sealing.redacted?.get(event.id) ?? [],
          derives:
            (rebuilding === undefined || event.position > rebuilding.startedAt) &&
            projectsRedacted(readModel, event),
          onElsewhere: (error) =>
            logger.warn(
              "a sealed value does not open where it is stored; the redaction goes on without it",
              { readModel: readModel.name, eventId: event.id, error },
            ),
        });
      }
    } catch (error) {
      if (error instanceof KeysMissingError) {
        throw new KeysMissingError([...error.persons, ...batchPersons(events)]);
      }
      throw new PartialBatchError(done, error);
    }
    for (const projection of projections) {
      handling = { event, reads: [] };
      try {
        await traced({
          tracer,
          name: `bounda.projection ${readModel.name}.${projection.key}`,
          attributes: {
            [ATTRIBUTES.readModel]: readModel.name,
            [ATTRIBUTES.projection]: projection.key,
            [ATTRIBUTES.eventId]: event.id,
            [ATTRIBUTES.eventType]: event.type,
            [ATTRIBUTES.aggregateType]: event.aggregateType,
            [ATTRIBUTES.aggregateId]: event.aggregateId,
            [ATTRIBUTES.correlationId]: event.metadata.correlationId,
            ...actorAttribute(event.metadata.actor),
          },
          errorText,
          run: async () => {
            await projection.project({ event, table, client });
          },
        });
      } catch (error) {
        if (error instanceof KeysMissingError) {
          throw new KeysMissingError([...error.persons, ...batchPersons(events)]);
        }
        logger.error("projection failed", {
          readModel: readModel.name,
          projection: projection.key,
          eventId: event.id,
          eventType: event.type,
          error,
        });
        const cause = asError(error);
        noteReads(cause, opened);
        throw new PartialBatchError(done, cause);
      }
    }
    done += 1;
  }
  return settled(done);
};

interface ProjectionClaim extends CheckpointClaim {
  readonly transaction: Pick<
    ReadModelTransaction,
    "table" | "client" | "unsettled" | "checkpointStore"
  >;
  readonly keys: SealingKeys;
  readonly redacted: RedactedValues;
  // Under the database's keys as read before the transaction opened.
  readonly indexer: BlindIndexer | null;
}

/**
 * What sealing needs from the app: the persons' keys and the database's blind indexes.
 */
export interface SealingSource {
  readonly keys: SealingKeySource;
  readonly indexer: DatabaseIndexer | null;
  /**
   * Where the old values a redaction kept are read, by its event's id.
   */
  readonly redactions: (eventId: string) => Promise<readonly SealedValue[]>;
}

export interface WithKeysArgs<T> {
  readonly keys: SealingSource["keys"];
  readonly events: readonly StoredEvent[];
  readonly redactions: SealingSource["redactions"];
  readonly run: (keys: SealingKeys, redacted: RedactedValues) => Promise<T>;
}

// Whether a field of the event is marked in another category than the one it was opened under.
const holdsOnItsWay = (event: StoredEvent): boolean =>
  openedFieldsOf(event).some(
    ({ category, declared }) => declared !== null && declared !== category,
  );

export interface WithKeysFunction {
  <T>(args: WithKeysArgs<T>): Promise<T>;
}

/**
 * Runs `run`, which opens a read model's transaction, with the keys of the batch's persons fetched
 * first; when it needs others, it runs again once they are fetched, outside the transaction it
 * undid.
 */
export const withKeys: WithKeysFunction = async ({ keys, events, redactions, run }) => {
  const ring = createSealingKeyRing({ keys, fetching: false });
  await ring.fetch(batchPersons(events));
  if (events.some(holdsOnItsWay)) await ring.fetchKeeping();
  const redacted = new Map<string, readonly SealedValue[]>();
  for (const event of events.filter(isRedaction)) {
    redacted.set(event.id, await redactions(event.id));
  }
  for (;;) {
    try {
      return await run(ring, redacted);
    } catch (error) {
      if (!(error instanceof KeysMissingError)) throw error;
      await ring.fetch(error.persons);
    }
  }
};

export interface CreateProjectionSubscriberArgs {
  readonly readModel: ReadModelRuntime;
  readonly sealing: SealingSource;
  readonly logger: Logger;
  readonly errorText: ErrorText;
  readonly tracer: TracerFunction;
  readonly budget: ProjectionBudget;
  /**
   * For a read model in a database of its own, the storage's checkpoints: each checkpoint there is
   * marked as `markedCompareAndSet` marks it, so a restore of either database is told apart.
   */
  readonly reached: Pick<CheckpointStore, "get"> | null;
  readonly stream: Pick<EventStore, "lastPosition">;
  // As `streamSeals` reads them from the stream's checkpoints.
  readonly sealed: () => Promise<Seals>;
  readonly aggregates: Pick<AggregatesRuntime, "byName">;
}

export interface CreateProjectionSubscriberFunction {
  (args: CreateProjectionSubscriberArgs): CheckpointedSubscriber;
}

export interface ProjectionSubscriberNameFunction {
  (readModel: string): string;
}

export const projectionSubscriberName: ProjectionSubscriberNameFunction = (readModel) =>
  `projection:${readModel}`;

// Where the stream stood when the read model's table in place started to fill, from a fresh shadow
// or by the projection from the start: every redaction committed by then reads as redacted in it.
// A table without it counts as filled from the start of the stream.
export const redactedFromMark: ProjectionSubscriberNameFunction = (readModel) =>
  `read-model:redacted-from:${readModel}`;

// The rows under it hold the seals for good the stream's checkpoints held then: every value sealed
// by them reads as sealed in it. A table without one of a type counts as filled before any.
export const sealedFromPrefix: ProjectionSubscriberNameFunction = (readModel) =>
  `read-model:sealed-from:${readModel}:`;

// Drawn afresh each time a table takes the read model's place, a rebuild's or one emptied to be
// projected again, and kept by the projection that fills it: a read that started on another table
// may have read one gone since, as a copy from before a seal.
export const tableMark: ProjectionSubscriberNameFunction = (readModel) =>
  `read-model:table:${readModel}`;

// When a table started to fill.
export interface FilledFrom {
  // As `redactedFromMark` keeps it.
  readonly position: number;
  // As `sealedFromPrefix` keeps them.
  readonly sealed: Seals;
}

/**
 * The batch and the checkpoint past it commit in one transaction of the read model's database, so
 * every event is applied exactly once, provided the projection writes nowhere but its read model.
 * An event whose projection throws is never skipped: it is redelivered until it succeeds.
 */
export const createProjectionSubscriber: CreateProjectionSubscriberFunction = ({
  readModel,
  sealing,
  logger,
  errorText,
  tracer,
  budget,
  reached,
  stream,
  sealed,
  aggregates,
}) => {
  const name = projectionSubscriberName(readModel.name);
  const { storage, layout } = readModel;
  const forgets = layout.personal.length > 0;
  const reactsTo = (qualified: string): boolean =>
    (readModel.projectionsByEvent[qualified]?.length ?? 0) > 0 ||
    (forgets && (qualified === FORGOTTEN || qualified === REDACTED));
  // `startedAt`: when the batch was read, if it is read from the start.
  const delivering = (startedAt: () => FilledFrom | null): CheckpointedSubscriber =>
    createCheckpointedSubscriber<ProjectionClaim>({
      name,
      kind: "projection",
      position: () => storage.checkpointStore.get(name),
      claim: ({ wait, events, work }) =>
        withKeys({
          keys: sealing.keys,
          events,
          redactions: sealing.redactions,
          run: async (keys, redacted) => {
            // Before the transaction opens: nothing inside it waits for the store to be read.
            const indexer = layout.indexed ? ((await sealing.indexer?.held()) ?? null) : null;
            return storage.transact({
              subscriber: name,
              wait,
              work: (transaction) =>
                work({
                  get: () => transaction.checkpointStore.get(name),
                  compareAndSet: reached
                    ? markedCompareAndSet({
                        checkpoints: transaction.checkpointStore,
                        reached,
                        subscriber: name,
                        events,
                      })
                    : (expected, position) =>
                        transaction.checkpointStore.compareAndSet(name, expected, position),
                  transaction,
                  keys,
                  redacted,
                  indexer,
                }),
            });
          },
        }),
      process: async (events, { transaction, keys, redacted, indexer }) => {
        // The checkpoint stands at the start: the batch is the first the table holds.
        const filledFrom = startedAt();
        if (filledFrom !== null) {
          const { checkpointStore } = transaction;
          await takeTable({ readModel, transaction, position: 0 });
          await checkpointStore.remove(unsourcedMark(readModel.name));
          await checkpointStore.set(redactedFromMark(readModel.name), filledFrom.position);
          await setSeals(checkpointStore, sealedFromPrefix(readModel.name), filledFrom.sealed);
          const rows = await checkpointStore.list();
          await setRows({ checkpointStore, rows, wanted: filledRows({ rows, layout, early: 0 }) });
          await setSeals(checkpointStore, givenPrefix(readModel.name), new Map());
          if (forgets) await checkpointStore.set(givenKnownMark(readModel.name), 1);
        }
        const tableIndex = await tableIndexer({
          indexer,
          readModel: readModel.name,
          checkpoints: transaction.checkpointStore,
          table: transaction.table,
          writes: true,
        });
        await noteBatch({
          checkpointStore: transaction.checkpointStore,
          layout,
          indexer: tableIndex,
          events,
        });
        const giving = createGiving({ prefix: givenPrefix(readModel.name), aggregates });
        const projected = await projectBatch({
          readModel,
          events,
          transaction,
          sealing: {
            layout,
            keys,
            indexer: tableIndex,
            redacted,
          },
          logger,
          errorText,
          tracer,
          budget,
          awaiting: async () =>
            projectsAny(readModel)
              ? unsettledColumns(await transaction.checkpointStore.list(), layout)
              : [],
          onGiven: giving.onGiven,
        });
        await giving.note(transaction.checkpointStore);
        return projected;
      },
      handles: (event) => reactsTo(qualifiedEventType(event.aggregateType, event.type)),
      logger,
      errorText,
      tracer,
    });
  return {
    ...delivering(() => null),
    reactsTo,
    deliver: (args) => {
      let startedAt: FilledFrom | null = null;
      return delivering(() => startedAt).deliver({
        ...args,
        read: async (afterPosition) => {
          if (afterPosition === 0) {
            startedAt = { position: await stream.lastPosition(), sealed: await sealed() };
          }
          return args.read(afterPosition);
        },
      });
    },
  };
};

const FORGOTTEN = qualifiedEventType(BOUNDA_AGGREGATE, PERSONAL_DATA_FORGOTTEN_EVENT);
const REDACTED = qualifiedEventType(BOUNDA_AGGREGATE, PERSONAL_DATA_REDACTED_EVENT);
