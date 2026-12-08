import type { Storage } from "../../adapter/adapter.ts";
import type { Checkpoint, CheckpointStore } from "../../adapter/storage/checkpoint-store.ts";
import type { Clock } from "../../contracts/clock.ts";
import type { Registry } from "../../modules/registry.ts";
import { LEASE_MS } from "../shared/lease.ts";
import type { ReadModelRuntime, ReadModelsRuntime } from "./build-read-models.ts";
import { digest } from "./fingerprint.ts";

// Rows of the stream's checkpoints, named after what a redaction's scrub judges the code's read
// models by, so code that judges them alike shares them: `serving`, until when an instance of the
// code renewed it, in milliseconds; `scrubbed:<position>`, that they passed the redaction there.
const SERVING_PREFIX = "read-models:serving:";
const SCRUBBED_PREFIX = "read-models:scrubbed:";

// How long the row of code that no instance runs any more stays, with what its read models passed.
export const SERVING_EXPIRY_MS: number = 5 * LEASE_MS;

// How far past now this instance's row must reach for the instance to count itself as served: the
// scrub that judges the row reads it by the clock of its own instance.
const SERVED_MARGIN_MS = LEASE_MS / 4;

export interface ScrubbedReadModelsArgs {
  readonly registry: Pick<Registry, "readModels">;
  readonly readModels: Pick<ReadModelsRuntime, "byName">;
}

export interface ScrubbedReadModelsFunction {
  (args: ScrubbedReadModelsArgs): readonly ReadModelRuntime[];
}

// A read model whose view states it holds no personal data is taken at its word.
export const scrubbedReadModels: ScrubbedReadModelsFunction = ({ registry, readModels }) =>
  Object.values(readModels.byName).filter(
    ({ name }) => registry.readModels[name]?.view.holdsPersonalData !== false,
  );

export interface ServingDigestFunction {
  (readModels: readonly ReadModelRuntime[]): string | null;
}

const byCodeUnit = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

// What a scrub judges each read model by: whether it holds personal fields, and the types it
// projects. `null` for code with none to judge.
export const servingDigest: ServingDigestFunction = (readModels) => {
  if (readModels.length === 0) return null;
  const judged = readModels
    .map(({ name, layout, projectionsByEvent }) => ({
      name,
      personal: layout.personal.length > 0,
      projects: Object.entries(projectionsByEvent)
        .filter(([, projections]) => projections.length > 0)
        .map(([type]) => type)
        .sort(byCodeUnit),
    }))
    .sort((left, right) => byCodeUnit(left.name, right.name));
  return digest(JSON.stringify(judged));
};

/**
 * What this code's read models passed, as code that serves others, as in a rolling deploy, reads
 * it before it settles a redaction: a scrub waits for read models it does not know of while code
 * that serves them runs.
 */
export interface Serving {
  /**
   * Renews this code's row once half a lease is spent, on each pass of the worker, which alone
   * passes a redaction.
   */
  renew(): Promise<void>;
  passed(position: number): Promise<void>;
  /**
   * Whether code whose row is live has read models that have yet to pass the redaction at the
   * position. Code whose row lapsed is not waited for: it runs no more, unless rolled back to.
   */
  behind(position: number): Promise<boolean>;
  /**
   * Runs `record` and resolves `true` when no code is `behind` on the redaction, both in one
   * transaction. Transactions run one at a time, so code that renewed its row before is waited
   * for, and code that renews it after sees what `record` wrote.
   */
  decide(
    position: number,
    record: (checkpoints: CheckpointStore) => Promise<void>,
  ): Promise<boolean>;
  /**
   * Since when this instance renewed its row without a gap in which a scrub may have found it
   * lapsed; `null` while it is in one.
   */
  servedSince(at: number): number | null;
  // Once the redaction's scrub is settled.
  settled(position: number): Promise<void>;
  // After the database went back to a copy, whose row may be older than this instance renewed it.
  restored(): void;
}

export interface CreateServingArgs {
  readonly storage: Pick<Storage, "transact" | "checkpointStore">;
  readonly digest: string | null;
  readonly clock: Clock;
}

export interface CreateServingFunction {
  (args: CreateServingArgs): Serving;
}

const scrubbedPrefix = (position: number): string => `${SCRUBBED_PREFIX}${position}:`;

const digestOfScrubbed = (row: string): string => {
  const named = row.slice(SCRUBBED_PREFIX.length);
  return named.slice(named.indexOf(":") + 1);
};

export const createServing: CreateServingFunction = ({ storage, digest: own, clock }) => {
  const { checkpointStore } = storage;
  let renewedUntil = Number.NEGATIVE_INFINITY;
  let servedFrom: number | null = null;

  const servingOf = (listed: readonly Checkpoint[]): ReadonlyMap<string, number> =>
    new Map(
      listed
        .filter(({ subscriber }) => subscriber.startsWith(SERVING_PREFIX))
        .map(({ subscriber, position }) => [subscriber.slice(SERVING_PREFIX.length), position]),
    );

  const lapsedRows = (at: number, listed: readonly Checkpoint[]): readonly string[] => {
    const serving = servingOf(listed);
    const lapsed = (code: string): boolean => {
      const until = serving.get(code);
      return until === undefined || until + SERVING_EXPIRY_MS <= at;
    };
    return listed.flatMap(({ subscriber }) => {
      if (subscriber.startsWith(SERVING_PREFIX)) {
        return lapsed(subscriber.slice(SERVING_PREFIX.length)) ? [subscriber] : [];
      }
      return subscriber.startsWith(SCRUBBED_PREFIX) && lapsed(digestOfScrubbed(subscriber))
        ? [subscriber]
        : [];
    });
  };

  const behindIn = (listed: readonly Checkpoint[], position: number, at: number): boolean => {
    const prefix = scrubbedPrefix(position);
    const passed = new Set(
      listed
        .filter(({ subscriber }) => subscriber.startsWith(prefix))
        .map(({ subscriber }) => subscriber.slice(prefix.length)),
    );
    return [...servingOf(listed)].some(([code, until]) => until > at && !passed.has(code));
  };

  // Each in a transaction, which runs one at a time with the one that renews a row: an instance
  // of that code may have come back since `list` read it.
  const removeLapsed = async (at: number): Promise<void> => {
    if (lapsedRows(at, await checkpointStore.list()).length === 0) return;
    await storage.transact(async (transaction) => {
      for (const row of lapsedRows(at, await transaction.checkpointStore.list())) {
        await transaction.checkpointStore.remove(row);
      }
    });
  };

  return {
    renew: async () => {
      if (own === null) return;
      const at = clock.now().getTime();
      if (renewedUntil - at > LEASE_MS / 2) return;
      const until = at + LEASE_MS;
      const row = `${SERVING_PREFIX}${own}`;
      await storage.transact(async (transaction) => {
        const stored = await transaction.checkpointStore.get(row);
        // Never earlier than another instance renewed it, whose clock may run ahead.
        if (stored < until) await transaction.checkpointStore.compareAndSet(row, stored, until);
      });
      if (renewedUntil - at <= SERVED_MARGIN_MS) servedFrom = clock.now().getTime();
      renewedUntil = until;
      await removeLapsed(at);
    },
    passed: async (position) => {
      if (own === null) return;
      await checkpointStore.set(`${scrubbedPrefix(position)}${own}`, position);
    },
    behind: async (position) =>
      behindIn(await checkpointStore.list(), position, clock.now().getTime()),
    decide: (position, record) =>
      storage.transact(async (transaction) => {
        const listed = await transaction.checkpointStore.list();
        if (behindIn(listed, position, clock.now().getTime())) return false;
        await record(transaction.checkpointStore);
        return true;
      }),
    servedSince: (at) => (renewedUntil - at > SERVED_MARGIN_MS ? servedFrom : null),
    settled: async (position) => {
      const prefix = scrubbedPrefix(position);
      for (const { subscriber } of await checkpointStore.list()) {
        if (subscriber.startsWith(prefix)) await checkpointStore.remove(subscriber);
      }
    },
    restored: () => {
      renewedUntil = Number.NEGATIVE_INFINITY;
      servedFrom = null;
    },
  };
};
