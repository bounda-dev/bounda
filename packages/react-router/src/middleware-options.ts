import { ConfigurationError } from "@bounda-dev/core";
import type { BoundaMiddlewareOptions } from "./create-bounda.ts";

export interface CheckMiddlewareOptionsFunction {
  (options: unknown): asserts options is BoundaMiddlewareOptions;
}

// Mounting the factory itself, as `[boundaMiddleware]`, would hand it a request's arguments: it
// would return a middleware instead of serving the request, which React Router does not notice.
export const checkMiddlewareOptions: CheckMiddlewareOptionsFunction = (options) => {
  if (typeof options !== "object" || options === null || "request" in options) {
    throw new ConfigurationError(
      "boundaMiddleware makes the middleware to mount: export const middleware = [boundaMiddleware({ actor, tenant })], not [boundaMiddleware]",
    );
  }
  const { actor, tenant } = options as Readonly<Record<string, unknown>>;
  if (actor !== undefined && typeof actor !== "function") {
    throw new ConfigurationError(
      "actor must be a function of the request that names who makes it, or undefined for nobody",
    );
  }
  if (tenant !== undefined && typeof tenant !== "function") {
    throw new ConfigurationError(
      'tenant must be a function that names the store of a request, such as () => "default"',
    );
  }
};
