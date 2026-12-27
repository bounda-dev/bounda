import { cloudflare, durableObjectTenantKeys } from "@bounda-dev/cloudflare";
import { witnessObjects } from "@bounda-dev/cloudflare/testing";
import {
  type AppRegistry,
  type BoundaClient,
  ConfigurationError,
  type Consistency,
  createApp,
  type HostRejection,
  idempotencyKeyFor,
  type OnHostRejectionArgs,
  type Registry,
} from "@bounda-dev/core";
import { memory } from "@bounda-dev/core/memory";
import { expectForgotten, type NotForgottenError } from "@bounda-dev/core/testing";
import { type RouterContext, RouterContextProvider } from "react-router";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { createBounda } from "./create-bounda.ts";
import { env, storeNamespace } from "./test-support.ts";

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

afterEach(() => {
  delete env.STORE;
});

const acme = () => "acme";

describe("createBounda on Cloudflare", () => {
  it("puts in every request's context a client for the store its tenant names, through the Worker's binding", async () => {
    const store = storeNamespace();
    env.STORE = store.namespace;
    const { bounda, boundaMiddleware, dispose } = createBounda({
      config: { storage: cloudflare() },
    });
    expectTypeOf(bounda).toEqualTypeOf<RouterContext<BoundaClient<AppRegistry>>>();
    const middleware = boundaMiddleware({ tenant: ({ request }) => new URL(request.url).hostname });

    const { context, args } = middlewareArgs();
    expect(await middleware(args, async () => "next")).toBe("next");
    await Reflect.get(context.get(bounda).commands, "placeOrder")({ orderId: "o-1" });
    expect(store.calls).toEqual([
      [
        "localhost",
        "command",
        "placeOrder",
        { orderId: "o-1" },
        undefined,
        "read-your-writes",
        undefined,
      ],
    ]);
    await dispose();
  });

  it("sends who makes the request, as actor names them, with its commands", async () => {
    const store = storeNamespace();
    env.STORE = store.namespace;
    const { bounda, boundaMiddleware } = createBounda({
      config: { storage: cloudflare() },
    });
    const { context, args } = middlewareArgs();
    await boundaMiddleware({ tenant: acme, actor: async () => "user-1" })(
      args,
      async () => undefined,
    );
    await Reflect.get(context.get(bounda).commands, "placeOrder")({ orderId: "o-1" });
    expect(store.calls).toEqual([
      [
        "acme",
        "command",
        "placeOrder",
        { orderId: "o-1" },
        undefined,
        "read-your-writes",
        "user-1",
      ],
    ]);
  });

  it("sends commands with the consistency it is given", async () => {
    const store = storeNamespace();
    env.STORE = store.namespace;
    const { bounda, boundaMiddleware } = createBounda({
      config: { storage: cloudflare() },
      consistency: "eventual",
    });
    const { context, args } = middlewareArgs();
    await boundaMiddleware({ tenant: acme })(args, async () => undefined);
    await Reflect.get(context.get(bounda).commands, "placeOrder")({ orderId: "o-1" });
    expect(store.calls).toEqual([
      ["acme", "command", "placeOrder", { orderId: "o-1" }, undefined, "eventual", undefined],
    ]);
  });

  it("keys every command of the request from its Idempotency-Key header", async () => {
    const store = storeNamespace();
    env.STORE = store.namespace;
    const { bounda, boundaMiddleware } = createBounda({
      config: { storage: cloudflare() },
      consistency: "eventual",
    });
    const { context, args } = middlewareArgs();
    args.request.headers.set("Idempotency-Key", "req-1");
    await boundaMiddleware({ tenant: acme })(args, async () => undefined);
    const commands = context.get(bounda).commands;
    await Reflect.get(commands, "placeOrder")({ orderId: "o-1" }, { correlationId: "c-1" });
    await Reflect.get(commands, "payOrder")({ orderId: "o-1" }, { idempotencyKey: "own" });
    expect(store.calls).toEqual([
      [
        "acme",
        "command",
        "placeOrder",
        { orderId: "o-1" },
        { idempotencyKey: idempotencyKeyFor("req-1", "placeOrder"), correlationId: "c-1" },
        "eventual",
        undefined,
      ],
      [
        "acme",
        "command",
        "payOrder",
        { orderId: "o-1" },
        { idempotencyKey: "own" },
        "eventual",
        undefined,
      ],
    ]);
  });

  it("refuses at once a consistency it does not know, or a Worker it cannot serve", () => {
    env.STORE = storeNamespace().namespace;
    expect(() =>
      createBounda({
        config: { storage: cloudflare() },
        consistency: "eventually" as Consistency,
      }),
    ).toThrow(
      new ConfigurationError(
        'consistency must be "read-your-writes" or "eventual", got "eventually"',
      ),
    );
    expect(() =>
      createBounda({
        config: { storage: cloudflare({ binding: "ORDERS" }) },
      }),
    ).toThrow(ConfigurationError);
  });

  it("refuses at once a store kept where the app's laws do not allow it: the registry's, and the GDPR without one", () => {
    env.STORE = storeNamespace().namespace;
    const storage = cloudflare({ jurisdiction: "eu" });
    const tenantKeys = (jurisdiction: "eu" | "fedramp") =>
      durableObjectTenantKeys({ storage: cloudflare({ jurisdiction }) });
    const config = (jurisdiction: "eu" | "fedramp") => ({
      storage,
      runtime: { personalData: { tenantKeys: tenantKeys(jurisdiction) } },
    });
    const refused =
      /^runtime\.personalData\.tenantKeys keeps its data in "fedramp" without a safeguard, /;
    const registry = { aggregates: {}, readModels: {} } as Registry;
    expect(() => createBounda({ config: config("fedramp") })).toThrow(refused);
    expect(() => createBounda({ config: config("fedramp"), registry })).toThrow(refused);
    expect(() =>
      createBounda({
        config: config("eu"),
        registry: { ...registry, personalData: { laws: ["pipeda"] } } as unknown as Registry,
      }),
    ).toThrow(
      new ConfigurationError(
        'bounda.personal-data.ts: laws names "pipeda", which Bounda does not admit; it admits "gdpr", "uk-gdpr", "fadp", "lgpd", "ccpa"',
      ),
    );
    // A declaration that exports no laws is refused as the start refuses it, never read as the GDPR.
    expect(() =>
      createBounda({
        config: { storage: cloudflare() },
        registry: { ...registry, personalData: {} } as unknown as Registry,
      }),
    ).toThrow(
      new ConfigurationError(
        'bounda.personal-data.ts must export laws, the privacy laws the app is under, at least one of "gdpr", "uk-gdpr", "fadp", "lgpd", "ccpa"',
      ),
    );
    expect(() => createBounda({ config: config("eu"), registry })).not.toThrow();
  });

  it("refuses at once a middleware without a tenant", () => {
    env.STORE = storeNamespace().namespace;
    const { boundaMiddleware } = createBounda({ config: { storage: cloudflare() } });
    expect(() => boundaMiddleware()).toThrow(
      new ConfigurationError(
        'On Cloudflare every request reaches the store of its tenant: pass tenant to boundaMiddleware, a function of the request that names the store, such as boundaMiddleware({ tenant: () => "default" }) for a single one',
      ),
    );
    expect(() => boundaMiddleware({ actor: () => "user-1" })).toThrow(ConfigurationError);
  });
});

describe("createBounda on Cloudflare: the host log", () => {
  const requestOf = (headers: Record<string, string>) => {
    const context = new RouterContextProvider();
    const url = new URL("http://localhost/");
    return {
      context,
      args: {
        request: new Request(url, { headers }),
        url,
        pattern: "/w/:workspace",
        params: {},
        context,
      },
    };
  };

  it("records each request refused for its actor or its tenant in bounda.audit.ts, with the Worker's env", async () => {
    env.STORE = storeNamespace().namespace;
    const records: OnHostRejectionArgs[] = [];
    const { bounda, boundaMiddleware } = createBounda({
      config: { storage: cloudflare() },
      registry: {
        aggregates: {},
        readModels: {},
        audit: {
          onPersonalDataAccess: () => {},
          onHostRejection: (args) => {
            records.push(args);
          },
        },
      },
    });
    const middleware = boundaMiddleware({
      tenant: ({ request }) => request.headers.get("x-tenant") ?? "",
      actor: ({ request }) => {
        const user = request.headers.get("x-user");
        if (user === null) throw new Response(null, { status: 401 });
        return user;
      },
    });
    const next = async () => undefined;
    await expect(middleware(requestOf({}).args, next)).rejects.toBeInstanceOf(Response);
    await expect(middleware(requestOf({ "x-user": "" }).args, next)).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
    const unnamed = requestOf({ "x-user": "user-1" });
    await middleware(unnamed.args, next);
    await expect(unnamed.context.get(bounda).getLag()).rejects.toThrow(ConfigurationError);
    await expect(unnamed.context.get(bounda).status()).rejects.toThrow(ConfigurationError);

    const refusal = (reason: HostRejection["reason"]) => ({
      rejection: {
        at: expect.any(String),
        tenant: null,
        reason,
        target: "/w/:workspace",
        actor: null,
      },
      env,
      logger: expect.anything(),
    });
    expect(records).toEqual([
      refusal("actor-unresolved"),
      refusal("actor-invalid"),
      refusal("tenant-unresolved"),
    ]);
  });

  it("goes to the logger at info without bounda.audit.ts", async () => {
    env.STORE = storeNamespace().namespace;
    const entries: unknown[][] = [];
    const bounda = createBounda({
      config: { storage: cloudflare() },
      logger: {
        debug: () => undefined,
        info: (...entry: unknown[]) => void entries.push(entry),
        warn: () => undefined,
        error: () => undefined,
      },
    });
    await expect(
      bounda.boundaMiddleware({
        tenant: acme,
        actor: () => {
          throw new Response(null, { status: 401 });
        },
      })(requestOf({}).args, async () => undefined),
    ).rejects.toBeInstanceOf(Response);
    expect(entries).toEqual([
      [
        "request refused",
        {
          at: expect.any(String),
          tenant: null,
          reason: "actor-unresolved",
          target: "/w/:workspace",
          actor: null,
        },
      ],
    ]);
  });
});

describe("createBounda on Cloudflare: handleError", () => {
  const recording = () => {
    const lines: unknown[][] = [];
    return {
      lines,
      logger: {
        debug: () => undefined,
        info: () => undefined,
        warn: () => undefined,
        error: (...entry: unknown[]) => void lines.push(entry),
      },
    };
  };

  afterEach(() => {
    delete env.BOUNDA_ERROR_TEXT;
  });

  it.each([
    [undefined, undefined, false],
    [undefined, "unset", false],
    [undefined, "include", true],
    ["include", "omit", true],
    ["omit", "include", false],
    ["loud", "include", true],
  ] as const)(
    "logs the text as BOUNDA_ERROR_TEXT %s says, over the configuration's %s",
    async (variable, configured, included) => {
      env.STORE = storeNamespace().namespace;
      if (variable !== undefined) env.BOUNDA_ERROR_TEXT = variable;
      const { lines, logger } = recording();
      const { handleError } = createBounda({
        config: {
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
        logger,
      });
      await handleError(new Error("ana@example.com"), { request: new Request("http://w/a") });
      expect(lines).toEqual([
        [
          "bounda request failed",
          included
            ? {
                method: "GET",
                path: "/a",
                errorName: "Error",
                errorMessage: "ana@example.com",
                errorStack: expect.any(String),
              }
            : { method: "GET", errorName: "Error" },
        ],
      ]);
    },
  );

  it("logs through the witness witnessObjects gave it", async () => {
    env.STORE = storeNamespace().namespace;
    const { lines, logger } = recording();
    const bounda = createBounda({
      config: { storage: cloudflare(), runtime: { telemetry: { errorText: "include" } } },
      logger,
    });
    const found = await searchedThrough(bounda, () =>
      bounda.handleError(new Error("ana@example.com"), { request: new Request("http://w/a") }),
    );
    expect(found).toEqual(["logs fields.errorMessage", "logs fields.errorStack"]);
    expect(lines).toHaveLength(1);
  });

  it("logs one JSON line per entry by default, as Workers Logs reads them", async () => {
    env.STORE = storeNamespace().namespace;
    const written: unknown[][] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args) => void written.push(args));
    try {
      const { handleError } = createBounda({
        config: { storage: cloudflare() },
      });
      await handleError(new Error("ana@example.com"), { request: new Request("http://w/a") });
    } finally {
      spy.mockRestore();
    }
    expect(written).toEqual([
      ['{"level":"error","message":"bounda request failed","method":"GET","errorName":"Error"}'],
    ]);
  });
});
