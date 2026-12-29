import {
  type BoundaApp,
  ConfigurationError,
  type HostRejection,
  type Registry,
} from "@bounda-dev/core";
import { personalDataExportResponse, tenantExportResponse } from "@bounda-dev/core/host";
import type { BootArgs } from "@bounda-dev/core/node";
import { RouterContextProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BoundaMiddlewareOptions } from "../create-bounda.ts";
import { failure } from "../failure.ts";
import * as nodeHost from "./node.ts";
import { createHost } from "./node.ts";

const app = {
  commands: {},
  start: () => undefined,
  stop: async () => undefined,
  as: (actor: string) => ({ actedAs: actor }),
  config: { runtime: { telemetry: { errorText: "omit" } } },
} as unknown as BoundaApp;
const booted: BootArgs[] = [];
const logged: unknown[][] = [];

vi.mock("@bounda-dev/core/node", () => ({
  boot: vi.fn(async (args: BootArgs) => {
    booted.push(args);
    return args.tenant === undefined ? app : { ...app, tenant: args.tenant };
  }),
  createConsoleLogger: () => ({
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: (...entry: unknown[]) => void logged.push(entry),
  }),
}));

const registry = { aggregates: {}, readModels: {} } as Registry;

const served = async (bounda: ReturnType<typeof createHost>, options?: BoundaMiddlewareOptions) => {
  const context = new RouterContextProvider();
  const url = new URL("http://localhost/");
  await bounda.boundaMiddleware(options)(
    { request: new Request(url), url, pattern: "/", params: {}, context },
    async () => undefined,
  );
  return context.get(bounda.bounda);
};

let host: ReturnType<typeof createHost> | undefined;

afterEach(async () => {
  await host?.dispose();
  booted.length = 0;
  logged.length = 0;
});

describe("createHost in Node", () => {
  it.each([
    ["include", { errorMessage: "ana@example.com", errorStack: expect.any(String) }],
    [undefined, {}],
  ] as const)(
    "logs what a request throws before the app boots as errorText %s says, on the console",
    async (errorText, text) => {
      host = createHost({
        registry,
        importConfig: async () => ({ default: {} }),
        consistency: "eventual",
        ...(errorText === undefined ? {} : { errorText }),
      });
      await host.handleError(new Error("ana@example.com"), {
        request: new Request("http://localhost/a"),
      });
      expect(logged).toEqual([
        [
          "request failed",
          {
            method: "GET",
            ...(errorText === undefined ? {} : { path: "/a" }),
            errorName: "Error",
            ...text,
          },
        ],
      ]);
    },
  );

  it("boots the project from the root, registry and configuration it is given, with its consistency", async () => {
    const config = { storage: { kind: "bounda-adapter", name: "sqlite", options: {} } };
    host = createHost({
      root: "/project",
      registry,
      importConfig: async () => ({ default: config }),
      consistency: "eventual",
    });
    expect(await served(host)).toBe(app);
    expect(booted).toEqual([{ root: "/project", registry, importConfig: expect.any(Function) }]);
    expect(await booted[0]?.importConfig?.()).toEqual({ default: config });
  });

  it("defaults the configuration's errorText to what it is given, never over one the configuration sets", async () => {
    const storage = { kind: "bounda-adapter", name: "sqlite", options: {} };
    host = createHost({
      registry,
      importConfig: async () => ({ default: { storage, runtime: { role: "web" } } }),
      consistency: "eventual",
      errorText: "include",
    });
    await served(host);
    expect(await booted[0]?.importConfig?.()).toEqual({
      default: { storage, runtime: { role: "web", telemetry: { errorText: "include" } } },
    });
    await host.dispose();
    booted.length = 0;
    host = createHost({
      registry,
      importConfig: async () => ({
        default: { storage, runtime: { telemetry: { errorText: "omit" } } },
      }),
      consistency: "eventual",
      errorText: "include",
    });
    await served(host);
    expect(await booted[0]?.importConfig?.()).toEqual({
      default: { storage, runtime: { telemetry: { errorText: "omit" } } },
    });
    await host.dispose();
    booted.length = 0;
    host = createHost({
      registry,
      importConfig: async () => ({ default: { storage } }),
      consistency: "eventual",
      errorText: "include",
    });
    await served(host);
    expect(await booted[0]?.importConfig?.()).toEqual({
      default: { storage, runtime: { telemetry: { errorText: "include" } } },
    });
    await host.dispose();
    booted.length = 0;
    host = createHost({
      registry,
      importConfig: async () => ({}),
      consistency: "eventual",
      errorText: "include",
    });
    await served(host);
    expect(await booted[0]?.importConfig?.()).toEqual({});
  });

  it("defaults the errorText of each tenant's configuration, when it is a function of the tenant", async () => {
    const tenants = async () => ["acme"];
    host = createHost({
      registry,
      importConfig: async () => ({
        default: ({ tenant }: { readonly tenant: string }) => ({
          storage: { kind: "bounda-adapter", name: tenant, options: {} },
          ...(tenant === "globex" ? { runtime: { telemetry: { errorText: "omit" } } } : {}),
        }),
        tenants,
      }),
      consistency: "eventual",
      errorText: "include",
    });
    await served(host, { tenant: () => "acme" });
    const module = await booted[0]?.importConfig?.();
    const configOf = module?.default as (args: { readonly tenant: string }) => unknown;
    expect(module?.tenants).toBe(tenants);
    expect(configOf({ tenant: "acme" })).toEqual({
      storage: { kind: "bounda-adapter", name: "acme", options: {} },
      runtime: { telemetry: { errorText: "include" } },
    });
    expect(configOf({ tenant: "globex" })).toEqual({
      storage: { kind: "bounda-adapter", name: "globex", options: {} },
      runtime: { telemetry: { errorText: "omit" } },
    });
  });

  it("refuses at once a registry an older bounda generate wrote, booting nothing", () => {
    expect(() =>
      createHost({
        registry: {
          aggregates: {},
          readModels: { orders: { view: { fields: () => ({}) }, projections: {}, queries: {} } },
        } as unknown as Registry,
        importConfig: async () => ({}),
        consistency: "eventual",
      }),
    ).toThrow(
      new ConfigurationError(
        ".bounda/ was written by an older bounda generate: run bounda generate",
      ),
    );
    expect(booted).toEqual([]);
  });

  it("leaves the root to boot without one", async () => {
    host = createHost({ registry, importConfig: async () => ({}), consistency: "eventual" });
    await served(host);
    expect(booted[0]).not.toHaveProperty("root");
    expect(await booted[0]?.importConfig?.()).toEqual({});
    expect(await booted[0]?.importConfig?.()).toEqual({});
  });

  it("explains a configuration that needs the Workers runtime, which Node cannot import", async () => {
    const unsupported = Object.assign(
      new Error(
        "Only URLs with a scheme in: file, data, and node are supported by the default ESM loader. Received protocol 'cloudflare:'",
      ),
      { code: "ERR_UNSUPPORTED_ESM_URL_SCHEME" },
    );
    host = createHost({
      registry,
      importConfig: async () => {
        throw unsupported;
      },
      consistency: "eventual",
    });
    await served(host);
    const refusal = await booted[0]?.importConfig?.().catch((error: unknown) => error);
    expect(refusal).toEqual(
      new ConfigurationError(
        'bounda.config.ts imports the Workers runtime, as cloudflare() does, so React Router has to run in the Worker: add cloudflare({ viteEnvironment: { name: "ssr" } }) from @cloudflare/vite-plugin to the plugins in vite.config.ts',
      ),
    );
    expect(refusal).toHaveProperty("cause", unsupported);
  });

  it("rethrows any other failure to import the configuration as it is", async () => {
    const failures: unknown[] = [
      Object.assign(new Error("Received protocol 'https:'"), {
        code: "ERR_UNSUPPORTED_ESM_URL_SCHEME",
      }),
      new Error("Received protocol 'cloudflare:'"),
      { code: "ERR_UNSUPPORTED_ESM_URL_SCHEME", message: "Received protocol 'cloudflare:'" },
    ];
    for (const failure of failures) {
      const bounda = createHost({
        registry,
        importConfig: async () => {
          throw failure;
        },
        consistency: "eventual",
      });
      await served(bounda);
      await expect(booted.at(-1)?.importConfig?.()).rejects.toBe(failure);
      await bounda.dispose();
    }
  });

  it("hands the plugin's module failure, personalDataExportResponse and tenantExportResponse too, so that it imports nothing else", () => {
    expect(nodeHost.failure).toBe(failure);
    expect(nodeHost.personalDataExportResponse).toBe(personalDataExportResponse);
    expect(nodeHost.tenantExportResponse).toBe(tenantExportResponse);
  });

  it("acts as the actor its middleware takes", async () => {
    host = createHost({ registry, importConfig: async () => ({}), consistency: "eventual" });
    expect(await served(host, { actor: () => "user-1" })).toEqual({ actedAs: "user-1" });
  });

  it("boots an app for the tenant its middleware names, with that tenant", async () => {
    host = createHost({ registry, importConfig: async () => ({}), consistency: "eventual" });
    const tenant = ({ request }: { readonly request: Request }) => new URL(request.url).hostname;
    const first = await served(host, { tenant });
    expect(first).toMatchObject({ tenant: "localhost" });
    expect(await served(host, { tenant })).toBe(first);
    expect(booted.map(({ tenant }) => tenant)).toEqual(["localhost"]);
  });

  it("refuses one configuration for every tenant a request names, and none that a request without one uses", async () => {
    const single = { storage: { kind: "bounda-adapter", name: "sqlite", options: {} } };
    for (const errorText of ["include", undefined] as const) {
      host = createHost({
        registry,
        importConfig: async () => ({ default: single }),
        consistency: "eventual",
        ...(errorText === undefined ? {} : { errorText }),
      });
      await served(host, { tenant: () => "acme" });
      await expect(booted.at(-1)?.importConfig?.()).rejects.toThrow(
        new ConfigurationError(
          "boundaMiddleware names a tenant for each request, and bounda.config.ts gives them all one configuration: export a function of the tenant, as in defineConfig(({ tenant }) => ({ storage: sqlite({ path: `./data/${tenant}.db` }) })), or leave tenant out and name the one the app serves in BOUNDA_TENANT",
        ),
      );
      await served(host);
      expect(await booted.at(-1)?.importConfig?.()).toMatchObject({ default: single });
      await host.dispose();
    }
    const perTenant = () => single;
    host = createHost({
      registry,
      importConfig: async () => ({ default: perTenant }),
      consistency: "eventual",
    });
    await served(host, { tenant: () => "acme" });
    expect(await booted.at(-1)?.importConfig?.()).toEqual({ default: perTenant });
    await host.dispose();
    // `boot()` says what is missing.
    host = createHost({ registry, importConfig: async () => ({}), consistency: "eventual" });
    await served(host, { tenant: () => "acme" });
    expect(await booted.at(-1)?.importConfig?.()).toEqual({});
  });

  it("records the requests it refuses in the project's bounda.audit.ts", async () => {
    const refused: HostRejection[] = [];
    host = createHost<Registry>({
      registry: {
        ...registry,
        audit: {
          onPersonalDataAccess: () => {},
          onHostRejection: ({ rejection }) => {
            refused.push(rejection);
          },
        },
      },
      importConfig: async () => ({}),
      consistency: "eventual",
    });
    await expect(
      served(host, {
        tenant: () => "acme",
        actor: () => {
          throw new Response(null, { status: 401 });
        },
      }),
    ).rejects.toBeInstanceOf(Response);
    expect(refused).toEqual([
      {
        at: expect.any(String),
        tenant: "acme",
        reason: "actor-unresolved",
        target: "/",
        actor: null,
      },
    ]);
  });

  it("bounds the tenants' apps as the plugin says", () => {
    expect(() =>
      createHost({
        registry,
        importConfig: async () => ({}),
        consistency: "eventual",
        tenantApps: { max: 0 },
      }),
    ).toThrow("tenantApps.max must be a whole number of at least 1, got 0");
  });

  it("boots one app for every request without a tenant", async () => {
    host = createHost({ registry, importConfig: async () => ({}), consistency: "eventual" });
    await served(host);
    expect(booted.map(({ tenant }) => tenant)).toEqual([undefined]);
  });

  it("reads its own writes unless told otherwise", async () => {
    host = createHost({
      registry,
      importConfig: async () => ({}),
      consistency: "read-your-writes",
    });
    expect(await served(host)).not.toBe(app);
  });
});
