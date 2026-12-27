import type { DurationInput } from "../contracts/duration.ts";
import type { EmptyPayload } from "./payload.ts";
import type { ForgetOptions, RestrictionBasis } from "./personal-data.ts";

/**
 * The shape of a policy module. `on` overrides the event type derived from the file name and may
 * list several events. `delay` runs the handler that long after the event was stored instead of
 * as soon as it is read. `restricted` names the basis of article 18(2) the policy processes
 * restricted data on: without it, a run on an event that names a person restricted as a whole, or
 * opens data a restriction covers, waits as a dead letter until the restriction is lifted; with
 * it, the run goes ahead, its commands carry the basis as `processRestricted`, and the access log
 * records it.
 */
export interface PolicyModule {
  readonly handler: (args: never) => unknown;
  readonly on?: string | readonly string[];
  readonly delay?: DurationInput;
  readonly restricted?: RestrictionBasis;
}

export interface PolicyEntry {
  readonly module: PolicyModule;
  // The aggregate whose events it reacts to, when that is not the one it lives in
  // (`policies/<aggregate>/...`).
  readonly source?: string;
  // With `source`, its key within that folder, which the registry's key prefixes with the source's
  // name: what keys its runs is built from it and the source's identity, which a rename keeps.
  readonly key?: string;
}

/**
 * Arguments of a policy `handler`: the event that triggered it, the typed commands facade and the
 * aggregate's ports, spread at the top level.
 */
export type PolicyHandlerArgs<Event, Commands, Ports extends object = EmptyPayload> = {
  readonly event: Event;
  readonly commands: Commands;
  /**
   * A key to hand the providers this handler calls, so a retry does not repeat an effect: the
   * same on every automatic retry for this event, new when an operator retries a dead letter.
   */
  readonly idempotencyKey: string;
  /**
   * Aborted when the handler runs out of time or its run fails: pass it to what the handler calls
   * outside (`fetch(url, { signal })`) so it stops. Its commands still running stop too, and
   * those dispatched after that are refused, both with `REACTION_ABANDONED`.
   */
  readonly signal: AbortSignal;
  /**
   * Forgets a person, as `forget` on the app does, with the commands of this run: when its
   * attempt commits, in the same transaction, once however often the attempt runs. Resolves
   * before that commit; rejects with `ValidationError` an empty id.
   *
   * While a restriction the person asked for covers what it would forget, it rejects with
   * `ProcessingRestrictedError` and the run fails, even if the handler catches it: its dead letter
   * is retried once the restriction is lifted. A policy that exports `restricted` with a basis of
   * article 18(2), any but `erasure-exemption`, forgets all the same.
   *
   * With a forget ledger, its intention goes to the ledger just before the run's transaction opens,
   * so a run whose transaction then fails is forgotten by the next reconciliation, unless the person
   * was restricted since; a ledger that does not take it fails the run.
   */
  readonly forget: ReactionForgetFunction;
} & Readonly<Ports>;

/**
 * `forget` in the arguments of a policy or process handler, which takes the options a client's
 * `forget` takes.
 */
export interface ReactionForgetFunction {
  (personId: string, options?: ForgetOptions): Promise<void>;
}
