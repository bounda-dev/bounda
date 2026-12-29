import "server-only";
import type { AppRegistry, BoundaClient, HostRejectionReason, Registry } from "@bounda-dev/core";
import type { ErrorText } from "@bounda-dev/core/config";
import {
  actorOfRequest,
  IDEMPOTENCY_KEY_HEADER,
  keyedClient,
  type TenantAppsOptions,
  tenantOfRequest,
} from "@bounda-dev/core/host";
import { headers } from "next/headers.js";
import { connection } from "next/server.js";
import { cache } from "react";
import {
  checkTenantConfig,
  errorTextOf,
  type HeldApp,
  refuseRequest,
  runningApp,
  tenantHolder,
} from "./host.ts";
import { lazyClient } from "./lazy-client.ts";
import { settleAfterResponse } from "./settle-after.ts";
import { withoutText } from "./without-text.ts";

export type {
  PersonalDataExportResponseAsk,
  PersonalDataExportResponseFunction,
  PersonalDataExportResponseInit,
  TenantAppsOptions,
  TenantExportResponseFunction,
} from "@bounda-dev/core/host";
export { personalDataExportResponse, tenantExportResponse } from "@bounda-dev/core/host";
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

/**
 * Names the tenant of a request, each its own database: read it from the session, or from what
 * else the caller cannot write. Anything but a non-empty string refuses the request, and so does
 * a throw, `redirect()` included. Called as often as `ActorFunction`, and for a client `as` returns
 * too.
 */
export interface TenantFunction {
  (): string | Promise<string>;
}

export interface CreateBoundaOptions {
  /**
   * Who makes each request. Left out, requests act as nobody.
   */
  readonly actor?: ActorFunction | undefined;
  /**
   * Which tenant each request reaches, for a project whose `bounda.config.ts` is a function of the
   * tenant: with any other, every call rejects. An app is booted for each on its first request.
   * Left out, one app serves every request.
   */
  readonly tenant?: TenantFunction | undefined;
  /**
   * With `tenant`, how many tenants' apps run at once, and for how long one is kept without a
   * request. Past either, an app stops once the calls it serves have ended, an export being read
   * among them, and its tenant's next request boots it again. Defaults to 100 apps and 15 minutes.
   */
  readonly tenantApps?: TenantAppsOptions | undefined;
}

interface RequestNames {
  tenant?: Promise<string>;
  actor?: Promise<string | undefined>;
}

// Records a refusal of the request, and throws without its text why it could not.
const recording =
  (known: { readonly tenant: string | null; readonly target: string }, errorText: ErrorText) =>
  (reason: HostRejectionReason): Promise<void> =>
    refuseRequest(reason, known).catch((error: unknown) => {
      throw withoutText(error, errorText);
    });

export interface CreateBoundaFunction {
  <R extends Registry = AppRegistry>(options?: CreateBoundaOptions): BoundaClient<R>;
}

/**
 * The project's Bounda, for Server Components, Server Actions and route handlers: export it once,
 * from a module such as `lib/bounda.ts`, and call its commands and queries directly. Every call
 * waits for a request (`connection()`), so nothing it reads is prerendered or cached, and with
 * `cacheComponents` a page queries inside `<Suspense>`. The exception is a route with
 * `dynamic = "force-static"`, which a project without `cacheComponents` can have: Next.js stores that page
 * with what it read, personal data included, and a forgetting does not reach it. It uses the app
 * the server started, or starts it, or, with `tenant`, the app of the request's tenant, and acts as
 * who `actor` names, or, on the client `as` returns, as who `as` was given, without asking `actor`.
 * A command resolves once the read models reflect it, so the page a `redirect` lands on does too.
 *
 * Every command takes an idempotency key from the request's `Idempotency-Key` header and its own
 * name, on the client `as` returns too, unless the call passes an `idempotencyKey`, as each must
 * when a request dispatches one command twice. A browser sends no such header with a form: there
 * the Server Action passes the option.
 *
 * In production, Next.js logs the message of what a call throws, and a message may quote personal
 * data: an error nobody expected keeps its class, its `code` and where it happened, and loses its
 * message, its `cause` and what else it carries, unless `runtime.telemetry.errorText` is
 * `"include"`. What refuses a command keeps its message, for `failure`, and what `actor` or
 * `tenant` throws is left as it is. Under `next dev` every error is whole.
 *
 * On Vercel, what a command leaves for the background runs once the response is sent, and
 * `@bounda-dev/nextjs/vercel` wakes the app for what is due later.
 *
 * It needs `withBounda` in `next.config.ts`. Outside a request, as in a script, use `boot()` from
 * `@bounda-dev/core/node`: a call rejects there. Throws `ConfigurationError` for `tenantApps` that
 * hold no whole number of apps or no duration.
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
  tenant,
  tenantApps,
}: CreateBoundaOptions = {}): BoundaClient<R> => {
  const holdTenant = tenantHolder(tenantApps);
  const holdApp = async (name: string | undefined): Promise<HeldApp> => {
    if (name === undefined) return { app: await runningApp(), release: () => {} };
    await checkTenantConfig();
    return holdTenant(name);
  };
  // React keeps one per page rendered; elsewhere every call gets its own. Not the client: a
  // tenant's app may stop between two calls of a page.
  const requestOf = cache((): RequestNames => ({}));
  return lazyClient<R>({
    clientFor: async (target, named) => {
      await connection();
      const key = (await headers()).get(IDEMPOTENCY_KEY_HEADER);
      const request = requestOf();
      if (tenant !== undefined) {
        request.tenant ??= tenantOfRequest({
          tenant,
          refuse: recording({ tenant: null, target }, errorTextOf()),
        });
      }
      const { app: running, release } = await holdApp(await request.tenant).catch(
        (error: unknown) => {
          throw withoutText(error, errorTextOf());
        },
      );
      try {
        const errorText = errorTextOf(running);
        const app = running as unknown as BoundaClient<R>;
        const client = key === null ? app : keyedClient<R>(app, key);
        if (named === undefined) {
          request.actor ??= actorOfRequest({
            actor,
            refuse: recording({ tenant: running.tenant, target }, errorText),
          });
        }
        const id = named ?? (await request.actor);
        const name = await request.tenant;
        const acting = id === undefined ? client : client.as(id);
        const ended = settleAfterResponse({ app: running, target, hold: () => holdApp(name) });
        return {
          client: acting,
          errorText,
          release: (failed) => {
            ended(failed);
            release();
          },
        };
      } catch (error) {
        release();
        throw error;
      }
    },
  });
};
