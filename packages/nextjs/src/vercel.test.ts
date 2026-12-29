import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tenantHolder } from "./host.ts";
import { boots } from "./test-support/config.ts";
import { queue, resetQueue } from "./test-support/queue.ts";
import { deployed } from "./test-support/vercel.ts";
import { POST } from "./vercel.ts";

vi.mock("@vercel/queue", () => import("./test-support/queue.ts"));

const AT = Date.parse("2027-01-10T10:00:00.000Z");
const MESSAGE = { tenant: "acme", at: AT, waits: 0 };

const deliver = (message: unknown = MESSAGE): Promise<Response> =>
  POST(
    new Request("https://shop.example/api/bounda", {
      method: "POST",
      body: JSON.stringify(message),
    }),
  );

const liveIs = (deployment: string) => {
  const asked = vi.fn(
    async () => new Response(null, { headers: { "x-bounda-deployment": deployment } }),
  );
  vi.stubGlobal("fetch", asked);
  return asked;
};

let logged: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  resetQueue();
  deployed();
  vi.stubEnv("BOUNDA_WAKE_ROUTE", "triggered");
  vi.stubEnv("VERCEL_ENV", "production");
  vi.stubEnv("VERCEL_PROJECT_PRODUCTION_URL", "shop.example");
  for (const method of ["log", "info", "warn"] as const) {
    vi.spyOn(console, method).mockReturnValue(undefined);
  }
  logged = vi.spyOn(console, "error").mockReturnValue(undefined);
  boots.tenants.length = 0;
});

afterEach(() => {
  boots.failing = false;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const appOf = async (tenant: string) => {
  const { app, release } = await tenantHolder(undefined)(tenant);
  release();
  return app;
};

describe("POST", () => {
  it.each([
    ["on a server of one's own", "VERCEL", undefined],
    ["when vercel.json does not trigger it, so anyone may call it", "BOUNDA_WAKE_ROUTE", undefined],
    ["when the build says so", "BOUNDA_WAKE_ROUTE", "untriggered"],
  ])("is not there %s", async (_, name, value) => {
    vi.stubEnv(name, value);
    const asked = liveIs("dpl_own");
    expect((await deliver()).status).toBe(404);
    expect(asked).not.toHaveBeenCalled();
    expect(boots.tenants).toEqual([]);
  });

  it("runs what is due in the app of the tenant named", async () => {
    liveIs("dpl_own");
    const app = await appOf("acme");
    const ran = vi.spyOn(app, "runUntilIdle");
    expect((await deliver()).status).toBe(200);
    expect(ran).toHaveBeenCalledOnce();
    expect(queue.retryAfter).toBeUndefined();
    expect(queue.sent).toEqual([]);
    expect(app.config.runtime.role).toBe("web");
  });

  it("passes the message on to the live deployment, which runs it without asking", async () => {
    const asked = liveIs("dpl_next");
    await deliver();
    expect(boots.tenants).toEqual([]);
    expect(queue.sent).toMatchObject([{ to: "dpl_next", message: { ...MESSAGE, forwarded: 1 } }]);
    asked.mockClear();
    await deliver({ ...MESSAGE, tenant: "globex", forwarded: 1 });
    expect(asked).not.toHaveBeenCalled();
    expect(boots.tenants).toEqual(["globex"]);
    expect(queue.sent).toHaveLength(1);
  });

  it("asks again which is live for one passed on to it that failed, as after a rollback", async () => {
    liveIs("dpl_before");
    queue.deliveries = 2;
    await deliver({ ...MESSAGE, forwarded: 1 });
    expect(queue.sent).toMatchObject([{ to: "dpl_before", message: { ...MESSAGE, forwarded: 2 } }]);
  });

  it("runs what is due itself when the live deployment cannot be woken", async () => {
    liveIs("dpl_next");
    queue.failing = new Error("no network");
    await deliver({ ...MESSAGE, tenant: "initech" });
    expect(boots.tenants).toEqual(["initech"]);
    expect(queue.retryAfter).toBeUndefined();
    expect(JSON.stringify(logged.mock.calls)).toContain("the live deployment could not be woken");
  });

  it.each([
    [1, 5],
    [3, 20],
    [20, 300],
  ])(
    "has Vercel try again, after delivery %i in %i seconds, what could not run",
    async (deliveries, seconds) => {
      liveIs("dpl_own");
      boots.failing = true;
      queue.deliveries = deliveries;
      await deliver({ ...MESSAGE, tenant: "umbrella" });
      expect(queue.retryAfter).toBe(seconds);
      const text = JSON.stringify(logged.mock.calls);
      expect(text).toContain("Vercel tries again");
      expect(text).toContain("umbrella");
      expect(text).not.toContain("ada@example.com");
    },
  );
});
