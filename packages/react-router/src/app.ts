// Before the re-exports: without the plugin, the import fails before it loads what they need.
import { provided } from "./app-without-plugin.ts";
import type { Bounda } from "./create-bounda.ts";

export { failure } from "./failure.ts";
export { personalDataExportResponse } from "./personal-data-export.ts";
export { tenantExportResponse } from "./tenant-export.ts";

/**
 * The context that holds the running app in loaders and actions: `context.get(bounda)`.
 * Served by the `bounda()` Vite plugin, typed for the project through `.bounda/register.d.ts`.
 */
export const bounda: Bounda["bounda"] = provided.bounda;

/**
 * Makes the middleware to mount in `root.tsx`, acting as the request's `actor` and, with a
 * `tenant`, serving the app of the request's tenant:
 * `export const middleware = [boundaMiddleware({ actor })]`. Throws `ConfigurationError` for an
 * `actor` or a `tenant` that is no function, and on Cloudflare without a `tenant`.
 */
export const boundaMiddleware: Bounda["boundaMiddleware"] = provided.boundaMiddleware;

/**
 * Stops the running app and forgets it; the next request boots again.
 */
export const dispose: Bounda["dispose"] = provided.dispose;

/**
 * React Router's `handleError`: `export { handleError } from "@bounda-dev/react-router/app"` in
 * `app/entry.server.tsx`, and call it from the render's `onError`. Logs what a request throws as
 * `runtime.telemetry.errorText` says, where React Router's default logs every message and stack.
 */
export const handleError: Bounda["handleError"] = provided.handleError;
