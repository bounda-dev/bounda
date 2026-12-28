import { unwrap } from "./outcome.ts";

/**
 * What `captureReproduction` calls on a Bounda object's stub. Structural on purpose, as
 * `BoundaStub` is: a stub from `env.STORE.get(id)` fits.
 */
export interface ReproductionStub {
  captureReproduction(letterId: string): PromiseLike<unknown>;
}

export interface CaptureReproductionFunction {
  (stub: ReproductionStub, letterId: string): Promise<string>;
}

/**
 * Captures the failure of a dead letter in a Bounda object's store, with every personal value
 * replaced, as `app.captureReproduction` does, and resolves to the JSON of what it returns: save it
 * to a file, and `bounda reproduce --from <file>` writes the test that fails the same. Call it from
 * a route of your own Worker behind your own authentication, never a public one:
 *
 * ```ts
 * const failure = await captureReproduction(tenantStub({ config, env, tenant }), letterId);
 * return new Response(failure, { headers: { "content-type": "application/json" } });
 * ```
 *
 * The object runs the failed handler again, in memory and with a double of every port. Rejects with
 * the object's refusal, as `connect` does: `NOT_FOUND` when there is no such letter, and
 * `DEAD_LETTER_NOT_RETRIABLE` for a recipient's or one of an event of Bounda's own.
 */
export const captureReproduction: CaptureReproductionFunction = (stub, letterId) =>
  unwrap<string>(stub.captureReproduction(letterId));
