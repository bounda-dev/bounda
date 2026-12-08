import { cloudflare } from "@bounda-dev/cloudflare";
import { witnessObjects } from "@bounda-dev/cloudflare/testing";
import {
  ConfigurationError,
  type Consistency,
  createApp,
  type HostRejection,
  type Registry,
} from "@bounda-dev/core";
import { memory } from "@bounda-dev/core/memory";
import type { ImportModuleFunction } from "@bounda-dev/core/node";
import { expectForgotten, type NotForgottenError } from "@bounda-dev/core/testing";
import { RouterContextProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env, type FakeStoreNamespace, storeNamespace } from "../cloudflare/test-support.ts";
import { failure } from "../failure.ts";
import { personalDataExportResponse } from "../personal-data-export.ts";
import { tenantExportResponse } from "../tenant-export.ts";
import * as cloudflareHost from "./cloudflare.ts";
import { createHost } from "./cloudflare.ts";

const registry = { aggregates: {}, readModels: {} } as Registry;

// What a witness `witnessObjects` gave `host` found of an email the host logged, beside an app.
const searchedThrough = async (
  host: object,
  log: () => Promise<unknown>,
): Promise<readonly string[]> => {
  const witness = witnessObjects(class {} as never, { hosts: [host] });
  const app = await createApp({
    registry: { aggregates: {}, readModels: {} } as Registry,
    config: { storage: memory() },
    witness,
  });
  await log();
  const error = (await expectForgotten(witness, "c-1", { values: ["ana@example.com"] }).catch(
    (caught: unknown) => caught,
  )) as NotForgottenError;
  await app.stop();
  return error.found.map(({ store, field }) => `${store} ${field}`);
};

const middlewareArgs = () => {
  const context = new RouterContextProvider();
  const url = new URL("http://localhost/");
  return { context, args: { request: new Request(url), url, pattern: "/", params: {}, context } };
};

const acme = () => "acme";

const counted = (module: Readonly<Record<string, unknown>>) => {
  const imported = { count: 0 };
  const load: ImportModuleFunction = async () => {
    imported.count += 1;
    return module;
  };
  return { load, imported };
};

let store: FakeStoreNamespace;

beforeEach(() => {
  store = storeNamespace();
  env.STORE = store.namespace;
});

afterEach(() => {
  delete env.STORE;
});

describe("createHost under the workerd condition", () => {
  it("imports the configuration on the first request only, and serves the store its middleware's tenant names", async () => {
    const config = counted({ default: { storage: cloudflare() } });
    const { bounda, boundaMiddleware } = createHost({
      root: "/project",
      registry,
      importConfig: config.load,
      consistency: "eventual",
    });
    const middleware = boundaMiddleware({ tenant: acme });
    expect(config.imported.count).toBe(0);

    for (const orderId of ["o-1", "o-2"]) {
      const { context, args } = middlewareArgs();
      await middleware(args, async () => undefined);
      await Reflect.get(context.get(bounda).commands, "placeOrder")({ orderId });
    }
    expect(config.imported.count).toBe(1);
    expect(store.calls).toEqual([
      ["acme", "command", "placeOrder", { orderId: "o-1" }, undefined, "eventual", undefined],
      ["acme", "command", "placeOrder", { orderId: "o-2" }, undefined, "eventual", undefined],
    ]);
  });

  it("serves the tenant's store in the jurisdiction bounda.config.ts names", async () => {
    const { bounda, boundaMiddleware } = createHost({
      registry,
      importConfig: async () => ({ default: { storage: cloudflare({ jurisdiction: "eu" }) } }),
      consistency: "eventual",
    });
    const { context, args } = middlewareArgs();
    await boundaMiddleware({ tenant: acme })(args, async () => undefined);
    await Reflect.get(context.get(bounda).queries, "getOrder")({});
    expect(store.calls).toEqual([["eu/acme", "query", "getOrder", {}, undefined, undefined]]);
  });

  it("acts as the actor its middleware takes, over RPC", async () => {
    const { bounda, boundaMiddleware } = createHost({
      registry,
      importConfig: async () => ({ default: { storage: cloudflare() } }),
      consistency: "eventual",
    });
    const { context, args } = middlewareArgs();
    await boundaMiddleware({ tenant: acme, actor: () => "user-1" })(args, async () => undefined);
    await Reflect.get(context.get(bounda).commands, "placeOrder")({ orderId: "o-1" });
    expect(store.calls).toEqual([
      ["acme", "command", "placeOrder", { orderId: "o-1" }, undefined, "eventual", "user-1"],
    ]);
  });

  it("records the requests it refuses in the project's bounda.audit.ts", async () => {
    const refused: HostRejection[] = [];
    const { bounda, boundaMiddleware } = createHost({
      registry: {
        ...registry,
        audit: {
          onPersonalDataAccess: () => {},
          onHostRejection: ({ rejection }) => {
            refused.push(rejection);
          },
        },
      },
      importConfig: async () => ({ default: { storage: cloudflare() } }),
      consistency: "eventual",
    });
    const { context, args } = middlewareArgs();
    await boundaMiddleware({ tenant: () => "" })(args, async () => undefined);
    await expect(context.get(bounda).getLag()).rejects.toThrow(ConfigurationError);
    expect(refused).toEqual([
      {
        at: expect.any(String),
        tenant: null,
        reason: "tenant-unresolved",
        target: "/",
        actor: null,
      },
    ]);
    expect(store.calls).toEqual([]);
  });

  it("records the requests it refuses as one JSON line each without bounda.audit.ts", async () => {
    const written: unknown[][] = [];
    const spy = vi.spyOn(console, "info").mockImplementation((...args) => void written.push(args));
    try {
      const { bounda, boundaMiddleware } = createHost({
        registry,
        importConfig: async () => ({ default: { storage: cloudflare() } }),
        consistency: "eventual",
      });
      const { context, args } = middlewareArgs();
      await boundaMiddleware({ tenant: () => "" })(args, async () => undefined);
      await expect(context.get(bounda).getLag()).rejects.toThrow(ConfigurationError);
    } finally {
      spy.mockRestore();
    }
    expect(written.map(([line]) => JSON.parse(String(line)))).toEqual([
      {
        level: "info",
        message: "request refused",
        at: expect.any(String),
        tenant: null,
        reason: "tenant-unresolved",
        target: "/",
        actor: null,
      },
    ]);
  });

  it("refuses at once a middleware without a tenant, or with one that is no function", () => {
    const { boundaMiddleware } = createHost({
      registry,
      importConfig: async () => ({ default: { storage: cloudflare() } }),
      consistency: "read-your-writes",
    });
    expect(() => boundaMiddleware()).toThrow(
      new ConfigurationError(
        'On Cloudflare every request reaches the store of its tenant: pass tenant to boundaMiddleware, a function of the request that names the store, such as boundaMiddleware({ tenant: () => "default" }) for a single one',
      ),
    );
    expect(() => boundaMiddleware({ tenant: "acme" as unknown as () => string })).toThrow(
      new ConfigurationError(
        'tenant must be a function that names the store of a request, such as () => "default"',
      ),
    );
    expect(() => boundaMiddleware({ tenant: acme, actor: "user-1" as never })).toThrow(
      ConfigurationError,
    );
  });

  it("rejects a request when bounda.config.ts has no default export", async () => {
    const { boundaMiddleware } = createHost({
      registry,
      importConfig: async () => ({}),
      consistency: "read-your-writes",
    });
    await expect(
      boundaMiddleware({ tenant: acme })(middlewareArgs().args, async () => undefined),
    ).rejects.toThrow(
      new ConfigurationError("bounda.config.ts does not export the configuration (default export)"),
    );
  });

  it("refuses at once a consistency it does not know", () => {
    expect(() =>
      createHost({
        registry,
        importConfig: async () => ({}),
        consistency: "eventually" as Consistency,
      }),
    ).toThrow(
      new ConfigurationError(
        'consistency must be "read-your-writes" or "eventual", got "eventually"',
      ),
    );
  });

  it("refuses at once a registry an older bounda generate wrote", () => {
    expect(() =>
      createHost({
        registry: {
          aggregates: { order: { events: {}, commands: {}, policies: {}, processes: {} } },
          readModels: {},
        } as unknown as Registry,
        importConfig: async () => ({}),
        consistency: "eventual",
      }),
    ).toThrow(
      new ConfigurationError(
        ".bounda/ was written by an older bounda generate: run bounda generate",
      ),
    );
  });

  it("hands the plugin's module failure, personalDataExportResponse and tenantExportResponse too, so that the Worker loads nothing else", () => {
    expect(cloudflareHost.failure).toBe(failure);
    expect(cloudflareHost.personalDataExportResponse).toBe(personalDataExportResponse);
    expect(cloudflareHost.tenantExportResponse).toBe(tenantExportResponse);
  });

  it("does nothing on dispose", async () => {
    const config = counted({ default: { storage: cloudflare() } });
    const { dispose } = createHost({
      registry,
      importConfig: config.load,
      consistency: "eventual",
    });
    await expect(dispose()).resolves.toBeUndefined();
    expect(config.imported.count).toBe(0);
  });
});

describe("createHost under the workerd condition: handleError", () => {
  afterEach(() => {
    delete env.BOUNDA_ERROR_TEXT;
  });

  const logged = async (work: () => Promise<void>): Promise<unknown[]> => {
    const written: unknown[][] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args) => void written.push(args));
    try {
      await work();
    } finally {
      spy.mockRestore();
    }
    return written.map(([line]) => JSON.parse(String(line)));
  };

  const omitted = {
    level: "error",
    message: "bounda request failed",
    method: "GET",
    errorName: "Error",
  };
  const included = {
    ...omitted,
    path: "/a",
    errorMessage: "ana@example.com",
    errorStack: expect.any(String),
  };

  it.each([
    [undefined, undefined, omitted],
    [undefined, "unset", omitted],
    [undefined, "include", included],
    ["include", "omit", included],
    ["omit", "include", omitted],
    ["loud", "include", included],
  ] as const)(
    "logs the text as BOUNDA_ERROR_TEXT %s says, over the configuration %s a request imported, as one JSON line",
    async (variable, configured, line) => {
      if (variable !== undefined) env.BOUNDA_ERROR_TEXT = variable;
      const host = createHost({
        registry,
        importConfig: async () => ({
          default: {
            storage: cloudflare(),
            ...(configured === undefined
              ? {}
              : {
                  runtime:
                    configured === "unset"
                      ? { role: "web" as const }
                      : { telemetry: { errorText: configured } },
                }),
          },
        }),
        consistency: "eventual",
      });
      await host.boundaMiddleware({ tenant: acme })(middlewareArgs().args, async () => undefined);
      expect(
        await logged(() =>
          host.handleError(new Error("ana@example.com"), { request: new Request("http://w/a") }),
        ),
      ).toEqual([line]);
    },
  );

  it("logs through the witness witnessObjects gave it", async () => {
    const host = createHost({
      registry,
      importConfig: async () => ({
        default: { storage: cloudflare(), runtime: { telemetry: { errorText: "include" } } },
      }),
      consistency: "eventual",
    });
    await host.boundaMiddleware({ tenant: acme })(middlewareArgs().args, async () => undefined);
    const found = await searchedThrough(host, () =>
      logged(() =>
        host.handleError(new Error("ana@example.com"), { request: new Request("http://w/a") }),
      ),
    );
    expect(found).toEqual(["logs fields.errorMessage", "logs fields.errorStack"]);
  });

  // A Worker may cancel an import still pending once its response is sent.
  it("never imports the configuration itself: before the first request only the env decides", async () => {
    const config = counted({
      default: { storage: cloudflare(), runtime: { telemetry: { errorText: "include" } } },
    });
    const { handleError } = createHost({
      registry,
      importConfig: config.load,
      consistency: "eventual",
    });
    const error = new Error("ana@example.com");
    const request = () => new Request("http://w/a");
    expect(await logged(() => handleError(error, { request: request() }))).toEqual([omitted]);
    env.BOUNDA_ERROR_TEXT = "include";
    expect(await logged(() => handleError(error, { request: request() }))).toEqual([included]);
    expect(config.imported.count).toBe(0);
  });
});
