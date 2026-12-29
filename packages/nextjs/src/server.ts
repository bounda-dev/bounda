import "server-only";
import {
  type AppRegistry,
  type BoundaClient,
  ConfigurationError,
  type Registry,
} from "@bounda-dev/core";
import { actAs } from "@bounda-dev/core/host";
import { headers } from "next/headers.js";
import { connection } from "next/server.js";
import { cache } from "react";
import { refuseRequest, runningApp } from "./host.ts";
import { lazyClient } from "./lazy-client.ts";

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

// `connection()` keeps what follows it out of every page Next.js stores, except on a route forced
// static, whose page would keep what it read, personal data included, where a forgetting does not
// reach. There `headers()` is empty, and a request always has some.
const waitForRequest = async (): Promise<void> => {
  await connection();
  if (!(await headers()).keys().next().done) return;
  throw new ConfigurationError(
    'Bounda was called from a route forced static, and Next.js would store the page with what it read: remove dynamic = "force-static" from the route',
  );
};

/**
 * The project's Bounda, for Server Components, Server Actions and route handlers: export it once,
 * from a module such as `lib/bounda.ts`, and call its commands and queries directly. Every call
 * waits for a request (`connection()`), so nothing it reads is prerendered or cached, and rejects
 * with `ConfigurationError` on a route with `dynamic = "force-static"`; it uses the
 * app the server started, or starts it; and it acts as who `actor` names, or, on the client `as`
 * returns, as who `as` was given, without asking `actor`. A command resolves once the read models
 * reflect it, so the page a `redirect` lands on does too.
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
      await waitForRequest();
      const app = (await runningApp()) as unknown as BoundaClient<R> & { readonly tenant: string };
      if (named !== undefined) return app.as(named);
      const request = requestOf();
      request.client ??= actAs<R>({
        client: app,
        actor,
        refuse: (reason) => refuseRequest(reason, { tenant: app.tenant, target }),
      });
      return request.client;
    },
  });
};
