export type ClaimStatus = "pending" | "succeeded" | "failed";

export interface ClaimArgs {
  readonly handler: string;
  readonly eventId: string;
  /**
   * The kernel clock's time, which leases are measured against.
   */
  readonly now: Date;
  /**
   * How long a `pending` claim stays owned; an older one was abandoned by a crashed instance and
   * can be claimed again.
   */
  readonly leaseMs: number;
}

export interface ClaimKey {
  readonly handler: string;
  readonly eventId: string;
}

/**
 * What settles a claim: its key and, when the settling must belong to one claim, that claim's id
 * as `tryClaim` handed it out. With it, a claim that has since been handed out again is not
 * settled: the call rejects with `ClaimLostError`.
 */
export interface SettleClaimArgs extends ClaimKey {
  readonly claimId?: string | undefined;
}

export interface FailClaimArgs extends SettleClaimArgs {
  readonly error: string;
}

export interface ReleaseClaimArgs extends ClaimKey {
  /**
   * The id of the claim released, as `tryClaim` handed it out.
   */
  readonly claimId: string;
  readonly error: string;
}

export interface RenewClaimArgs extends ClaimKey {
  readonly claimId: string;
  /**
   * The kernel clock's time, which the lease then counts from.
   */
  readonly now: Date;
}

export interface ClaimRecord extends ClaimKey {
  readonly status: ClaimStatus;
  readonly attempts: number;
  readonly claimedAt: string;
  /**
   * The id of the last claim handed out, as `tryClaim` returned it.
   */
  readonly claimId?: string;
  readonly lastError?: string;
}

/**
 * Gives at-least-once delivery its idempotency: a policy or process handler runs for an event only
 * once the runner claims `(handler, eventId)`. `tryClaim` must be atomic: of two racing
 * claimers exactly one gets `true`. A `succeeded` claim is never handed out again, a `failed` one
 * is, a `pending` one only once its lease expires. Claiming again counts an attempt and keeps
 * `lastError`; `release` takes back the attempt a claim counted.
 */
export interface InboxLedger {
  /**
   * The id of the claim when it was won, new on every claim; `null` when someone else holds it.
   */
  tryClaim(args: ClaimArgs): Promise<string | null>;
  complete(args: SettleClaimArgs): Promise<void>;
  fail(args: FailClaimArgs): Promise<void>;
  /**
   * Settles the claim as `fail` does, with `error` its last error, but takes back the attempt
   * claiming it counted: for an attempt that could not run, as one that met an event newer code
   * wrote. Rejects with `ClaimLostError` when the key does not hold `claimId`.
   */
  release(args: ReleaseClaimArgs): Promise<void>;
  /**
   * Restarts the claim's lease at `now`, for a runner about to run the handler again after a
   * conflict; nothing else of the claim changes. Rejects with `ClaimLostError` when the key does
   * not hold `claimId`: the claim was handed out again, or never was.
   */
  renew(args: RenewClaimArgs): Promise<void>;
  get(key: ClaimKey): Promise<ClaimRecord | null>;
}
