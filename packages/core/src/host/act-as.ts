import { checkActor } from "../contracts/metadata.ts";
import type { BoundaClient } from "../kernel/app.ts";
import type { HostRejectionReason } from "../modules/audit.ts";
import type { Registry } from "../modules/registry.ts";

export interface ActorOfRequestArgs {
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

export interface ActorOfRequestFunction {
  (args: ActorOfRequestArgs): Promise<string | undefined>;
}

/**
 * Who makes a request, as `actor` names them, for `as` to take; `undefined` for nobody. An `actor`
 * that throws, as one that redirects to sign in does, refuses the request, and so does one that
 * names what `as` does not take: `refuse` is awaited, then it rejects with what was thrown.
 */
export const actorOfRequest: ActorOfRequestFunction = async ({ actor, refuse }) => {
  let id: string | undefined;
  try {
    id = await actor?.();
  } catch (error) {
    await refuse("actor-unresolved");
    throw error;
  }
  if (id === undefined) return undefined;
  try {
    checkActor(id);
  } catch (error) {
    await refuse("actor-invalid");
    throw error;
  }
  return id;
};

export interface ActAsArgs<R extends Registry> extends ActorOfRequestArgs {
  readonly client: BoundaClient<R>;
}

export interface ActAsFunction {
  <R extends Registry>(args: ActAsArgs<R>): Promise<BoundaClient<R>>;
}

/**
 * The client a request is served with: `client` acting as who `actor` names, or `client` itself
 * for nobody. It refuses the requests `actorOfRequest` does.
 */
export const actAs: ActAsFunction = async ({ client, ...request }) => {
  const id = await actorOfRequest(request);
  return id === undefined ? client : client.as(id);
};
