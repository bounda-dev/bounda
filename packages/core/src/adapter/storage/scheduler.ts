import type { NewCommand } from "../../contracts/command.ts";
import type { CausationContext } from "../../contracts/metadata.ts";
import type { KeyedPerson, ListByPersonArgs, ScanArgs } from "./personal-key-store.ts";

/**
 * A command waiting for its time. `dedupeKey` identifies the entry: scheduling the same key
 * again replaces it. `persons` names the people whose personal fields the payload holds sealed,
 * with the key each is sealed under; absent when it holds none.
 */
export interface ScheduledCommand {
  readonly dedupeKey: string;
  readonly command: NewCommand;
  readonly executeAt: string;
  /**
   * When the entry's command was scheduled, as it holds it now: what a forgetting is compared
   * with to tell whether the payload was written before it, without opening the payload. Absent
   * for an entry stored before Bounda recorded it.
   */
  readonly scheduledAt?: string;
  /**
   * The schema version of the command's payload, which its upcasts bring to the current one when
   * it runs: 1 for an entry stored before Bounda recorded it.
   */
  readonly schemaVersion: number;
  readonly context: CausationContext;
  readonly attempts: number;
  readonly persons?: readonly KeyedPerson[];
}

/**
 * Who holds a claimed command and which version of it they hold. `claimId` is new on every claim;
 * `revision` grows each time the key is scheduled again with something different. `complete`,
 * `fail` and `defer` act only while both still match, so a worker finishing a command that was
 * rescheduled meanwhile cannot undo the newer version, and they reject with
 * `ScheduledClaimLostError` once the key no longer holds `claimId`, so a run whose lease another
 * worker took over writes nothing.
 */
export interface ScheduledClaim {
  readonly dedupeKey: string;
  readonly revision: number;
  readonly claimId: string;
}

/**
 * A command handed out by `claimDue`, with the claim to complete or fail it by.
 */
export interface ClaimedCommand extends ScheduledCommand, ScheduledClaim {}

export interface ScheduleArgs {
  readonly dedupeKey: string;
  readonly command: NewCommand;
  readonly executeAt: Date;
  /**
   * The kernel clock's time. Kept with the entry while the key holds this command: scheduling
   * exactly what it holds keeps the time it was first scheduled.
   */
  readonly scheduledAt: Date;
  /**
   * The schema version the payload is written in, part of the command: 1 when left out, as for
   * the runtime's own commands.
   */
  readonly schemaVersion?: number;
  readonly context: CausationContext;
  /**
   * When the key already holds this very command with this context, leave the entry as it is,
   * its time and attempts included, instead of moving it to `executeAt`: a retry that is backing
   * off stays backed off.
   */
  readonly keepTimingOfSameCommand?: boolean;
  /**
   * The people whose personal fields the payload holds sealed, for `forget` to find the command
   * by; none when left out.
   */
  readonly persons?: readonly KeyedPerson[];
}

export interface ClaimDueArgs {
  readonly now: Date;
  readonly limit: number;
  /**
   * How long a claimed command stays owned. A claim older than this is handed out again.
   */
  readonly leaseMs: number;
}

export interface FailScheduledArgs {
  readonly claim: ScheduledClaim;
  readonly error: string;
  /**
   * Without it the command is dropped: the runner has dead-lettered it.
   */
  readonly retryAt?: Date;
}

export interface DeferScheduledArgs {
  readonly claim: ScheduledClaim;
  readonly executeAt: Date;
}

export interface RenewScheduledArgs {
  readonly claim: ScheduledClaim;
  /**
   * The kernel clock's time, which the lease then counts from.
   */
  readonly now: Date;
}

export interface NextDueAtArgs {
  /**
   * The lease `claimDue` is called with: a claimed command becomes claimable again once it has
   * passed.
   */
  readonly leaseMs: number;
}

export interface ResealScheduledArgs {
  readonly dedupeKey: string;
  /**
   * The payload the command held when it was read: the entry is written only while it still
   * holds this one.
   */
  readonly from: unknown;
  readonly payload: unknown;
  readonly persons: readonly KeyedPerson[];
  /**
   * For a command rewritten in its current shape: the schema version it was read in, which the
   * entry must still hold too, and the one `payload` is written in. The entry keeps its own when
   * left out.
   */
  readonly schemaVersion?: { readonly from: number; readonly to: number };
}

export interface ListScheduledArgs {
  readonly limit?: number;
  readonly offset?: number;
}

/**
 * Claiming must be atomic: with two workers racing, each due command goes to exactly one of them.
 */
export interface Scheduler {
  /**
   * Replaces what the key held, with its attempts counted from zero again: only `fail` keeps them,
   * so a command with attempts is one waiting for its retry. A command being run keeps its claim,
   * so the new version runs once the current run ends, never beside it. Scheduling exactly what
   * the key holds changes nothing.
   */
  schedule(args: ScheduleArgs): Promise<void>;
  /**
   * Removes the key's command, claimed or not.
   */
  cancel(dedupeKey: string): Promise<void>;
  /**
   * Claims the due commands, earliest `executeAt` first, then by `dedupeKey`.
   */
  claimDue(args: ClaimDueArgs): Promise<readonly ClaimedCommand[]>;
  /**
   * The earliest moment `claimDue` could hand something out: the soonest execution time of a
   * command nobody holds, or the end of the oldest lease; `null` when nothing is scheduled. For a
   * host without a polling loop, such as a Durable Object, to arm its alarm.
   */
  nextDueAt(args: NextDueAtArgs): Promise<Date | null>;
  /**
   * Removes a command that ran. If it was rescheduled meanwhile, the claim is released instead and
   * the new version stays. Rejects with `ScheduledClaimLostError` when the key no longer holds
   * this claim: another worker claimed it, or it was cancelled.
   */
  complete(claim: ScheduledClaim): Promise<void>;
  /**
   * Reschedules a command that failed, or drops it without `retryAt`, under the same rules as
   * `complete`.
   */
  fail(args: FailScheduledArgs): Promise<void>;
  /**
   * Hands a claimed command back to run again at `executeAt` without counting an attempt: for
   * work that was not ready yet rather than work that failed. Same rules as `complete`.
   */
  defer(args: DeferScheduledArgs): Promise<void>;
  /**
   * Restarts the claim's lease at `now`, for a worker about to run the command again after a
   * conflict; nothing else of the entry changes. Rejects with `ScheduledClaimLostError` when the key
   * no longer holds this claim, so the run does not start again.
   */
  renew(args: RenewScheduledArgs): Promise<void>;
  /**
   * Replaces the payload and `persons` of the command under `dedupeKey`, and its schema version
   * when `schemaVersion` is given, only while its payload is still `from`, and keeps the rest of
   * the entry, its time, attempts, revision and claim included: the same command with its personal
   * fields sealed, which a claim taken before it still completes. Only the runtime calls it, for
   * commands stored before their schema marked those fields.
   */
  reseal(args: ResealScheduledArgs): Promise<void>;
  /**
   * Every command, earliest `executeAt` first, then by `dedupeKey`.
   */
  list(args?: ListScheduledArgs): Promise<readonly ScheduledCommand[]>;
  /**
   * The command scheduled under `dedupeKey`, claimed or not, `null` when none is.
   */
  get(dedupeKey: string): Promise<ScheduledCommand | null>;
  /**
   * The commands whose `persons` names `person`, claimed or not, by `dedupeKey`.
   */
  listByPerson(args: ListByPersonArgs): Promise<readonly ScheduledCommand[]>;
  /**
   * Every command, claimed or not, by `dedupeKey`.
   */
  scan(args: ScanArgs): Promise<readonly ScheduledCommand[]>;
  /**
   * Removes every command whose `persons` names `person` under a key outside `keep`, or read in
   * the clear, claimed or not, and resolves to them in the order of `list`: a worker running one
   * then finds its claim lost, so what it writes, a dead letter included, is rolled back. Without
   * `keep`, every command that names them.
   */
  forget(person: string, keep?: readonly string[]): Promise<readonly ScheduledCommand[]>;
}
