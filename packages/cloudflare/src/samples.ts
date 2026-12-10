import type { CaptureStoredSamplesOptions } from "@bounda-dev/core";
import { unwrap } from "./outcome.ts";

/**
 * What `captureStoredSamples` calls on a Bounda object's stub. Structural on purpose, as
 * `BoundaStub` is: a stub from `env.STORE.get(id)` fits.
 */
export interface SamplesStub {
  captureStoredSamples(options?: CaptureStoredSamplesOptions): PromiseLike<unknown>;
}

export interface CaptureStoredSamplesFunction {
  (stub: SamplesStub, options?: CaptureStoredSamplesOptions): Promise<string>;
}

/**
 * Captures redacted samples of what a Bounda object's store holds, as `bounda samples capture`
 * does for a store Node opens, and resolves to the text of the same samples file: commit it and
 * check it with `checkStoredSamples` from `@bounda-dev/core/testing`. Call it from a route of your
 * own Worker behind your own authentication, never a public one:
 *
 * ```ts
 * const samples = await captureStoredSamples(tenantStub({ config, env, tenant }), { perVersion: 5 });
 * return new Response(samples, { headers: { "content-type": "application/json" } });
 * ```
 *
 * Rejects with the object's refusal, as `connect` does: `VALIDATION_FAILED` for a `perVersion`
 * that is not a positive whole number.
 */
export const captureStoredSamples: CaptureStoredSamplesFunction = (stub, options) =>
  unwrap<string>(stub.captureStoredSamples(options));
