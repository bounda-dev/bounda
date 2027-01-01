import type { Adapter, ReadModelTransaction } from "../../adapter/adapter.ts";
import { rebuildFencing } from "../../adapter/rebuild-fencing.ts";
import type { AcceptedDeclarationStore } from "../../adapter/storage/accepted-declaration-store.ts";
import type { EventStore } from "../../adapter/storage/event-store.ts";
import type { Scheduler } from "../../adapter/storage/scheduler.ts";
import type { SealedElsewhereError } from "../../contracts/errors.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import type { Logger } from "../../contracts/logger.ts";
import { BOUNDA_AGGREGATE } from "../../modules/bounda-events.ts";
import { keepsAsMuch } from "../personal-data/accepted-declaration.ts";
import type { DatabaseKey } from "../personal-data/blind-index.ts";
import type { PersonalCategories } from "../personal-data/categories.ts";
import { forgettingsAmong } from "../personal-data/forgettings.ts";
import { type RedactionScrubPayload, redactionScrubKey } from "../personal-data/redaction.ts";
import type { PersonalKeys } from "../personal-data/wrapped-keys.ts";
import { projectionSubscriberName, type SealingSource, withKeys } from "../projection/runner.ts";
import type { ReadModelRuntime } from "./build-read-models.ts";
import { projectsAny } from "./projected-events.ts";
import type { SealedLayout } from "./sealed-rows.ts";
import { layoutDigest, settledMark, settlePage, settlingFor } from "./sealed-settle.ts";
import type { SealingKeySource } from "./sealing-keys.ts";
import {
  otherColumns,
  SOURCED,
  setRows,
  sourcedMark,
  supersedeRebuilds,
  unsourcedSince,
} from "./sourced-columns.ts";
import { tableIndexer } from "./table-indexer.ts";

export interface OpenReadModelSealingArgs extends SealingKeySourceArgs {
  // What the database accepted each category to keep, and what the code declares.
  readonly acceptedDeclaration: Pick<AcceptedDeclarationStore, "get">;
  readonly categories: PersonalCategories;
  readonly layouts: readonly SealedLayout[];
  /**
   * `null` in an app without keys.
   */
  readonly databaseKey: Pick<DatabaseKey, "indexer"> | null;
  /**
   * Where a redaction's scrub entry is read: the read models write `null` over the old values it
   * kept.
   */
  readonly scheduler: Pick<Scheduler, "get">;
}

export interface SealingKeySourceArgs {
  readonly keys: Pick<PersonalKeys, "heldAllOf" | "discarded" | "predecessors">;
  // Where each person's forgettings are read, from their own stream.
  readonly eventStore: Pick<EventStore, "loadMany">;
}

export interface SealingKeySourceFunction {
  (args: SealingKeySourceArgs): Omit<SealingKeySource, "keptAsMuch">;
}

export const sealingKeySource: SealingKeySourceFunction = ({ keys, eventStore }) => ({
  heldAllOf: (persons) => keys.heldAllOf(persons),
  discarded: (person) => keys.discarded(person),
  predecessors: (person, fingerprints) => keys.predecessors(person, fingerprints),
  forgettingsOf: async (persons) => {
    const streams = await eventStore.loadMany({
      aggregateType: BOUNDA_AGGREGATE,
      aggregateIds: persons,
    });
    return new Map([...streams].map(([person, events]) => [person, forgettingsAmong(events)]));
  },
});

export interface RememberingReplacedFunction {
  (source: SealingKeySource): SealingKeySource;
}

// Asks once what each key replaced, which never changes while a person holds it: for work of many
// batches that ends, as a rebuild, which meets a person again in each.
export const rememberingReplaced: RememberingReplacedFunction = (source) => {
  const replaced = new Map<string, readonly string[]>();
  return {
    ...source,
    predecessors: async (person, fingerprints) => {
      const id = JSON.stringify([person, ...fingerprints]);
      const known = replaced.get(id) ?? (await source.predecessors(person, fingerprints));
      replaced.set(id, known);
      return known;
    },
  };
};

const indexerOf = (databaseKey: Pick<DatabaseKey, "indexer"> | null): DatabaseKey["indexer"] => {
  if (databaseKey === null) {
    throw new ConfigurationError(
      "A read model keeps a blind index, which needs keys: set runtime.personalData.keyWrapper and runtime.personalData.tenantKeys",
    );
  }
  return databaseKey.indexer;
};

export interface OpenReadModelSealingFunction {
  (args: OpenReadModelSealingArgs): Promise<SealingSource>;
}

// What the read models seal and open with. The database's key is opened before, when the app
// starts: never later, inside a read model's transaction.
export const openReadModelSealing: OpenReadModelSealingFunction = async ({
  layouts,
  keys,
  eventStore,
  acceptedDeclaration,
  categories,
  databaseKey,
  scheduler,
}) => ({
  keys: {
    ...sealingKeySource({ keys, eventStore }),
    keptAsMuch: async () => {
      const declaration = await acceptedDeclaration.get();
      return (from, into) => keepsAsMuch({ declaration, categories, from, into });
    },
  },
  indexer: layouts.some(({ indexed }) => indexed) ? indexerOf(databaseKey) : null,
  redactions: async (eventId) => {
    const entry = await scheduler.get(redactionScrubKey(eventId));
    return entry === null ? [] : (entry.command.payload as RedactionScrubPayload).values;
  },
});

type Settled = Pick<ReadModelRuntime, "name" | "layout" | "storage" | "projectionsByEvent">;

interface OpenSettlingArgs {
  readonly readModel: Settled;
  readonly digest: number;
}

interface Opened {
  // Whether its rows are left to settle.
  readonly settles: boolean;
  // Whether a rebuild it fenced off left a table half filled.
  readonly shadow: boolean;
}

const NOT_OPENED: Opened = { settles: false, shadow: false };

// Takes the table for these marks, in one transaction of its projection: which of its columns hold
// values from before their mark, and that code on other marks writes beside these from here on. A
// value from before the mark does not say whom it was copied from, and only its projection knows:
// those rows are not settled, but projected again.
const openSettling = async ({ readModel, digest }: OpenSettlingArgs): Promise<Opened> => {
  const { name, layout, storage } = readModel;
  const subscriber = projectionSubscriberName(name);
  const work = async ({ checkpointStore, unsettled }: ReadModelTransaction): Promise<Opened> => {
    const rows = await checkpointStore.list();
    const at = (row: string): number =>
      rows.find((checkpoint) => checkpoint.subscriber === row)?.position ?? 0;
    // Another instance of this code went through it meanwhile.
    if (at(settledMark(name)) === digest) return NOT_OPENED;
    // One of other marks under way would put in place a table these know nothing of.
    await supersedeRebuilds(checkpointStore, name);
    const markOf = (field: string): string => sourcedMark(name, field);
    const unknown = layout.personal.filter(({ field }) => at(markOf(field)) === 0);
    // The rows no projection wrote are the app's own, which no rebuild brings back.
    const filled = at(subscriber) !== 0 && projectsAny(readModel);
    const before =
      filled &&
      (
        await unsettled({
          sealed: [],
          keyed: unknown.map(({ field, keyField }) => ({ field, keyField })),
          limit: 1,
        })
      ).length > 0;
    const unsourced = layout.personal.filter(
      (column) =>
        filled && (at(markOf(column.field)) > SOURCED || (before && unknown.includes(column))),
    );
    await setRows({
      checkpointStore,
      rows,
      wanted: Object.fromEntries([
        ...layout.personal.map((column) => [
          markOf(column.field),
          unsourced.includes(column)
            ? Math.max(at(markOf(column.field)), unsourcedSince(0))
            : SOURCED,
        ]),
        ...otherColumns(rows, layout).map((field) => [markOf(field), unsourcedSince(0)]),
      ]),
    });
    const settles = unsourced.length === 0;
    await checkpointStore.set(settledMark(name), settles ? settlingFor(digest) : digest);
    const { progress } = rebuildFencing(name);
    return { settles, shadow: rows.some((row) => row.subscriber.startsWith(progress)) };
  };
  for (;;) {
    const opened = await storage.transact({ subscriber, wait: true, work });
    if (opened.acquired) return opened.value;
  }
};

// A table settled before its columns had rows of their own says whom every value is of, and tells
// later code so.
const noteSettled = async ({ name, layout, storage }: Settled): Promise<void> => {
  const rows = await storage.checkpointStore.list();
  const known = new Set(rows.map(({ subscriber }) => subscriber));
  for (const { field } of layout.personal) {
    const row = sourcedMark(name, field);
    if (!known.has(row)) await storage.checkpointStore.compareAndSet(row, 0, SOURCED);
  }
};

interface DropShadowArgs {
  readonly readModel: Settled;
  readonly adapter: Pick<Adapter, "rebuildReadModel">;
  readonly logger: Logger;
}

const dropShadow = async ({ readModel, adapter, logger }: DropShadowArgs): Promise<void> => {
  const { name, layout } = readModel;
  const { progress } = rebuildFencing(name);
  const rebuild = await adapter.rebuildReadModel({
    name,
    fields: layout.stored,
    logger,
    progress,
  });
  await rebuild.abort();
};

export interface SettleReadModelsArgs {
  readonly readModels: readonly Settled[];
  readonly adapterOf: (readModel: string) => Pick<Adapter, "rebuildReadModel">;
  readonly sealing: SealingSource;
  readonly logger: Logger;
}

export interface SettleReadModelsFunction {
  (args: SettleReadModelsArgs): Promise<void>;
}

// Goes once through the rows of each read model whose personal fields, or the key its blind indexes
// are computed under, changed since it last did, a page per transaction of its projection: a value
// in the clear in a field now sealed is sealed, one sealed in a field now in the clear is opened, a
// missing key field filled and every blind index computed anew. A read model's rows are then as if
// written by this version, before anything reads them. One that holds values from before a column was
// marked is left to its rebuild instead, which nothing of it is served before.
export const settleReadModels: SettleReadModelsFunction = async ({
  readModels,
  adapterOf,
  sealing,
  logger,
}) => {
  for (const readModel of readModels) {
    const { name, layout, storage } = readModel;
    const mark = settledMark(name);
    const held = await storage.checkpointStore.get(mark);
    if (held === 0 && layout.personal.length === 0) continue;
    // Under the key its rows are indexed under, which a reseal's rebuild alone changes.
    const indexer = layout.indexed
      ? await tableIndexer({
          indexer: sealing.indexer,
          readModel: name,
          checkpoints: storage.checkpointStore,
          table: storage.table,
          writes: false,
        })
      : null;
    const digest = layoutDigest({ layout, epoch: indexer?.epoch ?? null });
    if (held === digest) {
      await noteSettled(readModel);
      continue;
    }
    const { settles, shadow } = await openSettling({ readModel, digest });
    if (!settles) continue;
    // Nothing goes on with it, and what it copied is in the clear.
    if (shadow) await dropShadow({ readModel, adapter: adapterOf(name), logger });
    let after: unknown;
    for (;;) {
      // Of the run that settled the page: one that lacks a key runs again.
      let elsewhere: SealedElsewhereError[] = [];
      const page = await withKeys({
        keys: sealing.keys,
        events: [],
        redactions: sealing.redactions,
        run: async (keys) => {
          elsewhere = [];
          const settled = await storage.transact({
            subscriber: projectionSubscriberName(name),
            wait: true,
            work: (transaction) =>
              settlePage({
                context: { layout, keys, indexer, event: () => null },
                table: transaction.table,
                after,
                onElsewhere: (error) => elsewhere.push(error),
              }),
          });
          return settled.acquired ? settled.value : { last: after, done: false };
        },
      });
      for (const error of elsewhere) {
        logger.warn("a sealed value does not open where it is stored; it stays as it is", {
          readModel: name,
          error,
        });
      }
      after = page.last;
      if (page.done) break;
    }
    // Unless code on other marks took the table since.
    await storage.checkpointStore.compareAndSet(mark, settlingFor(digest), digest);
    logger.info("read model settled", { readModel: name });
  }
};
