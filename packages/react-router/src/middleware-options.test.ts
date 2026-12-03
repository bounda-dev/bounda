import { ConfigurationError } from "@bounda-dev/core";
import { RouterContextProvider } from "react-router";
import { describe, expect, it } from "vitest";
import { checkMiddlewareOptions } from "./middleware-options.ts";

describe("checkMiddlewareOptions", () => {
  it("takes an actor and a tenant that are functions, or neither", () => {
    checkMiddlewareOptions({});
    checkMiddlewareOptions({ actor: () => "user-1", tenant: async () => "acme" });
    checkMiddlewareOptions({ actor: undefined, tenant: undefined });
  });

  it("refuses an actor or a tenant that is no function", () => {
    for (const actor of ["user-1", null, {}]) {
      expect(() => checkMiddlewareOptions({ actor })).toThrow(
        new ConfigurationError(
          "actor must be a function of the request that names who makes it, or undefined for nobody",
        ),
      );
    }
    for (const tenant of ["acme", null, {}]) {
      expect(() => checkMiddlewareOptions({ tenant })).toThrow(
        new ConfigurationError(
          'tenant must be a function that names the store of a request, such as () => "default"',
        ),
      );
    }
  });

  it("refuses the arguments of a request, as when the factory itself is mounted", () => {
    const url = new URL("http://localhost/");
    const refusal = new ConfigurationError(
      "boundaMiddleware makes the middleware to mount: export const middleware = [boundaMiddleware({ actor, tenant })], not [boundaMiddleware]",
    );
    expect(() =>
      checkMiddlewareOptions({
        request: new Request(url),
        url,
        pattern: "/",
        params: {},
        context: new RouterContextProvider(),
      }),
    ).toThrow(refusal);
    for (const options of [null, "acme", () => "acme"]) {
      expect(() => checkMiddlewareOptions(options)).toThrow(refusal);
    }
  });
});
