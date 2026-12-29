import type { Adapter } from "../../adapter/adapter.ts";
import { rebuildFencing } from "../../adapter/rebuild-fencing.ts";
import { tableNameFor } from "../../adapter/sql/identifiers.ts";
import type { Checkpoint, CheckpointStore } from "../../adapter/storage/checkpoint-store.ts";
import type { EventStore } from "../../adapter/storage/event-store.ts";
import { unsourcedMark } from "../../adapter/unsourced-rows.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import type { Logger } from "../../contracts/logger.ts";
import { epochMark } from "../personal-data/blind-index.ts";
import {
  projectionSubscriberName,
  redactedFromMark,
  sealedFromPrefix,
  tableMark,
} from "../projection/runner.ts";
import { LEASE_MS } from "../shared/lease.ts";
import type { ReadModelRuntime } from "./build-read-models.ts";
import {
  givenKnownMark,
  givenPrefix,
  shadowGivenKnownMark,
  shadowGivenPrefix,
} from "./given-to-others.ts";
import { openedMark } from "./newer-table.ts";
import {
  earlyMark,
  rebuildProgressOf,
  resealedMark,
  startedMark,
  startedSealedPrefix,
} from "./rebuild.ts";
import { isForgetting } from "./sealed-forgetting.ts";
import { isRedaction } from "./sealed-redaction.ts";
import { settledMark } from "./sealed-settle.ts";
import { sourcedPrefix } from "./sourced-columns.ts";
import { behindMarkOf, eventMark, reachedOf, streamMarkOf } from "./stream-marks.ts";

/**
 * How long the table a forgetting or a redaction did not reach stays, counted from the later of
 * that event and the claim on it: the time every instance that declares it has to withdraw it.
 */
export const STRANDED_GRACE_MS: number = 60 * 60 * 1000;

/**
 * How often an instance withdraws the claims on the read models it declares: several times within
 * the grace, so a pass that fails or runs late costs no table.
 */
export const KEEP_EVERY_MS: number = STRANDED_GRACE_MS / 4;

// The row, beside the checkpoints of a read model that code does not declare, of when that code
// claimed its table, in milliseconds. Code that declares it, older, newer or another app's, removes
// it. The drop leaves `DROPPED` there, which tells code that declares it to open the table again.
const CLAIMED_PREFIX = "read-models:claimed:";
const DROPPED = 1;

// The row, among the stream's checkpoints, of how far past the position it names no forgetting or
// redaction was found, so a start does not read again what an earlier one did.
const SCANNED_PREFIX = "read-models:stranded:";

// The batches of events a sweep reads at most.
const SCAN_BATCHES = 10;

const PROJECTION_PREFIX = projectionSubscriberName("");

const rowOf = (rows: readonly Checkpoint[], name: string): number | undefined =>
  rows.find(({ subscriber }) => subscriber === name)?.position;

/**
 * A database that holds read models, with those this code keeps there.
 */
export interface StrandedDatabase {
  readonly adapter: Pick<Adapter, "createReadModel" | "dropReadModel">;
  readonly checkpoints: Pick<CheckpointStore, "list" | "compareAndSet" | "remove">;
  readonly declared: ReadonlySet<string>;
  // Whether it is the stream's own, so its checkpoints are of no other stream.
  readonly stream: boolean;
}

export interface StrandedDatabasesOfArgs {
  readonly readModels: readonly Pick<ReadModelRuntime, "name" | "storage">[];
  readonly adapterOf: (readModel: string) => Adapter;
  readonly storage: { readonly adapter: Adapter; readonly checkpoints: CheckpointStore };
}

export interface StrandedDatabasesOfFunction {
  (args: StrandedDatabasesOfArgs): readonly StrandedDatabase[];
}

export const strandedDatabasesOf: StrandedDatabasesOfFunction = ({
  readModels,
  adapterOf,
  storage,
}) => {
  const checkpoints = new Map<Adapter, CheckpointStore>([[storage.adapter, storage.checkpoints]]);
  for (const { name, storage: own } of readModels) {
    const adapter = adapterOf(name);
    if (!checkpoints.has(adapter)) checkpoints.set(adapter, own.checkpointStore);
  }
  return [...checkpoints].map(([adapter, store]) => ({
    adapter,
    checkpoints: store,
    declared: new Set(
      readModels.filter(({ name }) => adapterOf(name) === adapter).map(({ name }) => name),
    ),
    stream: adapter === storage.adapter,
  }));
};

interface StrandedReadModel {
  readonly name: string;
  // With every other spelling of it that shares its table.
  readonly names: readonly string[];
  // The least any table of it holds the events up to, a paused rebuild's shadow included; `null`
  // when none holds any.
  readonly position: number | null;
  // Every checkpoint of its tables: one that moves is in use.
  readonly standing: string;
}

// Names that differ only in how they are written share a table.
const tableOf = (name: string): string => tableNameFor({ prefix: "", readModel: name });

const claimOf = (name: string): string => `${CLAIMED_PREFIX}${tableOf(name)}`;

const strandedIn = (
  rows: readonly Checkpoint[],
  declared: ReadonlySet<string>,
): readonly StrandedReadModel[] => {
  const tables = new Set([...declared].map(tableOf));
  const byTable = new Map<string, Map<string, number[]>>();
  for (const { subscriber, position } of rows) {
    const name = subscriber.startsWith(PROJECTION_PREFIX)
      ? subscriber.slice(PROJECTION_PREFIX.length)
      : rebuildProgressOf(subscriber);
    if (name === null || tables.has(tableOf(name))) continue;
    const names = byTable.get(tableOf(name)) ?? new Map<string, number[]>();
    byTable.set(tableOf(name), names);
    names.set(name, [...(names.get(name) ?? []), ...(position > 0 ? [position] : [])]);
  }
  return [...byTable.values()].map((names) => {
    // The spelling in use last is the furthest: the others stopped where they were left.
    const [first] = [...names]
      .map(([name, held]) => ({ name, position: held.length === 0 ? null : Math.min(...held) }))
      .sort((left, right) => (right.position ?? 0) - (left.position ?? 0));
    return {
      ...(first as Pick<StrandedReadModel, "name" | "position">),
      names: [...names.keys()],
      standing: JSON.stringify([...names]),
    };
  });
};

// Every row of the read model but its rebuilds' generation, which must only grow. It is raised, so
// a rebuild under way elsewhere stops instead of writing to a table that is gone.
const forgetRows = async (store: CheckpointStore, name: string): Promise<void> => {
  const subscriber = projectionSubscriberName(name);
  const { generation, progress } = rebuildFencing(name);
  const rows = new Set([
    subscriber,
    streamMarkOf(subscriber),
    behindMarkOf(subscriber),
    redactedFromMark(name),
    tableMark(name),
    openedMark(name),
    unsourcedMark(name),
    startedMark(name),
    earlyMark(name),
    resealedMark(name),
    givenKnownMark(name),
    shadowGivenKnownMark(name),
    settledMark(name),
    epochMark(name),
  ]);
  const prefixes = [
    progress,
    sealedFromPrefix(name),
    startedSealedPrefix(name),
    sourcedPrefix(name),
    givenPrefix(name),
    shadowGivenPrefix(name),
  ];
  for (const { subscriber: row } of await store.list()) {
    if (rows.has(row) || prefixes.some((prefix) => row.startsWith(prefix))) await store.remove(row);
  }
  await store.set(generation, (await store.get(generation)) + 1);
};

interface IsOfStreamArgs {
  readonly events: Pick<EventStore, "readAll">;
  readonly database: StrandedDatabase;
  readonly rows: readonly Checkpoint[];
  readonly name: string;
}

// Whether the table was projected from this stream. Another app may keep its read models in the
// same database, and one of read models may have stayed as it was when the stream went back to a
// copy: a checkpoint that names no event of this stream is not this app's to judge. The stream's
// own database names an event only beside what an app whose stream is elsewhere projected.
const isOfStream = async ({ events, database, rows, name }: IsOfStreamArgs): Promise<boolean> => {
  const subscriber = projectionSubscriberName(name);
  const mark = rowOf(rows, streamMarkOf(subscriber));
  if (mark === undefined) return database.stream;
  const position = rowOf(rows, subscriber) ?? 0;
  if (position === 0) return false;
  const [event] = await events.readAll({ afterPosition: position - 1, limit: 1 });
  return event?.position === position && eventMark(event.id) === mark;
};

export interface OpenDeclaredTablesArgs {
  readonly databases: readonly StrandedDatabase[];
  readonly readModels: readonly Pick<ReadModelRuntime, "name" | "layout">[];
  readonly logger: Logger;
}

export interface OpenDeclaredTablesFunction {
  (args: OpenDeclaredTablesArgs): Promise<void>;
}

const openAgain = async (
  { adapter }: StrandedDatabase,
  { name, layout }: Pick<ReadModelRuntime, "name" | "layout">,
  logger: Logger,
): Promise<void> => {
  const storage = await adapter.createReadModel({ name, fields: layout.stored, logger });
  await storage.close();
};

/**
 * Opens again every table of a declared read model that other code dropped, leaving its claim: for
 * the settlement of a forgotten tenant, whose fence lets no claim be withdrawn. The code that
 * forgot it drops at once what it does not declare. One that does not open is logged.
 */
export const openDroppedTables: OpenDeclaredTablesFunction = async ({
  databases,
  readModels,
  logger,
}) => {
  for (const database of databases) {
    const rows = await database.checkpoints.list();
    for (const readModel of readModels) {
      if (!database.declared.has(readModel.name)) continue;
      if (rowOf(rows, claimOf(readModel.name)) !== DROPPED) continue;
      await openAgain(database, readModel, logger).catch((error: unknown) => {
        logger.error("the table other code dropped could not be opened again", {
          readModel: readModel.name,
          error,
        });
      });
    }
  }
};

const keepDatabase = async (
  database: StrandedDatabase,
  { readModels, logger }: Omit<OpenDeclaredTablesArgs, "databases">,
): Promise<void> => {
  const { checkpoints, declared } = database;
  const rows = await checkpoints.list();
  for (const readModel of readModels) {
    const claim = claimOf(readModel.name);
    if (!declared.has(readModel.name) || rowOf(rows, claim) === undefined) continue;
    await checkpoints.remove(claim);
    try {
      await openAgain(database, readModel, logger);
    } catch (error) {
      // So the next try finds it.
      await checkpoints.compareAndSet(claim, 0, DROPPED);
      throw error;
    }
  }
};

/**
 * Withdraws what other code claimed of the tables of the declared read models, once they are open.
 * A drop under way holds the claim's row, so removing it waits for that drop to end: the table is
 * opened again, in case it went. A database that fails holds back no other, and rejects at the end.
 */
export const keepDeclaredReadModels: OpenDeclaredTablesFunction = async ({
  databases,
  ...args
}) => {
  const failures: unknown[] = [];
  for (const database of databases) {
    await keepDatabase(database, args).catch((error: unknown) => failures.push(error));
  }
  if (failures.length > 0) throw failures[0];
};

export interface DropStrandedReadModelsArgs {
  readonly databases: readonly StrandedDatabase[];
  readonly readModels: readonly Pick<ReadModelRuntime, "name" | "storage" | "layout">[];
  readonly events: Pick<EventStore, "readAll">;
  readonly logger: Logger;
}

export interface DropStrandedReadModelsFunction {
  (args: DropStrandedReadModelsArgs): Promise<void>;
}

/**
 * Drops every table of a read model this code does not declare, whatever it holds: what the
 * forgetting of the tenant leaves nothing of. Runs once every fence is raised, so nothing moves.
 * One that cannot be dropped, as when a foreign key of the app's own holds it, is logged and left:
 * the tenant is forgotten all the same.
 */
export const dropStrandedReadModels: DropStrandedReadModelsFunction = async ({
  databases,
  readModels,
  events,
  logger,
}) => {
  const elsewhere = new Map(readModels.map(({ name, storage }) => [name, storage]));
  for (const database of databases) {
    const { adapter, checkpoints, declared } = database;
    const listed = await checkpoints.list();
    for (const { name, names } of strandedIn(listed, declared)) {
      const rows = await checkpoints.list();
      // Two adapters may open one database: the same checkpoints say it is the table in use.
      const used = await elsewhere.get(name)?.checkpointStore.list();
      if (used !== undefined && JSON.stringify(used) === JSON.stringify(rows)) continue;
      if (!(await isOfStream({ events, database, rows, name }))) {
        logger.warn(
          "table of a read model no longer declared left: nothing says it is of this tenant. Drop it by hand if it is",
          { readModel: name },
        );
        continue;
      }
      try {
        await adapter.dropReadModel({
          name,
          subscriber: projectionSubscriberName(name),
          forgotten: true,
          decide: async (store) => {
            for (const each of names) await forgetRows(store, each);
            await store.set(claimOf(name), DROPPED);
            return true;
          },
        });
        logger.info("table of a read model no longer declared dropped", { readModel: name });
      } catch (error) {
        logger.error(
          "the table of a read model no longer declared could not be dropped, and keeps what it holds of the forgotten tenant",
          { readModel: name, error },
        );
      }
    }
  }
};

/**
 * The tables of read models the app no longer declares, renamed, deleted or moved to another
 * database: no forgetting reaches them, and nothing says any more which of their columns are
 * personal. One that a forgetting or a redaction did not reach is dropped whole.
 */
export interface StrandedReadModels {
  /**
   * Drops those due, and resolves how many, one more while the stream is not read through. Never
   * rejects: what fails is logged and tried again.
   */
  sweep(now: Date): Promise<number>;
  /**
   * Withdraws what other code claimed of the read models this code declares, every
   * `KEEP_EVERY_MS`, and opens again a table dropped meanwhile. Every instance that runs calls it,
   * with a worker or without. Never rejects.
   */
  keep(now: Date): Promise<void>;
  /**
   * When the next is due: at once while a table stands that no sweep of this instance has seen, or
   * a forgetting or a redaction came since the last one.
   */
  nextDueAt(now: Date): Promise<Date | null>;
  /**
   * Forgets what this instance knew and starts every claim's grace over: after the database went
   * back to a copy, which may bring an old claim back, and while the tenant is frozen, when no
   * instance withdraws any.
   */
  startOver(): void;
}

export interface CreateStrandedReadModelsArgs extends DropStrandedReadModelsArgs {
  readonly events: Pick<EventStore, "readAll" | "lastPosition">;
  // The stream's.
  readonly checkpoints: CheckpointStore;
  readonly batchSize: number;
}

export interface CreateStrandedReadModelsFunction {
  (args: CreateStrandedReadModelsArgs): StrandedReadModels;
}

interface Scan {
  readonly through: number;
  // The first forgetting or redaction past the position scanned from.
  readonly erasure: StoredEvent | null;
  readonly whole: boolean;
}

export const createStrandedReadModels: CreateStrandedReadModelsFunction = ({
  databases,
  readModels,
  events,
  checkpoints,
  batchSize,
  logger,
}) => {
  const declaredAnywhere = new Set(readModels.map(({ name }) => name));
  const scans = new Map<number, Scan>();
  let head: number | null = null;
  let due: number | null = null;
  // Whether any table stood stranded when last looked; `null` before.
  let standing: boolean | null = null;
  // How far the events since the last sweep were read for a forgetting or a redaction.
  let peeked = 0;
  let kept = Number.NEGATIVE_INFINITY;
  // Where each table stood when this instance claimed it: one that moved since is in use.
  const claimedAt = new Map<string, string>();
  // Tables left because nothing says they are of this stream, each told once.
  const told = new Set<string>();
  // A claim from before `startOver` says nothing of who runs now: it is made anew. `null` until the
  // first sweep after it.
  let claimsFrom: number | null = Number.NEGATIVE_INFINITY;

  const dueBy = (at: number): void => {
    due = due === null ? at : Math.min(due, at);
  };

  const unchecked = (now: number, error: unknown): void => {
    dueBy(now + LEASE_MS);
    logger.error("the tables of read models no longer declared could not be checked", { error });
  };

  const scan = async (from: number): Promise<Scan> => {
    const row = `${SCANNED_PREFIX}${from}`;
    const known = scans.get(from);
    if (known !== undefined && known.erasure !== null) return known;
    let through = known?.through ?? Math.max(from, await checkpoints.get(row));
    for (let batch = 0; batch < SCAN_BATCHES; batch += 1) {
      const read = await events.readAll({ afterPosition: through, limit: batchSize });
      const erasure = read.find((event) => isForgetting(event) || isRedaction(event)) ?? null;
      through = erasure?.position ?? read.at(-1)?.position ?? through;
      if (erasure !== null || read.length < batchSize) {
        const found = { through, erasure, whole: true };
        scans.set(from, found);
        return found;
      }
      // Of whole batches alone, so a stream that grows an event at a time is not written to.
      await checkpoints.set(row, through);
    }
    const partial = { through, erasure: null, whole: false };
    scans.set(from, partial);
    return partial;
  };

  const drop = async (
    { adapter, declared, stream }: StrandedDatabase,
    { name, names, standing: seen }: StrandedReadModel,
    erasure: StoredEvent,
    claimed: number,
  ): Promise<boolean> => {
    const subscriber = projectionSubscriberName(name);
    // How far it reached is kept with the stream. Behind it, code that declares the read model
    // would take the whole database for a copy put back. Before the drop, after which no sweep
    // would find it; while the table stays, code that projects it writes it again.
    if (!stream && !declaredAnywhere.has(name)) await checkpoints.remove(reachedOf(subscriber));
    const dropped = await adapter.dropReadModel({
      name,
      subscriber,
      decide: async (store) => {
        // Written and not only read, so code that withdraws it now waits for the drop.
        if (!(await store.compareAndSet(claimOf(name), claimed, DROPPED))) return false;
        const now = strandedIn(await store.list(), declared).find((each) => each.name === name);
        if (now?.standing !== seen) return false;
        for (const each of names) await forgetRows(store, each);
        return true;
      },
    });
    if (dropped) {
      logger.info(
        "table of a read model no longer declared dropped: a forgetting or a correction did not reach it",
        { readModel: name, position: erasure.position },
      );
    }
    return dropped;
  };

  // One that fails leaves the rest to be dropped, and is tried again.
  const dropLogged = async (
    database: StrandedDatabase,
    readModel: StrandedReadModel,
    erasure: StoredEvent,
    claimed: number,
    now: number,
  ): Promise<boolean> => {
    try {
      const dropped = await drop(database, readModel, erasure, claimed);
      // Its code withdrew the claim or projected it on just now, and may stop next.
      if (!dropped) dueBy(now + LEASE_MS);
      return dropped;
    } catch (error) {
      // Not sooner: what holds it, as a foreign key of the app's own, may hold it for good, and a
      // host that sleeps would wake for nothing else.
      dueBy(now + STRANDED_GRACE_MS);
      logger.error("the table of a read model no longer declared could not be dropped", {
        readModel: readModel.name,
        error,
      });
      return false;
    }
  };

  const sweepDatabase = async (
    database: StrandedDatabase,
    now: number,
    since: number,
    scanned: Set<number>,
  ): Promise<number> => {
    let done = 0;
    const rows = await database.checkpoints.list();
    for (const readModel of strandedIn(rows, database.declared)) {
      const { name, position, standing: seen } = readModel;
      if (position === null) continue;
      if (!(await isOfStream({ events, database, rows, name }))) {
        if (!told.has(name)) {
          logger.warn(
            "table of a read model this code does not declare left: nothing says it was projected from this stream. If no other app keeps it, drop it by hand: no forgetting reaches it",
            { readModel: name },
          );
        }
        told.add(name);
        continue;
      }
      standing = true;
      scanned.add(position);
      const { erasure, whole } = await scan(position);
      if (!whole) {
        dueBy(now);
        done = Math.max(done, 1);
      }
      const claim = claimOf(name);
      const held = rowOf(rows, claim);
      if (erasure === null) {
        if (held !== undefined) await database.checkpoints.remove(claim);
        continue;
      }
      const moved = (claimedAt.get(claim) ?? seen) !== seen;
      const stands = held !== undefined && held !== DROPPED && held >= since && !moved;
      claimedAt.set(claim, seen);
      const claimed = stands ? held : now;
      if (!stands) await database.checkpoints.compareAndSet(claim, held ?? 0, now);
      const at = Math.max(Date.parse(erasure.timestamp), claimed) + STRANDED_GRACE_MS;
      if (at > now) {
        dueBy(at);
        continue;
      }
      if (await dropLogged(database, readModel, erasure, claimed, now)) done += 1;
    }
    return done;
  };

  // Read here and not left to the next sweep: a host that sleeps wakes only for what is due.
  const erasedSince = async (swept: number): Promise<boolean> => {
    const read = await events.readAll({
      afterPosition: Math.max(swept, peeked),
      limit: batchSize,
    });
    if (read.length === batchSize || read.some((each) => isForgetting(each) || isRedaction(each))) {
      return true;
    }
    peeked = read.at(-1)?.position ?? peeked;
    return false;
  };

  // The rows of positions no table stands at any more.
  const removeScanned = async (scanned: ReadonlySet<number>): Promise<void> => {
    for (const { subscriber } of await checkpoints.list()) {
      if (!subscriber.startsWith(SCANNED_PREFIX)) continue;
      if (!scanned.has(Number(subscriber.slice(SCANNED_PREFIX.length)))) {
        await checkpoints.remove(subscriber);
      }
    }
    for (const position of scans.keys()) if (!scanned.has(position)) scans.delete(position);
  };

  return {
    sweep: async (now) => {
      const at = now.getTime();
      try {
        const last = await events.lastPosition();
        if (last === head && (due === null || due > at)) return 0;
        due = null;
        standing = false;
        const since = claimsFrom ?? at;
        claimsFrom = since;
        const scanned = new Set<number>();
        let done = 0;
        let whole = true;
        for (const database of databases) {
          try {
            done += await sweepDatabase(database, at, since, scanned);
          } catch (error) {
            whole = false;
            unchecked(at, error);
          }
        }
        if (whole && (head === null || scans.size > 0)) await removeScanned(scanned);
        head = last;
        return done;
      } catch (error) {
        unchecked(at, error);
        return 0;
      }
    },
    keep: async (now) => {
      const at = now.getTime();
      if (readModels.length === 0 || at - kept < KEEP_EVERY_MS) return;
      try {
        await keepDeclaredReadModels({ databases, readModels, logger });
        kept = at;
      } catch (error) {
        logger.error("what other code claimed of the read models could not be withdrawn", {
          error,
        });
      }
    },
    nextDueAt: async (now) => {
      const known = due === null ? null : new Date(due);
      try {
        if (standing === null) {
          const listed = await Promise.all(
            databases.map(async ({ checkpoints: rows, declared }) =>
              strandedIn(await rows.list(), declared),
            ),
          );
          standing = listed.some((each) => each.some(({ position }) => position !== null));
        }
        if (!standing || known !== null) return known;
        return head === null || (await erasedSince(head)) ? now : null;
      } catch (error) {
        logger.error("the tables of read models no longer declared could not be checked", {
          error,
        });
        return known ?? new Date(now.getTime() + LEASE_MS);
      }
    },
    startOver: () => {
      scans.clear();
      claimedAt.clear();
      standing = null;
      peeked = 0;
      kept = Number.NEGATIVE_INFINITY;
      claimsFrom = null;
      head = null;
      due = null;
    },
  };
};
