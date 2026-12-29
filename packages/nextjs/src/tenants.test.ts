import type { BoundaClient } from "@bounda-dev/core";
import { createHostedApps } from "@bounda-dev/core/host";
import { memory } from "@bounda-dev/core/memory";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runningApp } from "./host.ts";
import { type CreateBoundaOptions, createBounda } from "./server.ts";
import { boots } from "./test-support/config.ts";
import { type registry, rejections } from "./test-support/registry.ts";
import { deployed } from "./test-support/vercel.ts";

const next = vi.hoisted(() => ({
  headers: new Headers(),
  rendering: false,
  afterResponse: [] as (() => Promise<void>)[],
}));
vi.mock("next/server.js", () => ({
  connection: async () => undefined,
  after: (work: () => Promise<void>) => void next.afterResponse.push(work),
}));
vi.mock("next/headers.js", () => ({ headers: async () => next.headers }));
vi.mock("react", () => ({
  cache: <Value>(make: () => Value) => {
    let kept: Value | undefined;
    return () => {
      if (!next.rendering) return make();
      kept ??= make();
      return kept;
    };
  },
}));

type Client = BoundaClient<typeof registry>;

let tenant: string;

const bounda = (options: CreateBoundaOptions = {}): Client =>
  createBounda<typeof registry>({ tenant: async () => tenant, ...options });

const as = (name: string): void => {
  tenant = name;
};

const countersOf = async (client: Client): Promise<(string | undefined)[]> =>
  (await client.events.read()).map((event) => event.aggregateId ?? undefined);

beforeEach(() => {
  as("acme");
  next.headers = new Headers();
  next.rendering = false;
  rejections.length = 0;
  boots.tenants.length = 0;
  boots.stopped.length = 0;
});

afterEach(async () => {
  boots.failing = false;
  vi.unstubAllEnvs();
  // What a test booted is not the next one's.
  const boot = () => Promise.reject(new Error("no app"));
  await createHostedApps({ key: "bounda.app", consistency: "eventual", boot }).dispose();
});

describe("createBounda with a tenant", () => {
  it("on Vercel, runs what is pending in that tenant's app once the response is sent", async () => {
    deployed();
    const failed = vi.spyOn(console, "error");
    await bounda().commands.increment({ counterId: "a" });
    as("globex");
    expect(next.afterResponse).toHaveLength(1);
    const [settle] = next.afterResponse.splice(0);
    await settle?.();
    expect(failed).not.toHaveBeenCalled();
    failed.mockRestore();
    expect(boots.tenants).toEqual(["acme"]);
  });

  it("serves each request the app of its tenant, booted once with its name", async () => {
    const client = bounda();
    await client.commands.increment({ counterId: "a" });
    as("globex");
    await client.commands.increment({ counterId: "b" });
    expect(await countersOf(client)).toEqual(["b"]);
    as("acme");
    expect(await countersOf(client)).toEqual(["a"]);
    expect(await countersOf(client.as("partner"))).toEqual(["a"]);
    expect(boots.tenants).toEqual(["acme", "globex"]);
  });

  it("asks for the tenant and who acts once per page, whatever becomes of the app between its calls", async () => {
    next.rendering = true;
    const naming = vi.fn(() => "acme");
    const actor = vi.fn(() => "user-1");
    const page = bounda({ tenant: naming, actor, tenantApps: { max: 1 } });
    await Promise.all([page.getLag(), page.status()]);
    // Another tenant's request takes the only place there is.
    await bounda({ tenant: () => "globex", tenantApps: { max: 1 } }).getLag();
    await page.commands.increment({ counterId: "a" });
    const [event] = await page.as("partner").events.read();
    expect(event?.metadata.actor).toBe("user-1");
    expect(boots.tenants).toEqual(["acme", "globex", "acme"]);
    expect(naming).toHaveBeenCalledOnce();
    expect(actor).toHaveBeenCalledOnce();
  });

  it("keeps the request's Idempotency-Key, whoever as names, in each tenant apart", async () => {
    next.headers = new Headers({ "Idempotency-Key": "req-1" });
    const partner = bounda().as("partner");
    await partner.commands.increment({ counterId: "a" });
    await partner.commands.increment({ counterId: "a" });
    expect(await countersOf(partner)).toEqual(["a"]);
    as("globex");
    await partner.commands.increment({ counterId: "b" });
    expect(await countersOf(partner)).toEqual(["b"]);
  });

  it("records a request it cannot name the tenant of, boots nothing and leaves what tenant throws as it is", async () => {
    const signIn = new Error("NEXT_REDIRECT");
    const redirecting = bounda({
      tenant: () => {
        throw signIn;
      },
    });
    await expect(redirecting.getLag()).rejects.toBe(signIn);
    await expect(redirecting.as("partner").getLag()).rejects.toBe(signIn);
    as("");
    await expect(bounda().commands.increment({ counterId: "a" })).rejects.toThrow(
      'tenant must name the store of a request with a non-empty string, got ""',
    );
    expect(rejections.map(({ tenant, reason, target }) => [tenant, reason, target])).toEqual([
      [null, "tenant-unresolved", "getLag"],
      [null, "tenant-unresolved", "getLag"],
      [null, "tenant-unresolved", "commands.increment"],
    ]);
    expect(boots.tenants).toEqual([]);
  });

  it("records under its tenant a request whose actor cannot be named, and lets its app go", async () => {
    const client = bounda({ actor: () => "", tenantApps: { idleMs: 0 } });
    await expect(client.getLag()).rejects.toThrow("as needs the id of who acts");
    expect(rejections.map(({ tenant, reason }) => [tenant, reason])).toEqual([
      ["acme", "actor-invalid"],
    ]);
    as("globex");
    await client.as("partner").getLag();
    as("acme");
    await client.as("partner").getLag();
    expect(boots.tenants).toEqual(["acme", "globex", "acme"]);
  });

  it("throws without its text why a tenant's app did not boot, and serves the others", async () => {
    await bounda().getLag();
    boots.failing = true;
    as("globex");
    await expect(bounda().getLag()).rejects.toThrow(/BOUNDA_ERROR_TEXT=include/);
    as("acme");
    await bounda().getLag();
    boots.failing = false;
    as("globex");
    await bounda().getLag();
  });

  it("keeps the app of an export until it is read, though others take its place", async () => {
    const client = bounda({ tenantApps: { max: 1 } });
    await client.commands.increment({ counterId: "a" });
    const parts = await client.streamPersonalData("ada");
    as("globex");
    await client.getLag();
    as("initech");
    await client.getLag();
    // The one that served nothing stops; the export's waits.
    await vi.waitFor(() => expect(boots.stopped).toEqual(["globex"]));
    for await (const _part of parts) expect(boots.stopped).toEqual(["globex"]);
    await vi.waitFor(() => expect(boots.stopped).toEqual(["globex", "acme"]));
  });

  it.each([
    [" acme ", "acme"],
    [undefined, "default"],
  ])(
    "with BOUNDA_TENANT %s, serves %s from the app the server starts, which is never idle",
    async (named, name) => {
      vi.stubEnv("BOUNDA_TENANT", named);
      as(name);
      const client = bounda({ tenantApps: { idleMs: 0 } });
      const started = await runningApp();
      await client.commands.increment({ counterId: "a" });
      expect(await started.events.read()).toHaveLength(1);
      as("globex");
      await client.getLag();
      as(name);
      expect(await countersOf(client)).toEqual(["a"]);
      expect(boots.tenants).toEqual([name, "globex"]);
    },
  );

  it("never serves a tenant from the app of another, though BOUNDA_TENANT changed under it", async () => {
    vi.stubEnv("BOUNDA_TENANT", "acme");
    const client = bounda();
    await client.commands.increment({ counterId: "a" });
    vi.stubEnv("BOUNDA_TENANT", "globex");
    as("globex");
    expect(await countersOf(client)).toEqual([]);
    expect(boots.tenants).toEqual(["acme", "globex"]);
  });

  it("refuses every call when bounda.config.ts is one configuration for every tenant", async () => {
    vi.doMock("@bounda-dev/nextjs/config", () => ({
      default: { storage: memory() },
      tenants: undefined,
    }));
    vi.resetModules();
    vi.stubEnv("NODE_ENV", "production");
    try {
      const { createBounda: evaluated } = await import("./server.ts");
      const { errorFields } = await import("@bounda-dev/core");
      for (const name of ["acme", "default"]) {
        const client = evaluated<typeof registry>({ tenant: () => name });
        const error = await client.events.read().catch((thrown: unknown) => thrown);
        expect(errorFields({ error }).errorMessage).toContain("createBounda names a tenant");
        await expect(client.events.read()).rejects.toThrow(
          "createBounda names a tenant for each request, and bounda.config.ts gives every tenant one configuration, and so one database: export a function of the tenant, as in defineConfig(({ tenant }) => ({ storage: postgresql({ url, schema: tenant }) })). If the app serves a single tenant, leave tenant out and set BOUNDA_TENANT",
        );
      }
      // Nor from what woke on Vercel for a tenant the app served before.
      const { tenantHolder } = await import("./host.ts");
      await expect(tenantHolder(undefined)("acme")).rejects.toThrow("Tenant acme was named");
      expect(await evaluated<typeof registry>().events.read()).toEqual([]);
    } finally {
      vi.doUnmock("@bounda-dev/nextjs/config");
      vi.resetModules();
    }
  });

  it("refuses at once a bound that is none", () => {
    expect(() => bounda({ tenantApps: { max: 0 } })).toThrow(
      "tenantApps.max must be a whole number of at least 1, got 0",
    );
  });
});
