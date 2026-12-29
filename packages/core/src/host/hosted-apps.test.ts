import { describe, expect, it, vi } from "vitest";
import type { ErrorText } from "../config/types.ts";
import { type BoundaApp, ConfigurationError, type Consistency, errorFields } from "../index.ts";
import {
  createHostedApps,
  DEFAULT_TENANT_APPS,
  DEFAULT_TENANT_IDLE_MS,
  type TenantAppsOptions,
} from "./hosted-apps.ts";

const settled = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

let keys = 0;
const uniqueKey = (): string => `bounda.hosted.${process.pid}.${++keys}`;

interface HostOptions {
  readonly key?: string;
  readonly consistency?: Consistency;
  readonly tenantApps?: TenantAppsOptions;
  readonly errorText?: ErrorText;
  readonly takeover?: boolean;
  // The tenant the app a boot gives serves. Defaults to the one asked for.
  readonly serving?: (name: string) => string;
  // What a boot, or a stop, of the app named waits for.
  readonly booting?: (name: string) => Promise<void> | undefined;
  readonly stopping?: (name: string) => Promise<void> | undefined;
}

// A host whose apps write what they do to `timeline`, the shared one as "shared".
const hosted = ({
  key = uniqueKey(),
  consistency = "eventual",
  tenantApps,
  errorText = "omit",
  takeover,
  serving = (name) => name,
  booting = () => undefined,
  stopping = () => undefined,
}: HostOptions = {}) => {
  const timeline: string[] = [];
  const apps = createHostedApps({
    key,
    consistency,
    tenantApps,
    ...(takeover === undefined ? {} : { takeover }),
    boot: async (tenant) => {
      const name = tenant ?? "shared";
      timeline.push(`boot ${name}`);
      await booting(name);
      return {
        tenant: serving(name),
        commands: { placeOrder: async () => ({ scheduled: false, eventIds: [] }) },
        catchUpReadModels: async () => void timeline.push(`catch up ${name}`),
        start: () => void timeline.push(`start ${name}`),
        stop: async () => {
          await stopping(name);
          timeline.push(`stop ${name}`);
        },
        config: { runtime: { telemetry: { errorText } } },
      } as unknown as BoundaApp;
    },
  });
  const serve = (tenant: string, work: () => Promise<void> = async () => undefined) =>
    apps.withTenant(tenant, work);
  return { apps, timeline, serve };
};

describe("createHostedApps, a boot that drops the tenant", () => {
  it("stops the app of another tenant and refuses the request, saying why in the log", async () => {
    const { timeline, serve } = hosted({ serving: () => "default" });
    const error = await serve("acme").catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(ConfigurationError);
    expect(errorFields({ error }).errorMessage).toBe(
      "The request is for tenant acme, and boot gave the app of tenant default: pass the tenant it receives on, as in boot: (args) => boot({ ...args, registry })",
    );
    expect(timeline).toEqual(["boot acme", "stop acme"]);
    await serve("default");
  });
});

describe("createHostedApps, the shared app", () => {
  it("boots and starts it once, on the first call", async () => {
    const { apps, timeline } = hosted();
    expect(timeline).toEqual([]);
    const [first, second] = await Promise.all([apps.shared(), apps.shared()]);
    expect(second).toBe(first);
    expect(timeline).toEqual(["boot shared", "start shared"]);
    await apps.dispose();
  });

  it("reads its own writes only when asked to", async () => {
    for (const consistency of ["read-your-writes", "eventual"] as const) {
      const { apps, timeline } = hosted({ consistency });
      const app = await apps.shared();
      await (app.commands as unknown as { placeOrder: () => Promise<unknown> }).placeOrder();
      expect(timeline.includes("catch up shared")).toBe(consistency === "read-your-writes");
      await apps.dispose();
    }
  });

  it("boots again after a boot that failed", async () => {
    let boots = 0;
    const { apps, timeline } = hosted({
      booting: () => {
        boots += 1;
        return boots === 1 ? Promise.reject(new Error("no database")) : undefined;
      },
    });
    await expect(apps.shared()).rejects.toThrow("no database");
    await apps.shared();
    expect(timeline).toEqual(["boot shared", "boot shared", "start shared"]);
    await apps.dispose();
  });

  it("boots under a key taken again only once every app before it has stopped", async () => {
    const key = uniqueKey();
    const gate = Promise.withResolvers<void>();
    const first = hosted({ key, stopping: () => gate.promise });
    await first.apps.shared();
    hosted({ key });
    const third = hosted({ key });
    const serving = third.apps.shared();
    await settled();
    expect(third.timeline).toEqual([]);
    gate.resolve();
    await serving;
    expect(first.timeline).toEqual(["boot shared", "start shared", "stop shared"]);
    expect(third.timeline).toEqual(["boot shared", "start shared"]);
    await third.apps.dispose();
  });

  it("boots at once when what was there has already stopped", async () => {
    const key = uniqueKey();
    await hosted({ key }).apps.shared();
    const again = hosted({ key });
    await settled();
    const serving = again.apps.shared();
    expect(again.timeline).toEqual(["boot shared"]);
    await serving;
    await again.apps.dispose();
  });

  it("stops a boot in flight on dispose, and what an earlier host left stopping", async () => {
    const key = uniqueKey();
    const stop = Promise.withResolvers<void>();
    const first = hosted({ key, stopping: () => stop.promise });
    await first.apps.shared();
    const second = hosted({ key });
    const disposing = second.apps.dispose().then(() => first.timeline.push("disposed"));
    await settled();
    stop.resolve();
    await disposing;
    expect(first.timeline.slice(-2)).toEqual(["stop shared", "disposed"]);

    const boot = Promise.withResolvers<void>();
    const third = hosted({ key, booting: () => boot.promise });
    const booting = third.apps.shared();
    const disposed = third.apps.dispose();
    boot.resolve();
    await booting;
    await disposed;
    expect(third.timeline).toEqual(["boot shared", "start shared", "stop shared"]);
  });

  it("keeps the app that took the place of a boot disposed of, when that boot fails late", async () => {
    const boot = Promise.withResolvers<void>();
    let boots = 0;
    const { apps } = hosted({
      booting: () => {
        boots += 1;
        return boots === 1 ? boot.promise : undefined;
      },
    });
    const first = apps.shared();
    const disposing = apps.dispose();
    const second = apps.shared();
    boot.reject(new Error("late"));
    await expect(first).rejects.toThrow("late");
    await disposing;
    expect(await apps.shared()).toBe(await second);
    expect(boots).toBe(2);
    await apps.dispose();
  });
});

describe("createHostedApps, an app per tenant", () => {
  it("boots one for each, hands it to the work and resolves to what that does", async () => {
    const { apps, timeline } = hosted();
    const tenantOf = async (app: BoundaApp) => app.tenant;
    expect(
      await Promise.all(["acme", "globex", "acme"].map((name) => apps.withTenant(name, tenantOf))),
    ).toEqual(["acme", "globex", "acme"]);
    expect(timeline.filter((line) => line.startsWith("boot"))).toEqual([
      "boot acme",
      "boot globex",
    ]);
    await apps.dispose();
    expect(timeline.slice(-2).sort()).toEqual(["stop acme", "stop globex"]);
  });

  it("stops those of an earlier host under the same key, and of no other", async () => {
    const key = uniqueKey();
    const first = hosted({ key });
    const other = hosted();
    await first.serve("acme");
    await other.serve("acme");
    const again = hosted({ key });
    await settled();
    expect(first.timeline).toEqual(["boot acme", "start acme", "stop acme"]);
    expect(other.timeline).toEqual(["boot acme", "start acme"]);
    await again.serve("acme");
    expect(again.timeline).toEqual(["boot acme", "start acme"]);
    await again.apps.dispose();
    await other.apps.dispose();
  });

  it("keeps at most max, stopping the one served least recently", async () => {
    const { apps, timeline, serve } = hosted({ tenantApps: { max: 2 } });
    for (const tenant of ["acme", "globex", "acme", "initech"]) await serve(tenant);
    await settled();
    expect(timeline.filter((line) => line.startsWith("stop"))).toEqual(["stop globex"]);
    await apps.dispose();
  });

  it("stops one it lets go only once all its work has ended, failed or not, dispose waiting", async () => {
    const { apps, timeline, serve } = hosted({ tenantApps: { max: 1 } });
    const one = Promise.withResolvers<void>();
    const two = Promise.withResolvers<void>();
    const working = [serve("acme", () => one.promise), serve("acme", () => two.promise)];
    await serve("globex");
    const disposing = apps.dispose().then(() => timeline.push("disposed"));
    one.reject(new Error("no page"));
    await expect(working[0]).rejects.toThrow("no page");
    await settled();
    expect(timeline).not.toContain("stop acme");
    two.resolve();
    await disposing;
    expect(timeline.slice(-2)).toEqual(["stop acme", "disposed"]);
  });

  it("stops one idle for idleMs at the next request of any tenant, but none at work", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 0 });
    try {
      const { apps, timeline, serve } = hosted({ tenantApps: { idleMs: 60_000 } });
      const work = Promise.withResolvers<void>();
      const working = serve("acme", () => work.promise);
      await serve("globex");
      await settled();
      vi.setSystemTime(59_999);
      await serve("initech");
      await settled();
      expect(timeline.filter((line) => line.startsWith("stop"))).toEqual([]);
      vi.setSystemTime(60_000);
      await serve("initech");
      await settled();
      expect(timeline.filter((line) => line.startsWith("stop"))).toEqual(["stop globex"]);
      // Idle counts from the end of its work.
      work.resolve();
      await working;
      vi.setSystemTime(119_999);
      await serve("initech");
      await settled();
      expect(timeline).not.toContain("stop acme");
      await apps.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses a bound of less than one app, an idle time that is no duration and an unknown consistency", () => {
    expect(() => hosted({ tenantApps: { max: 1, idleMs: 0 } })).not.toThrow();
    expect(() => hosted({ tenantApps: { idleMs: Number.POSITIVE_INFINITY } })).not.toThrow();
    for (const max of [0, 1.5]) {
      expect(() => hosted({ tenantApps: { max } })).toThrow(
        new ConfigurationError(`tenantApps.max must be a whole number of at least 1, got ${max}`),
      );
    }
    for (const idleMs of [-1, Number.NaN, "1m" as unknown as number]) {
      expect(() => hosted({ tenantApps: { idleMs } })).toThrow(
        new ConfigurationError(
          `tenantApps.idleMs must be a duration in milliseconds, got ${idleMs}`,
        ),
      );
    }
    expect(() => hosted({ consistency: "immediate" as Consistency })).toThrow(ConfigurationError);
    expect(DEFAULT_TENANT_APPS).toBe(100);
    expect(DEFAULT_TENANT_IDLE_MS).toBe(15 * 60_000);
  });
});

describe("createHostedApps, without takeover", () => {
  it("serves the apps an earlier host under the same key runs, booting none of its own", async () => {
    const key = uniqueKey();
    const first = hosted({ key, takeover: false, errorText: "include" });
    const shared = await first.apps.shared();
    await first.serve("acme");
    const second = hosted({ key, takeover: false });
    await settled();
    expect(await second.apps.shared()).toBe(shared);
    await second.serve("acme");
    expect(second.apps.errorText()).toBe("include");
    expect(second.timeline).toEqual([]);
    expect(first.timeline).toEqual(["boot shared", "start shared", "boot acme", "start acme"]);
    await second.apps.dispose();
    expect(first.timeline.slice(-2).sort()).toEqual(["stop acme", "stop shared"]);
  });

  it("joins a boot in flight, and boots what an earlier host could not", async () => {
    const key = uniqueKey();
    const boot = Promise.withResolvers<void>();
    const first = hosted({ key, takeover: false, booting: () => boot.promise });
    const booting = first.apps.shared();
    const second = hosted({ key, takeover: false });
    const joining = second.apps.shared();
    boot.reject(new Error("no database"));
    await expect(booting).rejects.toThrow("no database");
    await expect(joining).rejects.toThrow("no database");
    expect(second.timeline).toEqual([]);
    await second.apps.shared();
    expect(second.timeline).toEqual(["boot shared", "start shared"]);
    await second.apps.dispose();
  });

  it("waits on dispose for a tenant's app an earlier host is stopping", async () => {
    const key = uniqueKey();
    const stop = Promise.withResolvers<void>();
    const first = hosted({
      key,
      takeover: false,
      tenantApps: { max: 1 },
      stopping: (name) => (name === "acme" ? stop.promise : undefined),
    });
    await first.serve("acme");
    await first.serve("globex");
    const second = hosted({ key, takeover: false });
    const disposing = second.apps.dispose().then(() => first.timeline.push("disposed"));
    await settled();
    expect(first.timeline).not.toContain("disposed");
    stop.resolve();
    await disposing;
    expect(first.timeline.slice(-2)).toEqual(["stop acme", "disposed"]);
  });
});

describe("createHostedApps, the errorText of its apps", () => {
  it("is that of an app running now, shared or a tenant's", async () => {
    const shared = hosted({ errorText: "include" });
    expect(shared.apps.errorText()).toBeUndefined();
    await shared.apps.shared();
    expect(shared.apps.errorText()).toBe("include");
    await shared.apps.dispose();
    expect(shared.apps.errorText()).toBeUndefined();

    const tenants = hosted({ errorText: "include" });
    await tenants.serve("acme");
    expect(tenants.apps.errorText()).toBe("include");
    await tenants.apps.dispose();
    expect(tenants.apps.errorText()).toBeUndefined();
  });

  it("is not that of a boot disposed of before it finished", async () => {
    const boot = Promise.withResolvers<void>();
    const { apps } = hosted({ errorText: "include", booting: () => boot.promise });
    const booting = apps.shared();
    const disposing = apps.dispose();
    boot.resolve();
    await booting;
    await disposing;
    expect(apps.errorText()).toBeUndefined();
  });
});
