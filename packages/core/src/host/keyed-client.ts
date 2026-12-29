import type { DispatchOptions } from "../contracts/command.ts";
import type { BoundaClient } from "../kernel/app.ts";
import { idempotencyKeyFor } from "../kernel/shared/idempotency-key.ts";
import type { Registry } from "../modules/registry.ts";

/**
 * The request header a host takes a request's idempotency key from.
 */
export const IDEMPOTENCY_KEY_HEADER = "Idempotency-Key";

export interface KeyedClientFunction {
  <R extends Registry>(client: BoundaClient<R>, key: string): BoundaClient<R>;
}

/**
 * The client whose commands carry a key derived from `key`, a request's, and the command's name
 * as their `idempotencyKey`, unless the caller passes one of its own, so a request that dispatches
 * two commands records each under its own key. Bound again with `as`, it keeps the key. An empty
 * key is passed on as it is, for the dispatch to refuse.
 */
export const keyedClient: KeyedClientFunction = <R extends Registry>(
  client: BoundaClient<R>,
  key: string,
): BoundaClient<R> => {
  // A proxy rather than a copy: on Cloudflare the commands are a proxy with no keys to copy.
  const commands = new Proxy(client.commands as object, {
    get: (target, name, receiver) => {
      const member: unknown = Reflect.get(target, name, receiver);
      if (typeof member !== "function") return member;
      const idempotencyKey = key === "" ? key : idempotencyKeyFor(key, String(name));
      return (payload?: unknown, options?: DispatchOptions) =>
        Reflect.apply(member, target, [
          payload,
          { ...options, idempotencyKey: options?.idempotencyKey ?? idempotencyKey },
        ]);
    },
  }) as BoundaClient<R>["commands"];
  return { ...client, commands, as: (actor) => keyedClient(client.as(actor), key) };
};
