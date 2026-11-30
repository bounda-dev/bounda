import { createBoundaKeeper, createBoundaObject, createWorker } from "@bounda-dev/cloudflare";
import { registry } from "../.bounda/registry.ts";
import config from "../bounda.config.ts";

/**
 * The Durable Object class bound as STORE in wrangler.jsonc. Each instance is one store, with
 * everything it keeps in the object's own SQLite. A command updates the read models before it
 * answers; policies, processes and scheduled commands run later, in the object's alarm, which it
 * arms itself.
 */
export class Store extends createBoundaObject({ registry, config }) {}

/**
 * The Durable Object class bound as KEEPER in wrangler.jsonc: each tenant's key and forget ledger,
 * outside the tenant's object and in the same jurisdiction.
 */
export class Keeper extends createBoundaKeeper({ registry, config }) {}

/**
 * The Worker in front: a JSON API that routes each request to the tenant's object, picked by
 * the `x-bounda-tenant` header, over RPC. It has no authentication; an app with users writes its
 * own `fetch` and calls the object through `connect(tenantStub({ config, env, tenant }))`. What it
 * refuses before an object serves it goes to the host log, app/audit.ts once the project has one.
 */
export default createWorker({
  config,
  registry,
  tenantOf: (request) => request.headers.get("x-bounda-tenant") ?? "default",
});
