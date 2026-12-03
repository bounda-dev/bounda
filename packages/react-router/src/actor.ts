import type { BoundaClient, Registry } from "@bounda-dev/core";
import type { MiddlewareFunction } from "react-router";

/**
 * What a middleware receives: the request, its route's params and its context.
 */
export type RequestArgs = Parameters<MiddlewareFunction>[0];

/**
 * Names who makes a request: the id of the signed-in user, or of the service calling, read from
 * the session or from what an earlier middleware put in the context; `undefined` for nobody.
 * The client in `context.get(bounda)` then acts as it (`BoundaClient.as`), so every command the
 * request dispatches, and every event those write, records who acted. Never a name or an email:
 * events keep it in the clear and are never deleted. Called once per request, before its loaders
 * and actions run.
 */
export interface ActorFunction {
  (args: RequestArgs): string | undefined | Promise<string | undefined>;
}

export interface ActAsFunction {
  <R extends Registry>(
    client: BoundaClient<R>,
    actor: ActorFunction | undefined,
    args: RequestArgs,
    refuse: (reason: "actor-unresolved" | "actor-invalid") => Promise<void>,
  ): Promise<BoundaClient<R>>;
}

// An actor function that throws refuses the request, as one does that redirects to sign in; one
// that names what `as` refuses, too. Each is recorded in the host log before it goes on.
export const actAs: ActAsFunction = async (client, actor, args, refuse) => {
  let id: string | undefined;
  try {
    id = await actor?.(args);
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
