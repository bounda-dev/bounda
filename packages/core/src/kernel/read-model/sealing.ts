import type { EventStore } from "../../adapter/storage/event-store.ts";
import type { Scheduler } from "../../adapter/storage/scheduler.ts";
import type { SealedElsewhereError } from "../../contracts/errors.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import type { Logger } from "../../contracts/logger.ts";
import { BOUNDA_AGGREGATE } from "../../modules/bounda-events.ts";
import type { DatabaseKey } from "../personal-data/blind-index.ts";
import { forgettingsAmong } from "../personal-data/forgettings.ts";
import { type RedactionScrubPayload, redactionScrubKey } from "../personal-data/redaction.ts";
import type { PersonalKeys } from "../personal-data/wrapped-keys.ts";
import { projectionSubscriberName, type SealingSource, withKeys } from "../projection/runner.ts";
import type { ReadModelRuntime } from "./build-read-models.ts";
import type { SealedLayout } from "./sealed-rows.ts";
import { layoutDigest, settledMark, settlePage } from "./sealed-settle.ts";
import type { SealingKeySource } from "./sealing-keys.ts";
import { tableIndexer } from "./table-indexer.ts";

export interface OpenReadModelSealingArgs extends SealingKeySourceArgs {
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
  (args: SealingKeySourceArgs): SealingKeySource;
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
  databaseKey,
  scheduler,
}) => ({
  keys: sealingKeySource({ keys, eventStore }),
  indexer: layouts.some(({ indexed }) => indexed) ? indexerOf(databaseKey) : null,
  redactions: async (eventId) => {
    const entry = await scheduler.get(redactionScrubKey(eventId));
    return entry === null ? [] : (entry.command.payload as RedactionScrubPayload).values;
  },
});

export interface SettleReadModelsArgs {
  readonly readModels: readonly Pick<ReadModelRuntime, "name" | "layout" | "storage">[];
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
// written by this version, before anything reads them.
export const settleReadModels: SettleReadModelsFunction = async ({
  readModels,
  sealing,
  logger,
}) => {
  for (const { name, layout, storage } of readModels) {
    if (layout.personal.length === 0) continue;
    const mark = settledMark(name);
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
    if ((await storage.checkpointStore.get(mark)) === digest) continue;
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
    await storage.checkpointStore.set(mark, digest);
    logger.info("read model settled", { readModel: name });
  }
};
