import type { Storage, StorageTransaction } from "../../adapter/adapter.ts";
import { deferWrites } from "../../adapter/deferred-writes.ts";
import { createStagedEventStore } from "../../adapter/staged-event-store.ts";
import { ForgottenSinceLoadError } from "../../adapter/storage/append-checks.ts";
import type { ReadOneArgs } from "../../adapter/storage/event-store.ts";
import type { KeyedPerson } from "../../adapter/storage/personal-key-store.ts";
import { ConcurrencyError, ProcessingRestrictedError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { noteReads, refuseForgottenSince } from "../personal-data/reads.ts";
import { refuseRedactedSince } from "../personal-data/redacted-since.ts";
import {
  RedactedSinceReadError,
  refuseRedactedStates,
  type StateRead,
} from "../personal-data/redacted-states.ts";
import { metNewerCode } from "../shared/newer-code.ts";
import { asError } from "../shared/retry.ts";

/**
 * What a reaction's commands write through while its attempt runs.
 */
export type UnitStores = Pick<
  UnitOfWork,
  | "eventStore"
  | "scheduler"
  | "idempotencyStore"
  | "persons"
  | "beforeCommit"
  | "atCommit"
  | "afterCommit"
  | "read"
  | "reads"
  | "given"
  | "decidedOn"
  | "standing"
>;

// What a step before the commit reads of the store.
export type BeforeCommitStores = Pick<Storage, "personalKeys" | "acceptedDeclaration">;

/**
 * What one attempt of a reaction changes in the store, held back until `commit`: the events its
 * commands produce, staged per stream and visible to its own loads, and the writes to the other
 * stores, kept in order. `commit` writes all of it in one storage transaction, events first, or
 * nothing: a stream that moved since the unit loaded it rejects with `ConcurrencyError`; an
 * append to a stream the unit never loaded checks its version at once instead, as the store
 * would. A unit with nothing staged commits without touching the store. Reads through the unit's stores see the
 * store as it is, plus the unit's own events; `add` answers the letter as filed, whatever the
 * store holds under that id already.
 */
export interface UnitOfWork
  extends Omit<
    StorageTransaction,
    | "personalKeys"
    | "snapshotStore"
    | "recipients"
    | "checkpointStore"
    | "subscriberFailures"
    | "acceptedDeclaration"
  > {
  commit(): Promise<void>;
  /**
   * Runs `step` before the commit's transaction opens, in the order given, for what has to happen
   * outside the store first, as recording a forgetting's intention does: what it throws fails the
   * commit, and nothing is written. Never for a unit that does not commit.
   */
  beforeCommit(step: (storage: BeforeCommitStores) => Promise<void>): void;
  /**
   * Runs `write` on the commit's transaction, after the unit's events and other writes, in the
   * order given: for a write that needs what the transaction's stores answer, as forgetting a
   * person does. Never for a unit that does not commit.
   */
  atCommit(write: (transaction: StorageTransaction) => Promise<void>): void;
  /**
   * Runs `callback` once the unit has committed, once however often it commits, and waits for it;
   * never for a unit that does not. `callback` must neither throw nor reject: the commit would look
   * failed when it is done.
   */
  afterCommit(callback: () => unknown): void;
  /**
   * Records whose personal data the work read, and under which key: a failure of it is sealed
   * under no other, and a commit that stores events, commands for later or answers is refused, as on
   * a stream that moved, once one of them was forgotten since.
   */
  read(persons: readonly KeyedPerson[]): void;
  /**
   * Records the events whose personal data the work is to give a handler: a commit that stores
   * events, commands for later or answers is refused, as on a stream that moved, once a field of
   * one of them was redacted since.
   */
  given(events: readonly GivenEvent[]): void;
  /**
   * Records the state a command of the work decides on: a commit that stores events, commands for
   * later or answers is refused, as on a stream that moved, once data of someone it holds was
   * redacted since.
   */
  decidedOn(state: StateRead): void;
  /**
   * Refuses a run about to give a handler what the work read, which may be long after it was read:
   * throws `ChangedBeforeRunError`, on which `commitAttempt` runs the work again, once one of the
   * persons it read was forgotten since, or a field of an event `given` names was redacted.
   */
  standing(): Promise<void>;
  /**
   * Everything `read` recorded.
   */
  reads(): readonly KeyedPerson[];
}

// An event as it was handed out, and the stream it is stored in.
export interface GivenEvent {
  readonly event: StoredEvent;
  readonly stream: Pick<ReadOneArgs, "aggregateType" | "aggregateId">;
}

export interface CreateUnitOfWorkArgs {
  readonly storage: Storage;
}

export interface CreateUnitOfWorkFunction {
  (args: CreateUnitOfWorkArgs): UnitOfWork;
}

export const createUnitOfWork: CreateUnitOfWorkFunction = ({ storage }) => {
  const staged = createStagedEventStore(storage.eventStore);
  const { stores, flush, pending } = deferWrites(storage);
  const beforeCommit: ((storage: BeforeCommitStores) => Promise<void>)[] = [];
  const atCommit: ((transaction: StorageTransaction) => Promise<void>)[] = [];
  const committed: (() => unknown)[] = [];
  const read: KeyedPerson[] = [];
  const given: GivenEvent[] = [];
  const states: StateRead[] = [];
  // Whether it stores what its run decided besides events: a command for later, or an answer.
  let keeps = false;
  const keeping =
    <Args extends unknown[], Result>(write: (...args: Args) => Promise<Result>) =>
    (...args: Args): Promise<Result> => {
      keeps = true;
      return write(...args);
    };
  return {
    eventStore: staged,
    ...stores,
    scheduler: { ...stores.scheduler, schedule: keeping(stores.scheduler.schedule) },
    idempotencyStore: { ...stores.idempotencyStore, put: keeping(stores.idempotencyStore.put) },
    // Read as the store holds it: a restriction is never staged, as nothing a reaction writes
    // changes who is restricted.
    persons: storage.persons,
    commit: async () => {
      const batches = staged.batches();
      const reseals = staged.reseals();
      const markings = staged.markings();
      const sealings = staged.sealings();
      const lineages = staged.lineages();
      if (
        batches.length > 0 ||
        reseals.length > 0 ||
        markings.length > 0 ||
        sealings.length > 0 ||
        lineages.length > 0 ||
        pending() ||
        atCommit.length > 0
      ) {
        const standing = async ({
          personalKeys,
          eventStore,
        }: Pick<StorageTransaction, "personalKeys" | "eventStore">): Promise<void> => {
          if (batches.length === 0 && !keeps) return;
          await refuseForgottenSince({
            keys: personalKeys,
            reads: read,
            of: batches[0],
          });
          await refuseRedactedSince({ eventStore, given });
          await refuseRedactedStates({ eventStore, states });
        };
        // Before a step tells the forget ledger what a run about to be refused asked for.
        if (beforeCommit.length > 0) await standing(storage);
        for (const step of beforeCommit) await step(storage);
        await storage.transact(async (transaction) => {
          // No forgetting or redaction commits between this and what the transaction writes.
          await standing(transaction);
          for (const batch of batches) {
            await transaction.eventStore.append(batch);
          }
          if (reseals.length > 0) await transaction.eventStore.reseal(reseals);
          for (const marks of markings) await transaction.eventStore.recordMarks(marks);
          for (const sealed of sealings) await transaction.eventStore.recordSealed(sealed);
          for (const lineage of lineages) await transaction.eventStore.recordLineage(lineage);
          await flush(transaction);
          for (const write of atCommit) await write(transaction);
        });
      }
      for (const callback of committed.splice(0)) await callback();
    },
    beforeCommit: (step) => {
      beforeCommit.push(step);
    },
    atCommit: (write) => {
      atCommit.push(write);
    },
    afterCommit: (callback) => {
      committed.push(callback);
    },
    read: (persons) => {
      read.push(...persons);
    },
    given: (events) => {
      given.push(...events);
    },
    decidedOn: (state) => {
      states.push(state);
    },
    standing: async () => {
      try {
        await Promise.all([
          refuseForgottenSince({ keys: storage.personalKeys, reads: read }),
          refuseRedactedSince({ eventStore: storage.eventStore, given }),
        ]);
      } catch (error) {
        if (isOvertaken(error)) {
          throw new ChangedBeforeRunError(error);
        }
        throw error;
      }
    },
    reads: () => read,
  };
};

// Of a run whose data was forgotten or redacted since it was read.
const isOvertaken = (error: unknown): error is ConcurrencyError =>
  error instanceof ForgottenSinceLoadError || error instanceof RedactedSinceReadError;

/**
 * Thrown by `standing`: what the handler was to be given was forgotten or redacted since it was read.
 * A conflict, as the commit's refusal is, and no failure of the handler, which never ran.
 */
export class ChangedBeforeRunError extends ConcurrencyError {
  constructor({ streamId, expectedVersion, actualVersion, message }: ConcurrencyError) {
    super({ streamId, expectedVersion, actualVersion });
    this.message = message;
  }
}

/**
 * Thrown by `commitAttempt` for a commit that failed for a reason other than a conflict: the
 * store's failure, not the reaction's, so a caller can tell it from what the work threw.
 */
export class CommitFailed extends Error {
  constructor(cause: unknown) {
    super("commit failed", { cause });
    this.name = "CommitFailed";
  }
}

export interface CommitAttemptArgs {
  readonly storage: Storage;
  /**
   * How many times the work runs again, on a fresh unit, when its commit finds a stream moved.
   */
  readonly concurrencyRetries: number;
  readonly work: (unit: UnitOfWork) => Promise<void>;
  /**
   * Runs before each rerun; what it throws ends the attempt instead.
   */
  readonly beforeRerun?: (() => Promise<void>) | undefined;
}

export interface CommitAttemptFunction {
  (args: CommitAttemptArgs): Promise<void>;
}

/**
 * Runs `work` on a fresh unit of work and commits it. A commit that finds a stream moved runs the
 * work again on another fresh unit, up to `concurrencyRetries` times, then lets the
 * `ConcurrencyError` through. What the work throws carries what it read, for `readUnder`, a value
 * that is no error wrapped in a `ThrownValue` to carry it. Work refused, before its handler or at its
 * commit, because what it read was forgotten or redacted since runs again as many times, and once at
 * least. A commit refused because a person its
 * events touch was restricted meanwhile, or whose writes met what newer code wrote, throws that as
 * the work itself would have; any other failure of the commit is thrown as `CommitFailed`.
 */
export const commitAttempt: CommitAttemptFunction = async ({
  storage,
  concurrencyRetries,
  work,
  beforeRerun,
}) => {
  // Once at least, whatever the retries: given up as it was read, it never runs on what is left.
  let refusals = Math.max(concurrencyRetries, 1);
  for (let race = 0, rerun = false; ; rerun = true) {
    if (rerun) await beforeRerun?.();
    const unit = createUnitOfWork({ storage });
    try {
      await work(unit);
    } catch (thrown) {
      if (thrown instanceof ChangedBeforeRunError && refusals > 0) {
        refusals -= 1;
        continue;
      }
      const error = asError(thrown);
      noteReads(error, unit.reads());
      throw error;
    }
    try {
      await unit.commit();
      return;
    } catch (error) {
      if (error instanceof ProcessingRestrictedError || metNewerCode(error)) throw error;
      if (!(error instanceof ConcurrencyError)) throw new CommitFailed(error);
      if (isOvertaken(error)) {
        if (refusals === 0) throw error;
        refusals -= 1;
        continue;
      }
      if (race >= concurrencyRetries) throw error;
      race += 1;
    }
  }
};

/**
 * `commitAttempt` for a caller that does not tell the store's failure from the work's: a commit
 * that fails for a reason other than a conflict throws that failure as it is.
 */
export const commitWork: CommitAttemptFunction = async (args) => {
  try {
    await commitAttempt(args);
  } catch (error) {
    throw error instanceof CommitFailed ? error.cause : error;
  }
};
