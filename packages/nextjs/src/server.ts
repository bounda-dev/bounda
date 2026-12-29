import "server-only";
import type { AppRegistry, BoundaClient, Registry } from "@bounda-dev/core";
import { actAs, IDEMPOTENCY_KEY_HEADER, keyedClient } from "@bounda-dev/core/host";
import { headers } from "next/headers.js";
import { connection } from "next/server.js";
import { cache } from "react";
import { errorTextOf, refuseRequest, runningApp } from "./host.ts";
import { lazyClient } from "./lazy-client.ts";
import { withoutText } from "./without-text.ts";

export type { Failure, FailureFunction } from "./failure.ts";
export { failure } from "./failure.ts";

/**
 * Names who makes a request: the id of the signed-in user, or of the service calling, read from
 * the session; `undefined` for nobody. Every command the request dispatches, and every event those
 * write, records it (`BoundaClient.as`). Never a name or an email: events keep it in the clear and
 * are never deleted. It says who acts, not whether they may: check that in each action. Called
 * once per page rendered, and once per call in a Server Action or a route handler.
 */
export interface ActorFunction {
  (): string | undefined | Promise<string | undefined>;
}

export interface CreateBoundaOptions {
  /**
   * Who makes each request. Left out, requests act as nobody.
   */
  readonly actor?: ActorFunction | undefined;
}

export interface CreateBoundaFunction {
  <R extends Registry = AppRegistry>(options?: CreateBoundaOptions): BoundaClient<R>;
}

/**
 * The project's Bounda, for Server Components, Server Actions and route handlers: export it once,
 * from a module such as `lib/bounda.ts`, and call its commands and queries directly. Every call
 * waits for a request (`connection()`), so nothing it reads is prerendered or cached, except on a
 * route with `dynamic = "force-static"`: Next.js stores that page with what it read, personal data
 * included, and a forgetting does not reach it. It uses the app the server started, or starts it,
 * and acts as who `actor` names, or, on the client `as` returns, as who `as` was given, without
 * asking `actor`. A command resolves once the read models reflect it, so the page a `redirect`
 * lands on does too.
 *
 * Every command takes an idempotency key from the request's `Idempotency-Key` header and its own
 * name, on the client `as` returns too, unless the call passes an `idempotencyKey`, as each must
 * when a request dispatches one command twice. A browser sends no such header with a form: there
 * the Server Action passes the option.
 *
 * In production, Next.js logs the message of what a call throws, and a message may quote personal
 * data: an error nobody expected keeps its class, its `code` and where it happened, and loses its
 * message, its `cause` and what else it carries, unless `runtime.telemetry.errorText` is
 * `"include"`. What refuses a command keeps its message, for `failure`, and what `actor` throws is
 * left as it is. Under `next dev` every error is whole.
 *
 * It needs `withBounda` in `next.config.ts`. Outside a request, as in a script, use `boot()` from
 * `@bounda-dev/core/node`: a call rejects there.
 *
 * @example
 * // lib/bounda.ts
 * export const bounda = createBounda({ actor: async () => (await auth())?.user?.id });
 *
 * // app/orders/[orderId]/page.tsx
 * const order = await bounda.queries.orderDetails({ orderId });
 */
export const createBounda: CreateBoundaFunction = <R extends Registry = AppRegistry>({
  actor,
}: CreateBoundaOptions = {}): BoundaClient<R> => {
  // React keeps one per page rendered; elsewhere every call gets its own.
  const requestOf = cache((): { client?: Promise<BoundaClient<R>> } => ({}));
  return lazyClient<R>({
    clientFor: async (target, named) => {
      await connection();
      const key = (await headers()).get(IDEMPOTENCY_KEY_HEADER);
      const running = await runningApp().catch((error: unknown) => {
        throw withoutText(error, errorTextOf());
      });
      const errorText = errorTextOf(running);
      const app = running as unknown as BoundaClient<R>;
      const client = key === null ? app : keyedClient<R>(app, key);
      if (named !== undefined) return { client: client.as(named), errorText };
      const request = requestOf();
      request.client ??= actAs<R>({
        client,
        actor,
        refuse: (reason) =>
          refuseRequest(reason, { tenant: running.tenant, target }).catch((error: unknown) => {
            throw withoutText(error, errorText);
          }),
      });
      return { client: await request.client, errorText };
    },
  });
};
