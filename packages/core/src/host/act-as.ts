import type { BoundaClient } from "../kernel/app.ts";
import type { HostRejectionReason } from "../modules/audit.ts";
import type { Registry } from "../modules/registry.ts";

export interface ActAsArgs<R extends Registry> {
  readonly client: BoundaClient<R>;
  /**
   * Names who makes the request, `undefined` for nobody. Left out, it is nobody.
   */
  readonly actor: (() => string | undefined | Promise<string | undefined>) | undefined;
  /**
   * Records the refusal in the host log, as `hostLogOf` does.
   */
  readonly refuse: (
    reason: Extract<HostRejectionReason, "actor-unresolved" | "actor-invalid">,
  ) => Promise<void>;
}

export interface ActAsFunction {
  <R extends Registry>(args: ActAsArgs<R>): Promise<BoundaClient<R>>;
}

/**
 * The client a request is served with: `client` acting as who `actor` names, or `client` itself
 * for nobody. An `actor` that throws, as one that redirects to sign in does, refuses the request,
 * and so does one that names what `as` does not take: `refuse` is awaited, then it rejects with
 * what was thrown.
 */
export const actAs: ActAsFunction = async ({ client, actor, refuse }) => {
  let id: string | undefined;
  try {
    id = await actor?.();
  } catch (error) {
    await refuse("actor-unresolved");
    throw error;
  }
  if (id === undefined) return client;
  try {
    return client.as(id);
  } catch (error) {
    await refuse("actor-invalid");
    throw error;
  }
};
