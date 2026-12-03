import { createBoundaKeeper, createBoundaObject } from "@bounda-dev/cloudflare";
import { createRequestHandler } from "react-router";
import { registry } from "../.bounda/registry.ts";
import config from "../bounda.config.ts";

/**
 * The Durable Object class bound as STORE in wrangler.jsonc. Each instance is one tenant's store,
 * with everything it keeps in the object's own SQLite; the middleware in app/root.tsx picks it
 * for each request.
 */
export class Store extends createBoundaObject({ registry, config }) {}

/**
 * The Durable Object class bound as KEEPER in wrangler.jsonc: each tenant's key and forget ledger,
 * outside the tenant's object and in the same jurisdiction.
 */
export class Keeper extends createBoundaKeeper({ registry, config }) {}

const handler = createRequestHandler(
  () => import("virtual:react-router/server-build"),
  import.meta.env.MODE,
);

export default { fetch: (request: Request) => handler(request) };
