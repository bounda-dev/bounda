import { TenantForgottenError, TenantFrozenError } from "../../contracts/errors.ts";

/**
 * Whether a database takes the writes of its tenant: `open`, `frozen` by `freezeTenant` until
 * `unfreezeTenant`, or `forgotten` by `forgetTenant`, for good.
 */
export type TenantFenceState = "open" | "frozen" | "forgotten";

/**
 * The fence a database holds: its state, and, unless it is open, whose tenant it fences and since
 * when, as an ISO timestamp. `token` is the one the set that wrote it gave, a value no other set
 * gives, which a set with `expected` compares: absent from a fence set without one.
 */
export type TenantFence =
  | { readonly state: "open"; readonly token?: string }
  | {
      readonly state: "frozen" | "forgotten";
      readonly tenant: string;
      readonly since: string;
      readonly token?: string;
    };

/**
 * What a `set` of a fence checks first.
 */
export interface TenantFenceSetOptions {
  /**
   * The fence as it must stand for the set to change it, `token` included: one that stands
   * otherwise, another call having changed it since it was read, is left as it is.
   */
  readonly expected?: TenantFence;
}

/**
 * The fence of one database, which every write to it checks in its own transaction, so a write
 * from any instance, however stale what it knows of the tenant, either commits before the fence is
 * raised or is refused after: with `TenantFrozenError` under `frozen`, `TenantForgottenError` under
 * `forgotten`, and nothing of it kept. Reads go through whatever it says.
 */
export interface TenantFenceStore {
  /**
   * The fence as the database holds it now: `open` for one never fenced.
   */
  read(): Promise<TenantFence>;
  /**
   * Raises or lowers the fence once every write under way has committed or rolled back, and
   * resolves to the fence as it then stands, as `nextFence` says: `forgotten` is final, nothing set
   * over it changes it, and a state set again keeps the fence as it stands, its first `since`
   * included. With `expected`, compared and set in one atomic step: `fence` as it is, only while
   * the fence stands as `expected`.
   */
  set(fence: TenantFence, options?: TenantFenceSetOptions): Promise<TenantFence>;
}

export interface FenceErrorFunction {
  (
    fence: Exclude<TenantFence, { readonly state: "open" }>,
  ): TenantFrozenError | TenantForgottenError;
}

/**
 * What a write a fence refuses rejects with.
 */
export const fenceError: FenceErrorFunction = (fence) =>
  fence.state === "frozen"
    ? new TenantFrozenError(fence.tenant, fence.since)
    : new TenantForgottenError(fence.tenant, fence.since);

export interface NextFenceFunction {
  (current: TenantFence, asked: TenantFence, options?: TenantFenceSetOptions): TenantFence;
}

export interface SameFenceFunction {
  (one: TenantFence, other: TenantFence): boolean;
}

export const sameFence: SameFenceFunction = (one, other) =>
  one.state === other.state &&
  one.token === other.token &&
  (one.state === "open" ||
    (other.state !== "open" && one.tenant === other.tenant && one.since === other.since));

/**
 * The fence `set` leaves: `current` once `forgotten`; with `expected`, `asked` while `current`
 * stands as `expected`, `token` included, and `current` otherwise; without, `current` when it
 * holds the state asked for, and `asked` otherwise.
 */
export const nextFence: NextFenceFunction = (current, asked, { expected } = {}) => {
  if (current.state === "forgotten") return current;
  if (expected !== undefined) return sameFence(current, expected) ? asked : current;
  if (current.state === asked.state) return current;
  return asked;
};

export interface IsFenceErrorFunction {
  (error: unknown): error is TenantFrozenError | TenantForgottenError;
}

/**
 * Whether a write failed on a fence: the tenant is frozen or forgotten, nothing else went wrong.
 */
export const isFenceError: IsFenceErrorFunction = (
  error,
): error is TenantFrozenError | TenantForgottenError =>
  error instanceof TenantFrozenError || error instanceof TenantForgottenError;
