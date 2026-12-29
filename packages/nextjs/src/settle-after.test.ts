import type { BoundaApp, Registry } from "@bounda-dev/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HeldApp } from "./host.ts";
import { settleAfterResponse } from "./settle-after.ts";
import { queue, resetQueue } from "./test-support/queue.ts";
import { deployed } from "./test-support/vercel.ts";

const next = vi.hoisted(() => ({ afterResponse: [] as (() => Promise<void>)[] }));
vi.mock("next/server.js", () => ({
  after: (work: () => Promise<void>) => void next.afterResponse.push(work),
}));
vi.mock("@vercel/queue", () => import("./test-support/queue.ts"));
const { settle } = vi.hoisted(() => ({ settle: vi.fn(async (_app: unknown) => undefined) }));
vi.mock("./settle.ts", () => ({ settle }));

const appOf = (tenant = "acme") =>
  ({ tenant, config: { runtime: { telemetry: {} } } }) as unknown as BoundaApp<Registry>;

const begin = (app: BoundaApp<Registry>, target = "commands.increment") => {
  const release = vi.fn();
  const hold = vi.fn(async (): Promise<HeldApp> => ({ app, release }));
  const ended = settleAfterResponse({ app, target, hold });
  return { hold, release, ended };
};

const request = (app: BoundaApp<Registry>, target?: string) => {
  const begun = begin(app, target);
  begun.ended();
  return begun;
};

const respond = async (): Promise<void> => {
  await Promise.all(next.afterResponse.splice(0).map((work) => work()));
};

beforeEach(() => {
  deployed();
  settle.mockReset();
  resetQueue();
  next.afterResponse.length = 0;
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("settleAfterResponse", () => {
  it("settles the app once the response is sent, and holds it meanwhile", async () => {
    const app = appOf();
    const { hold, release } = request(app);
    expect(hold).not.toHaveBeenCalled();
    settle.mockImplementationOnce(async () => {
      expect(release).not.toHaveBeenCalled();
      return undefined;
    });
    await respond();
    expect(settle).toHaveBeenCalledExactlyOnceWith(app);
    expect(release).toHaveBeenCalledOnce();
  });

  it("does nothing anywhere but on Vercel", () => {
    vi.stubEnv("VERCEL", undefined);
    request(appOf());
    expect(next.afterResponse).toEqual([]);
  });

  it("settles once for all the requests that end together, and once per app", async () => {
    const [acme, globex] = [appOf(), appOf("globex")];
    for (const app of [acme, acme, acme, globex]) request(app);
    await respond();
    expect(settle.mock.calls).toEqual([[acme], [globex]]);
  });

  it("settles again, afterwards, for a request that ended while it did", async () => {
    const app = appOf();
    const first = Promise.withResolvers<undefined>();
    settle.mockImplementationOnce(() => first.promise);
    request(app);
    const responded = respond();
    await vi.waitFor(() => expect(settle).toHaveBeenCalledOnce());
    request(app);
    const later = respond();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settle).toHaveBeenCalledOnce();
    // One that fails keeps nobody from the next.
    vi.spyOn(console, "error").mockReturnValue(undefined);
    first.reject(new Error("no database"));
    await Promise.all([responded, later]);
    expect(settle).toHaveBeenCalledTimes(2);
  });

  it("waits for a call still running when the response is sent, or made after it", async () => {
    const { ended } = begin(appOf());
    const responded = respond();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settle).not.toHaveBeenCalled();
    ended();
    await responded;
    expect(settle).toHaveBeenCalledOnce();
  });

  it.each(["streamPersonalData", "exportTenant"])(
    "leaves alone %s, whose reader may never end it",
    (target) => {
      begin(appOf(), target);
      expect(next.afterResponse).toEqual([]);
    },
  );

  it("leaves alone, for a while, an app that is only read after it settled, unless the read fails", async () => {
    vi.useFakeTimers({ now: 0, toFake: ["Date"] });
    const app = appOf();
    request(app, "queries.counters");
    await respond();
    request(app, "queries.counters");
    await respond();
    expect(settle).toHaveBeenCalledOnce();
    begin(app, "queries.counters").ended(true);
    await respond();
    expect(settle).toHaveBeenCalledTimes(2);
    request(app, "commands.increment");
    await respond();
    vi.setSystemTime(60_000);
    request(app, "queries.counters");
    await respond();
    expect(settle).toHaveBeenCalledTimes(4);
  });

  it("logs, without its text, what kept it from running, lets the app go and asks to be woken", async () => {
    vi.useFakeTimers({ now: 90_000, toFake: ["Date"] });
    const logged = vi.spyOn(console, "error").mockReturnValue(undefined);
    settle.mockRejectedValueOnce(new Error("no row for ada@example.com"));
    const { release } = request(appOf());
    await respond();
    expect(release).toHaveBeenCalledOnce();
    const text = JSON.stringify(logged.mock.calls);
    expect(queue.sent).toMatchObject([{ message: { tenant: "acme", at: 180_000, waits: 0 } }]);
    expect(text).toContain("what is due could not run");
    expect(text).toContain("acme");
    expect(text).not.toContain("ada@example.com");
  });

  it("ends in peace when no wake-up can be left either", async () => {
    vi.spyOn(console, "error").mockReturnValue(undefined);
    settle.mockRejectedValueOnce(new Error("no database"));
    queue.failing = new Error("no network");
    request(appOf());
    await expect(respond()).resolves.toBeUndefined();
  });
});
