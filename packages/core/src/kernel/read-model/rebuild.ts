import { type Adapter, isAdapter, type Storage } from "../../adapter/adapter.ts";
import type { AdapterDefinition } from "../../adapter/adapter-definition.ts";
import { rebuildFencing } from "../../adapter/rebuild-fencing.ts";
import type { Checkpoint, CheckpointStore } from "../../adapter/storage/checkpoint-store.ts";
import type { ReadAllArgs, SkippedEvents } from "../../adapter/storage/event-store.ts";
import type { PendingRecipientDeclaration } from "../../adapter/storage/tenant-key-store.ts";
import { unsourcedMark } from "../../adapter/unsourced-rows.ts";
import { checkConfigNames } from "../../config/names.ts";
import { resolveConfig } from "../../config/schema.ts";
import type { Config, ResolvedConfig } from "../../config/types.ts";
import { systemClock } from "../../contracts/clock.ts";
import {
  ConfigurationError,
  SchemaAheadError,
  TenantForgottenError,
} from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { type Logger, silentLogger } from "../../contracts/logger.ts";
import { checkActor } from "../../contracts/metadata.ts";
import type { Registry } from "../../modules/registry.ts";
import { validateRegistry } from "../../modules/validate.ts";
import { fieldBuilder } from "../../modules/view.ts";
import type { AppEnv } from "../../register/index.ts";
import { buildAggregates } from "../aggregate/build-aggregates.ts";
import { checkNullReads } from "../aggregate/null-reads.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import { type StoredLineage, storedLineageOf } from "../aggregate/stored-lineage.ts";
import {
  checkRetiredMarks,
  checkStoredTypes,
  type StoredTypes,
} from "../aggregate/stored-types.ts";
import { PartialBatchError } from "../dispatch/delivery.ts";
import { appStorage } from "../events/app-event-store.ts";
import {
  type StreamNames,
  streamNamesOf,
  withLineage,
  withStreamNames,
} from "../events/stream-lineage.ts";
import { lawsOf } from "../laws/declared.ts";
import { sealedUpTo as walkSealedUpTo } from "../personal-data/backfill.ts";
import { epochMark, openDatabaseKey } from "../personal-data/blind-index.ts";
import {
  type BuildPersonalCategoriesArgs,
  buildPersonalCategories,
  categoryNamesOf,
  checkRecordedCategories,
} from "../personal-data/categories.ts";
import { checkClassification } from "../personal-data/classification.ts";
import { openEncryptedFiles } from "../personal-data/encrypted-files.ts";
import { keySourcesOf, openKeyHierarchy } from "../personal-data/key-hierarchy.ts";
import { buildKeyWrapper } from "../personal-data/key-wrapper.ts";
import { marksPersonalFields } from "../personal-data/marks.ts";
import { RESEAL_MARK } from "../personal-data/reseal.ts";
import { walkFingerprint } from "../personal-data/resealing.ts";
import { withStoredMarks } from "../personal-data/stored-marks.ts";
import { keylessWrapping, type PersonalKeyWrapping } from "../personal-data/wrapped-keys.ts";
import {
  buildProcesses,
  processLineagesOf,
  resolvedProcessLineages,
  withProcessIdentities,
} from "../process/build-processes.ts";
import {
  projectBatch,
  projectionSubscriberName,
  redactedFromMark,
  sealedFromPrefix,
  tableMark,
  withKeys,
} from "../projection/runner.ts";
import { pendingCategories } from "../recipients/pending.ts";
import { actedBy } from "../shared/causation.ts";
import { guardedLogger } from "../shared/guarded-logger.ts";
import { runtimeText } from "../shared/runtime-text.ts";
import { type TracerFunction, tracer } from "../telemetry.ts";
import { tenantIdOf } from "../tenant.ts";
import {
  adapterForReadModel,
  checkReadModelPersons,
  compileProjections,
  personalDataOf,
  type ReadModelRuntime,
  readModelsMarkPersonal,
} from "./build-read-models.ts";
import { digest, fingerprintReadModel } from "./fingerprint.ts";
import {
  createGiving,
  givenKnownMark,
  givenPrefix,
  shadowGivenKnownMark,
  shadowGivenPrefix,
} from "./given-to-others.ts";
import { kindsPassedBy, unsealedAmong } from "./projected-events.ts";
import { createRebuildPace } from "./rebuild-pace.ts";
import { freshMark, sealRows, sealsUnder, setSeals } from "./seal-marks.ts";
import { sealedLayoutOf } from "./sealed-rows.ts";
import { layoutDigest, settledMark } from "./sealed-settle.ts";
import { openReadModelSealing, rememberingReplaced } from "./sealing.ts";
import { leftBehind, settledTypes, streamSeals } from "./settled-scrubs.ts";
import { filledRows } from "./sourced-columns.ts";
import { eventMark, streamMarkOf } from "./stream-marks.ts";

export interface RebuildReadModelArgs {
  readonly registry: Registry;
  readonly config: Config;
  /**
   * The read model's key in the registry, e.g. `orderSummary`.
   */
  readonly name: string;
  readonly logger?: Logger;
  /**
   * The host's environment, which `runtime.personalData.keyWrapper` and
   * `runtime.personalData.tenantKeys` are built from, so the projections read the personal fields:
   * `process.env` in Node. Defaults to an empty object.
   */
  readonly env?: AppEnv;
  /**
   * The tenant the database serves, whose key opens its persons' keys, as the app's `tenant`.
   * Defaults to `DEFAULT_TENANT`.
   */
  readonly tenant?: string;
  /**
   * Project at most about this many events, a batch more at most, then pause: the shadow table
   * and the position it reached are kept, and the next call for the same read model resumes from
   * there. Events the store leaves out, for the read model has no use for them, count a hundred as
   * one. Without it the rebuild runs to the end in one call.
   */
  readonly maxEvents?: number;
  /**
   * Who runs the rebuild, named in its log lines: an id, as `as` takes. Throws `ValidationError`
   * for one that is not a string of 1 to `MAX_ACTOR_LENGTH` characters.
   */
  readonly actor?: string;
}

export interface RebuildReadModelResult {
  /**
   * How many events this call went through, those the read model has no use for left out where the
   * store can skip them.
   */
  readonly events: number;
  /**
   * The position the shadow table got to. Once `done`, where the read model's checkpoint stands.
   */
  readonly position: number;
  /**
   * `true` when the shadow caught up with the stream and took the live table's place; `false`
   * when `maxEvents` ran out first and the rebuild is paused.
   */
  readonly done: boolean;
}

export interface RebuildReadModelFunction {
  (args: RebuildReadModelArgs): Promise<RebuildReadModelResult>;
}

const REBUILD_PREFIX = "rebuild:";

const progressPrefix = (name: string): string => rebuildFencing(name).progress;

export interface PendingRebuildsFunction {
  (checkpointStore: CheckpointStore): Promise<readonly string[]>;
}

/**
 * The read models with a paused rebuild: each keeps its progress as a checkpoint named
 * `rebuild:<read model>:<fingerprint>`.
 */
export const pendingRebuilds: PendingRebuildsFunction = async (checkpointStore) => [
  ...new Set(
    (await checkpointStore.list()).flatMap(({ subscriber }) => {
      const name = rebuildProgressOf(subscriber);
      return name === null ? [] : [name];
    }),
  ),
];

export interface RebuildProgressOfFunction {
  (subscriber: string): string | null;
}

// The read model whose rebuild keeps its progress in the checkpoint, `null` for any other.
export const rebuildProgressOf: RebuildProgressOfFunction = (subscriber) =>
  subscriber.startsWith(REBUILD_PREFIX)
    ? subscriber.slice(REBUILD_PREFIX.length, subscriber.lastIndexOf(":"))
    : null;

// How many batches of `dispatcher.batchSize` events a slice of a rebuild the worker runs for a
// redaction projects: enough to make each slice's setup worth it, few enough to end well within
// the claim the worker holds on the redaction's entry.
export const REDACTION_REBUILD_BATCHES = 10;

// How much of the stream one read may go through for the events the read model takes: a store that
// runs in the app's own process answers nothing else meanwhile.
const MAX_PASSED_BY = 10_000;

// Going past this many events costs about what projecting one does, which is how `maxEvents`, that
// keeps a slice short, counts them.
const PASSED_BY_AS_ONE = 100;

export interface RebuildMarkFunction {
  (name: string): string;
}

// Where the stream stood when the rebuild under way of the read model started from a fresh shadow:
// a redaction committed after then may find in the shadow what it derived from an old value.
export const startedMark: RebuildMarkFunction = (name) => `read-model:rebuild-started:${name}`;

// The rows under it hold the seals for good the stream's checkpoints held then: a value the
// backfill sealed for good after then may be in the shadow as it was.
export const startedSealedPrefix: RebuildMarkFunction = (name) =>
  `read-model:rebuild-sealed:${name}:`;

// The last event the rebuild under way projected before the backfill sealed it, `0` for none: what
// its shadow holds of it does not say whom it is of.
export const earlyMark: RebuildMarkFunction = (name) => `read-model:rebuild-early:${name}`;

// The reseal's mark the stream held when the rebuild that put the table in place started, for a
// read model holding personal data: a reseal waits for it to be its own.
export const resealedMark: RebuildMarkFunction = (name) => `read-model:resealed:${name}`;

export interface RebuildsPassedArgs {
  // Every checkpoint of the read model's database.
  readonly checkpoints: readonly Checkpoint[];
  readonly name: string;
  readonly position: number;
}

export interface RebuildsPassedFunction {
  (args: RebuildsPassedArgs): boolean;
}

// Whether every rebuild of the read model under way, paused or running, has projected the
// position: a redaction waits for them, since one may have copied an old value before it.
export const rebuildsPassed: RebuildsPassedFunction = ({ checkpoints, name, position }) =>
  checkpoints.every(
    (checkpoint) =>
      !checkpoint.subscriber.startsWith(progressPrefix(name)) || checkpoint.position >= position,
  );

export interface RebuildProgressFunction {
  (checkpoints: readonly Checkpoint[], name: string): string;
}

// The progress of every rebuild of the read model under way, as one value that changes as they go
// on: whenever one of them writes a batch, and when one ends.
export const rebuildProgress: RebuildProgressFunction = (checkpoints, name) =>
  JSON.stringify(
    checkpoints
      .filter(({ subscriber }) => subscriber.startsWith(progressPrefix(name)))
      .map(({ subscriber, position }) => [subscriber, position])
      .sort(),
  );

export interface ResetReadModelArgs {
  readonly readModel: Pick<ReadModelRuntime, "name" | "storage" | "layout">;
  /**
   * The adapter the read model lives on.
   */
  readonly adapter: Adapter;
  readonly logger: Logger;
}

export interface ResetReadModelFunction {
  (args: ResetReadModelArgs): Promise<void>;
}

/**
 * Empties the read model's live table and moves its projection back to the start, in one
 * transaction holding its lock, so it projects the whole stream again there: every rebuild of it
 * under way is fenced off first, and what a paused one kept is dropped.
 */
export const resetReadModel: ResetReadModelFunction = async ({ readModel, adapter, logger }) => {
  const { name, storage, layout } = readModel;
  const fencing = await adapter.rebuildReadModel<Record<string, unknown>>({
    name,
    fields: layout.stored,
    logger,
    progress: progressPrefix(name),
  });
  await fencing.abort();
  const subscriber = projectionSubscriberName(name);
  await storage.transact({
    subscriber,
    wait: true,
    work: async ({ table, checkpointStore }) => {
      await table.delete({});
      const prefixes = [
        progressPrefix(name),
        startedSealedPrefix(name),
        sealedFromPrefix(name),
        givenPrefix(name),
        shadowGivenPrefix(name),
      ];
      for (const { subscriber: row } of await checkpointStore.list()) {
        if (prefixes.some((prefix) => row.startsWith(prefix))) await checkpointStore.remove(row);
      }
      await checkpointStore.remove(startedMark(name));
      await checkpointStore.remove(earlyMark(name));
      await checkpointStore.remove(resealedMark(name));
      await checkpointStore.remove(redactedFromMark(name));
      await checkpointStore.remove(streamMarkOf(subscriber));
      await checkpointStore.remove(unsourcedMark(name));
      await checkpointStore.set(tableMark(name), freshMark());
      await checkpointStore.set(subscriber, 0);
    },
  });
};

const withFactories = (storage: AdapterDefinition): Adapter => {
  if (!isAdapter(storage)) {
    throw new ConfigurationError(
      `storage "${storage.name}" is a definition without factories. Import the adapter package's factory.`,
    );
  }
  return storage;
};

// What an app's start refuses of the read models, in its order, so no rebuild without an app puts
// in place a table that no app runs with.
const checkReadModels = (registry: Registry, aggregates: AggregatesRuntime): void => {
  checkReadModelPersons({ registry, aggregates });
  checkClassification(registry);
  for (const [name, entry] of Object.entries(registry.readModels)) {
    personalDataOf({
      name,
      entry,
      aggregates: registry.aggregates,
      fields: entry.view.fields({ f: fieldBuilder }),
    });
  }
};

/**
 * Rebuilds one read model from the whole stream without taking it offline. The projections run
 * into a shadow table with the view's current fields while queries keep reading the live one;
 * once caught up, the shadow takes the live table's place and the read model's checkpoint moves
 * to where it stopped, so every event reaches the new table exactly once, even with a worker
 * running. A projection that throws aborts the rebuild, leaves the live table as it was, forgets
 * the progress and rejects with the projection's error; a rebuild another call took over rejects
 * with `RebuildSupersededError`. An event newer code wrote pauses it instead, rejecting with
 * `SchemaAheadError`, and the next call, once that code runs, resumes it; a store that held such an
 * event before the call refuses it with a `ConfigurationError`, as an app's start does, and so does
 * one holding events of a type this code does not account for or cannot seal, or that recorded a
 * personal-data category this code neither declares nor retires. It refuses as well, before opening
 * anything, a registry whose read models an app's start refuses.
 *
 * A rebuild that stops, because `maxEvents` ran out or the process died, resumes where it was on
 * the next call, unless the read model's fields or projections changed meanwhile: then it starts
 * again from a fresh shadow.
 */
export const rebuildReadModel: RebuildReadModelFunction = async ({
  env = {},
  tenant: named,
  ...given
}) => {
  const args = { ...given, registry: validateRegistry(given.registry) };
  const tenant = tenantIdOf(named);
  const laws = lawsOf(args.registry.personalData);
  const config = resolveConfig(args.config, laws, tenant);
  const adapter = withFactories(config.storage);
  const sources = keySourcesOf({ storage: adapter, personalData: config.runtime.personalData });
  const master =
    sources.keyWrapper === null
      ? null
      : await buildKeyWrapper({ definition: sources.keyWrapper, env });
  const aggregates = buildAggregates({ registry: args.registry, ports: {} });
  checkReadModels(args.registry, aggregates);
  const files = await openEncryptedFiles({
    config: args.config,
    laws,
    master,
    tenantKeys: sources.tenantKeys,
    tenant,
    env,
    clock: systemClock,
    logger: args.logger ?? silentLogger,
  });
  let storage: Storage;
  try {
    storage = await withFactories(
      resolveConfig(files.config, laws, tenant).storage,
    ).createStorage();
  } catch (error) {
    await files.store?.close?.().catch(() => undefined);
    throw error;
  }
  try {
    const hierarchy = await openKeyHierarchy({
      storage: adapter,
      master,
      tenantKeys: sources.tenantKeys,
      ephemeral: sources.ephemeral,
      opened: storage,
      store: files.store,
      claims: files.claims,
      tenant,
      personal:
        marksPersonalFields({
          aggregates: withStoredMarks(aggregates, await storage.eventStore.marksOf()),
          processes: buildProcesses({ registry: args.registry, aggregates, config }),
        }) || readModelsMarkPersonal(args.registry),
      env,
      clock: systemClock,
    });
    try {
      const forgotten = hierarchy?.tenantKeys.forgotten() ?? null;
      if (forgotten !== null) throw new TenantForgottenError(tenant, forgotten.at);
      return await rebuildReadModelWith({
        tracer,
        ...args,
        config: files.config,
        tenant,
        wrapping: hierarchy?.wrapping ?? keylessWrapping(),
        storage,
        pendingRecipients: hierarchy?.tenantKeys.pendingRecipients() ?? [],
      });
    } finally {
      await hierarchy?.close();
    }
  } finally {
    await storage.close();
  }
};

interface RebuildReadModelWithOptions extends Omit<RebuildReadModelArgs, "env" | "tenant"> {
  // Whose configuration `config` is.
  readonly tenant: string;
  readonly wrapping: PersonalKeyWrapping;
  readonly tracer: TracerFunction;
  /**
   * The storage, open already, which the caller closes; opened and closed here when omitted.
   */
  readonly storage?: Storage;
  // Go on only with a shadow this code left that projected something: any other rebuild under way
  // is dropped instead, as the worker does with one a redaction waits for.
  readonly resumeOnly?: boolean;
  // Asked once a rebuild that resumes none has fenced off every other: `false` ends it, done, with
  // the table in place as it is.
  readonly needed?: () => Promise<boolean>;
  // The app's own; when omitted, what the backfill's rows say.
  readonly walk?: Walk;
}

interface Walk {
  // Whether every event up to a position is sealed as this code marks it.
  readonly sealedUpTo: (position: number) => Promise<boolean>;
}

// The kinds of event the catalogue held when the app started.
interface StartedCatalogue {
  readonly stored: StoredTypes;
}

// A catalogue read and checked here as an app's start does, with the declarations a frozen
// tenant's starts left in its tenant key record, which name their categories as if written.
interface UncheckedCatalogue {
  readonly pendingRecipients: readonly PendingRecipientDeclaration[];
}

export type RebuildReadModelWithArgs = RebuildReadModelWithOptions &
  (StartedCatalogue | UncheckedCatalogue);

// The store's catalogues of types and categories checked as an app's start checks them: a tenant
// forgotten is refused before.
const checkedTypes = async (
  storage: Storage,
  { lineage, streams }: { readonly lineage: StoredLineage; readonly streams: StreamNames },
  registry: Registry,
  retention: BuildPersonalCategoriesArgs["retention"],
  pending: readonly PendingRecipientDeclaration[],
): Promise<StoredTypes> => {
  const types = await storage.eventStore.types();
  const lineageNames = await storage.eventStore.lineageNames();
  const recordedMarks = withStoredMarks(lineage.aggregates, await storage.eventStore.marksOf());
  const stored = checkStoredTypes({ types, aggregates: recordedMarks, lineage, streams });
  checkRetiredMarks({ types, aggregates: recordedMarks, lineageNames });
  checkNullReads({ aggregates: recordedMarks });
  const recorded = [
    ...new Set([
      ...(await storage.personalKeys.recordedCategories()),
      ...pendingCategories(pending),
    ]),
  ];
  checkRecordedCategories({
    categories: buildPersonalCategories({ module: registry.personalData, retention, recorded }),
    recorded,
  });
  return stored;
};

interface WalkInArgs {
  readonly storage: Pick<Storage, "checkpointStore" | "eventStore">;
  readonly registry: Registry;
  readonly config: ResolvedConfig;
  readonly built: AggregatesRuntime;
  readonly lineage: StoredLineage;
}

// The walk of this code's marks, which an app on it may have yet to begin, named as that app names
// it.
const walkIn = async ({ storage, registry, config, built, lineage }: WalkInArgs): Promise<Walk> => {
  const { eventStore, checkpointStore } = storage;
  const marks = walkFingerprint({
    aggregates: withStoredMarks(lineage.aggregates, await eventStore.marksOf()),
    processes: withProcessIdentities(
      buildProcesses({ registry, aggregates: built, config }),
      lineage.aggregates,
      lineage.processes,
    ),
  });
  return {
    sealedUpTo: async (position) => {
      if (marks === null) return true;
      const at = systemClock.now().getTime();
      return walkSealedUpTo({ checkpointStore, eventStore, marks, position, at });
    },
  };
};

// A shadow that started before a redaction of a type it projects whose scrub was settled, before
// the backfill sealed for good what an event of such a type held, or before the stream went back to
// a copy that counted fewer settlings, from which those counted again would not reach it.
class StaleShadow extends Error {}

export interface RebuildReadModelWithFunction {
  (args: RebuildReadModelWithArgs): Promise<RebuildReadModelResult>;
}

// What an app runs, with the key wrapping it built at start and the keys it unwrapped since.
export const rebuildReadModelWith: RebuildReadModelWithFunction = async (args) => {
  const {
    registry: givenRegistry,
    config: rawConfig,
    tenant,
    name,
    logger: rawLogger = silentLogger,
    wrapping,
    tracer: tracerOf,
    maxEvents,
    actor,
    storage: given,
    resumeOnly = false,
    needed,
    walk,
  } = args;
  if (actor !== undefined) checkActor(actor);
  const registry = validateRegistry(givenRegistry);
  if (maxEvents !== undefined && !(maxEvents >= 1)) {
    throw new ConfigurationError(`maxEvents must be at least 1, got ${maxEvents}`);
  }
  const config = resolveConfig(rawConfig, lawsOf(registry.personalData), tenant);
  const { errorText } = config.runtime.telemetry;
  const logger = guardedLogger(rawLogger, errorText);
  checkConfigNames({ registry, config });
  const entry = registry.readModels[name];
  if (entry === undefined) {
    throw runtimeText(
      new ConfigurationError(
        `Unknown read model "${name}". The registry has: ${Object.keys(registry.readModels).join(", ") || "none"}`,
      ),
    );
  }
  const opened = given ?? (await withFactories(config.storage).createStorage());
  try {
    // A rebuild runs no handler, so it builds no implementation, and writes no lifecycle event,
    // whose state opens by its shape: it needs no process but the names of its streams.
    const built = buildAggregates({ registry, ports: {} });
    const lineage = storedLineageOf({
      aggregates: built,
      processes: processLineagesOf({ registry, aggregates: built }),
      names: await opened.eventStore.lineageNames(),
      types: await opened.eventStore.types(),
    });
    const streams = streamNamesOf({
      aggregates: lineage.aggregates,
      processes: resolvedProcessLineages(
        processLineagesOf({ registry, aggregates: lineage.aggregates }),
        lineage.processes,
      ),
    });
    const aggregates = withStreamNames(lineage.aggregates, streams);
    const storage = withLineage({ storage: opened, names: streams });
    const categories = buildPersonalCategories({
      module: registry.personalData,
      retention: config.runtime.personalData.retention,
      laws: config.runtime.personalData.laws,
    });
    const { eventStore, personalKeys } = appStorage({
      storage,
      aggregates,
      processes: { byName: {} },
      categories,
      wrapping,
      stored:
        "stored" in args
          ? args.stored
          : await checkedTypes(
              storage,
              { lineage, streams },
              registry,
              config.runtime.personalData.retention,
              args.pendingRecipients,
            ),
    });
    const { sealedUpTo } = walk ?? (await walkIn({ storage, registry, config, built, lineage }));
    const layout = sealedLayoutOf({
      readModel: name,
      fields: entry.view.fields({ f: fieldBuilder }),
      categories: categoryNamesOf(registry),
    });
    const personal = layout.personal.length > 0;
    // Read before the database's key: a rebuild that carries a reseal's mark indexes under the key
    // that reseal put in force.
    const resealed = personal ? await storage.checkpointStore.get(RESEAL_MARK) : 0;
    const sealingSource = await openReadModelSealing({
      layouts: [layout],
      keys: personalKeys,
      eventStore,
      acceptedDeclaration: storage.acceptedDeclaration,
      categories,
      databaseKey: layout.indexed
        ? await openDatabaseKey({ store: storage.indexKeys, wrapping, clock: systemClock })
        : null,
      scheduler: storage.scheduler,
    });
    const sealing = { ...sealingSource, keys: rememberingReplaced(sealingSource.keys) };
    // The whole shadow is indexed under the database's key in force when it starts, which the
    // table's epoch mark says once it takes the live one's place, and carries the reseal's mark the
    // stream held then; a rebuild paused under another key or mark starts again from a fresh shadow.
    const indexer = sealing.indexer === null ? null : await sealing.indexer.pinned();
    const progress = `${progressPrefix(name)}${
      personal
        ? digest(JSON.stringify([fingerprintReadModel(entry), indexer?.epoch ?? null, resealed]))
        : fingerprintReadModel(entry)
    }`;
    const rebuild = await adapterForReadModel({ name, config }).rebuildReadModel<
      Record<string, unknown>
    >({
      name,
      fields: layout.stored,
      logger,
      progress,
    });
    if (resumeOnly && !rebuild.resumed) {
      try {
        await rebuild.transact(async ({ checkpointStore }) => {
          for (const { subscriber } of await checkpointStore.list()) {
            if (subscriber.startsWith(progressPrefix(name)))
              await checkpointStore.remove(subscriber);
          }
        });
      } catch (error) {
        await rebuild.abort().catch(() => undefined);
        throw error;
      }
      await rebuild.abort();
      logger.info("read model rebuild dropped", { readModel: name, ...actedBy(actor) });
      return { events: 0, position: 0, done: false };
    }
    const { batchSize } = config.runtime.dispatcher;
    let { position } = rebuild;
    const pace = createRebuildPace({
      batchSize,
      maxMs: config.runtime.dispatcher.projectionBatchTimeMs,
    });
    const budget = maxEvents ?? Number.POSITIVE_INFINITY;
    let events = 0;
    let passed = 0;
    try {
      if (!rebuild.resumed && (await needed?.()) === false) {
        await rebuild.abort();
        return { events, position, done: true };
      }
      // A reseal that drew its mark since the read above found this rebuild not yet open, so nothing
      // fences it off: it starts again under the mark, and the key, in force.
      if (personal && (await storage.checkpointStore.get(RESEAL_MARK)) !== resealed) {
        throw new StaleShadow();
      }
      // Kept from the start, before anything is read, so a redaction that commits while this one
      // projects what it read before waits for it; and where the stream stood, and the seals for
      // good it held, since everything a redaction or the backfill made unreadable before then
      // reads so to this rebuild. Written through the fence, as each batch is: a rebuild another one
      // took over would otherwise record its later start over that one's, hiding from it what a
      // redaction or the backfill made unreadable in between.
      await rebuild.transact(({ checkpointStore }) => checkpointStore.set(progress, position));
      const started = rebuild.resumed
        ? null
        : {
            position: await eventStore.lastPosition(),
            sealed: await streamSeals(storage.checkpointStore),
          };
      const from = await rebuild.transact(async ({ checkpointStore }) => {
        if (started !== null) {
          await checkpointStore.set(startedMark(name), started.position);
          await checkpointStore.set(earlyMark(name), 0);
          await setSeals(checkpointStore, startedSealedPrefix(name), started.sealed);
          await setSeals(checkpointStore, shadowGivenPrefix(name), new Map());
          if (personal) await checkpointStore.set(shadowGivenKnownMark(name), 1);
        }
        return {
          position: await checkpointStore.get(startedMark(name)),
          sealed: sealsUnder(await checkpointStore.list(), startedSealedPrefix(name)),
        };
      });
      const readModel = {
        ...compileProjections({ name, entry, aggregates: registry.aggregates }),
        layout,
      };
      // What it projected of events in the clear that are sealed by now is read again sealed.
      let early = await rebuild.checkpointStore.get(earlyMark(name));
      if (early !== 0 && (await sealedUpTo(early))) throw new StaleShadow();
      // An event in the clear past which the walk went says no more of it later, unless the walk
      // sealed it since it was read.
      const earlyAmong = async (
        batch: readonly StoredEvent[],
        skipping: Pick<ReadAllArgs, "skip">,
      ): Promise<number> => {
        const unsealed = unsealedAmong(batch, readModel, aggregates);
        const last = unsealed.at(-1) ?? 0;
        if (last === 0 || !(await sealedUpTo(last))) return last;
        const again = await eventStore.readReadable({
          afterPosition: (batch[0] as StoredEvent).position - 1,
          limit: batch.length,
          ...skipping,
        });
        const still = unsealedAmong(again.events, readModel, aggregates);
        return unsealed.findLast((position) => !still.includes(position)) ?? 0;
      };
      const stale = async (): Promise<void> => {
        const settled = await settledTypes(storage.checkpointStore, aggregates);
        if (leftBehind({ readModel, settled, from, aggregates }) !== null) throw new StaleShadow();
      };
      await stale();
      let end = 0;
      let kinds: SkippedEvents["kinds"] = [];
      for (;;) {
        const spent = events + Math.floor(passed / PASSED_BY_AS_ONE);
        if (spent >= budget) {
          await rebuild.pause();
          logger.info("read model rebuild paused", {
            readModel: name,
            events,
            position,
            ...actedBy(actor),
          });
          return { events, position, done: false };
        }
        if (position >= end) {
          end = await eventStore.lastPosition();
          if (position >= end) break;
          // After the end, so it holds the kind of every event up to there.
          kinds = kindsPassedBy({ types: await eventStore.types(), readModel, aggregates });
        }
        const limit = pace.next(budget - spent);
        const through = Math.min(end, position + MAX_PASSED_BY);
        const skipping = kinds.length === 0 ? {} : { skip: { kinds, through } };
        const { events: batch, unreadable } = await eventStore.readReadable({
          afterPosition: position,
          limit,
          ...skipping,
        });
        if (batch.length === 0) {
          if (unreadable !== undefined) throw unreadable.error;
          // Kept as the progress of a batch is: a rebuild that stops here goes on from there, and
          // one that goes on is seen to.
          await rebuild.transact(({ checkpointStore }) => checkpointStore.set(progress, through));
          passed += through - position;
          position = through;
          continue;
        }
        early = Math.max(early, await earlyAmong(batch, skipping));
        // A short read is all there was up to `through`, and the rest of it passed by.
        const whole = batch.length < limit && unreadable === undefined;
        const reached = (projected: number): number => {
          const last = (batch[projected - 1] as StoredEvent).position;
          return whole && projected === batch.length ? Math.max(last, through) : last;
        };
        let runs = 0;
        let began = 0;
        const done = await withKeys({
          keys: sealing.keys,
          events: batch,
          redactions: sealing.redactions,
          run: (keys, redacted) => {
            runs += 1;
            // A larger one would be undone for each key it lacks, of many persons as it may be.
            const taken = runs === 1 ? batch : batch.slice(0, batchSize);
            return rebuild.transact(async (transaction) => {
              began = performance.now();
              const giving = createGiving({ prefix: shadowGivenPrefix(name), aggregates });
              const projected = await projectBatch({
                onGiven: giving.onGiven,
                readModel,
                events: taken,
                transaction,
                sealing: { layout, keys, indexer, redacted },
                logger,
                errorText,
                tracer: tracerOf,
                budget: {
                  clock: systemClock,
                  maxMs: config.runtime.dispatcher.projectionBatchTimeMs,
                },
                rebuilding: { startedAt: from.position },
              });
              if (early !== 0) await transaction.checkpointStore.set(earlyMark(name), early);
              await giving.note(transaction.checkpointStore);
              await transaction.checkpointStore.set(progress, reached(projected));
              return projected;
            });
          },
        });
        pace.took({ events: batch, done, runs, ms: performance.now() - began });
        events += done;
        passed += reached(done) - position - done;
        position = reached(done);
        logger.debug("read model rebuild progressed", { readModel: name, position, events });
      }
      await stale();
      const subscriber = projectionSubscriberName(name);
      // In a database of its own, the checkpoint is marked with the event it stands at, as the
      // projection marks it.
      const own = config.readModels[name];
      const at =
        own === undefined || own === config.storage || position === 0
          ? undefined
          : (
              (
                await storage.eventStore.readAll({ afterPosition: position - 1, limit: 1 })
              )[0] as StoredEvent
            ).id;
      const rows = await rebuild.checkpointStore.list();
      const held = sealsUnder(rows, sealedFromPrefix(name));
      const given = sealsUnder(rows, shadowGivenPrefix(name));
      const known =
        rows.find(({ subscriber: row }) => row === shadowGivenKnownMark(name))?.position ?? 0;
      const unsourced = unsourcedMark(name);
      const digest = layoutDigest({ layout, epoch: indexer?.epoch ?? null });
      // The table it puts in place is as this layout and key would settle it.
      await rebuild.commit({
        subscriber,
        position,
        marks: {
          [redactedFromMark(name)]: from.position,
          ...sealRows(sealedFromPrefix(name), from.sealed, held),
          [tableMark(name)]: freshMark(),
          ...(rows.some(({ subscriber: row }) => row === unsourced) ? { [unsourced]: 0 } : {}),
          ...(at === undefined ? {} : { [streamMarkOf(subscriber)]: eventMark(at) }),
          ...filledRows({ rows, layout, early }),
          [settledMark(name)]: digest,
          ...(indexer === null ? {} : { [epochMark(name)]: indexer.number }),
          ...(personal
            ? {
                [resealedMark(name)]: resealed,
                [givenKnownMark(name)]: known,
                [shadowGivenKnownMark(name)]: 0,
                ...sealRows(givenPrefix(name), given, sealsUnder(rows, givenPrefix(name))),
                ...sealRows(shadowGivenPrefix(name), new Map<string, number>(), given),
              }
            : {}),
          // Its start reads as none from here, through the fence: a write after the commit would
          // land over the start of a rebuild that took over since.
          [startedMark(name)]: 0,
          [earlyMark(name)]: 0,
          ...sealRows(startedSealedPrefix(name), new Map<string, number>(), from.sealed),
        },
      });
    } catch (error) {
      const cause = error instanceof PartialBatchError ? error.cause : error;
      // An event newer code wrote waits for that code, so the shadow is kept for the next rebuild.
      await (cause instanceof SchemaAheadError ? rebuild.pause() : rebuild.abort()).catch(
        () => undefined,
      );
      if (!(cause instanceof StaleShadow)) throw cause;
      logger.info("read model rebuild started again from a fresh shadow", {
        readModel: name,
        ...actedBy(actor),
      });
      return await rebuildReadModelWith({ ...args, storage: opened });
    }
    logger.info("read model rebuilt", { readModel: name, events, position, ...actedBy(actor) });
    return { events, position, done: true };
  } finally {
    if (given === undefined) await opened.close();
  }
};
