import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AppendForgetLedgerOptions,
  ForgetLedger,
  ForgetLedgerEntry,
} from "../../adapter/storage/forget-ledger.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { createMemoryForgetLedgers } from "../../memory/forget-ledger.ts";
import {
  FORGET_LEDGER_LANDED,
  FORGET_LEDGER_STORE_MARK,
  landedCursorOf,
  landedRowIn,
  landedRowOf,
  landingLedger,
  scopedForgetLedger,
  storeScopeOf,
} from "./landing.ts";

const AT = new Date("2026-11-29T12:00:00.000Z");

const entry = (eventId: string): ForgetLedgerEntry => ({
  personId: `p-${eventId}`,
  eventId,
  forgottenAt: AT.toISOString(),
  categories: null,
  reason: "requested",
});

// A ledger that records what each append was given, and settles each one when told.
const recording = (delayMs?: number) => {
  const inner = createMemoryForgetLedgers().ledgerOf("acme");
  const given: (AppendForgetLedgerOptions | undefined)[] = [];
  const pending: (() => void)[] = [];
  let holding = false;
  const ledger: ForgetLedger = {
    ...inner,
    ...(delayMs === undefined ? {} : { visibilityDelayMs: delayMs }),
    append: async (entries, options) => {
      given.push(options);
      if (holding) await new Promise<void>((resolve) => pending.push(resolve));
      await inner.append(entries, options);
    },
  };
  return {
    ledger,
    given,
    hold: () => {
      holding = true;
    },
    release: () => {
      holding = false;
      for (const resume of pending.splice(0)) resume();
    },
  };
};

const checkpointsAt = (rows: Record<string, number>) => () => ({
  get: async (name: string) => rows[name] ?? 0,
});

describe("where the database reads a ledger's store from", () => {
  it("tells the row of the store by the highest value of its mark, none for a store without one", async () => {
    const ledger = createMemoryForgetLedgers().ledgerOf("acme");
    expect(await landedRowIn(ledger)).toBeNull();
    expect(await landedCursorOf(ledger, { get: async () => 9 })).toBe(0);
    await ledger.raiseMark(FORGET_LEDGER_STORE_MARK, { value: 3, raisedAt: AT.toISOString() });
    await ledger.raiseMark(FORGET_LEDGER_STORE_MARK, { value: 8, raisedAt: AT.toISOString() });
    await ledger.raiseMark(FORGET_LEDGER_STORE_MARK, { value: 5, raisedAt: AT.toISOString() });
    expect(await landedRowIn(ledger)).toBe(landedRowOf(8));
    expect(landedRowOf(8)).toBe(`${FORGET_LEDGER_LANDED}@8`);
    expect(
      await landedCursorOf(ledger, {
        get: async (name) => (name === landedRowOf(8) ? 42 : 1),
      }),
    ).toBe(42);
    // A database without Bounda's tables has read nothing.
    expect(await landedCursorOf(ledger, null)).toBe(0);
  });

  it("raises a mark for a store that has none, once, and keeps the highest it knows of", async () => {
    const { ledger } = recording();
    const { landing } = landingLedger({
      ledger,
      checkpoints: checkpointsAt({}),
      clock: createFixedClock(AT),
    });
    const row = await landing.row();
    const raised = await ledger.readMark(FORGET_LEDGER_STORE_MARK);
    expect(raised).toHaveLength(1);
    expect(raised[0]?.raisedAt).toBe(AT.toISOString());
    const [{ value } = { value: 0 }] = raised;
    expect(value).toBeGreaterThanOrEqual(1);
    expect(value).toBeLessThanOrEqual(2 ** 40);
    expect(row).toBe(landedRowOf(value));
    expect(await landing.row()).toBe(row);
    expect(await ledger.readMark(FORGET_LEDGER_STORE_MARK)).toHaveLength(1);
    // Another instance's higher value wins once it shows.
    await ledger.raiseMark(FORGET_LEDGER_STORE_MARK, {
      value: value + 1,
      raisedAt: AT.toISOString(),
    });
    expect(await landing.row()).toBe(landedRowOf(value + 1));
  });

  it("renews the store past every value it knows of, its own unshown one too", async () => {
    const inner = createMemoryForgetLedgers().ledgerOf("acme");
    let shows = true;
    const ledger: ForgetLedger = {
      ...inner,
      readMark: async (name) => (shows ? inner.readMark(name) : []),
    };
    const { landing } = landingLedger({
      ledger,
      checkpoints: checkpointsAt({}),
      clock: createFixedClock(AT),
    });
    await inner.raiseMark(FORGET_LEDGER_STORE_MARK, { value: 2 ** 41, raisedAt: AT.toISOString() });
    await landing.renew();
    const [renewed] = await inner.readMark(FORGET_LEDGER_STORE_MARK);
    expect(renewed?.value).toBeGreaterThan(2 ** 41);
    expect(renewed?.value).toBeLessThanOrEqual(2 ** 41 + 2 ** 32);
    // What it raised, though the reads do not show it yet.
    shows = false;
    expect(await landing.row()).toBe(landedRowOf(renewed?.value ?? 0));
    await landing.renew();
    shows = true;
    const [again] = await inner.readMark(FORGET_LEDGER_STORE_MARK);
    expect(again?.value).toBeGreaterThan(renewed?.value ?? 0);
  });

  it("reads the store from the first and keeps nothing of where while it refuses a mark", async () => {
    const inner = createMemoryForgetLedgers().ledgerOf("acme");
    let refusing = true;
    const ledger: ForgetLedger = {
      ...inner,
      raiseMark: async (name, mark) => {
        if (refusing) throw new Error("frozen");
        await inner.raiseMark(name, mark);
      },
    };
    const { landing } = landingLedger({
      ledger,
      checkpoints: checkpointsAt({}),
      clock: createFixedClock(AT),
    });
    expect(await landing.row()).toBeNull();
    await expect(landing.renew()).rejects.toThrow("frozen");
    refusing = false;
    expect(await landing.row()).toMatch(/^forget-ledger:landed@\d+$/);
  });
});

describe("a ledger whose writes land past what the database read", () => {
  it("lands each write past the database's highest landing read, or past the one it is given if higher", async () => {
    const { ledger, given } = recording();
    const rows = { [FORGET_LEDGER_LANDED]: 500 };
    const landed = landingLedger({
      ledger,
      checkpoints: checkpointsAt(rows),
      clock: createFixedClock(AT),
    });
    await landed.ledger.append([entry("e-1")]);
    await landed.ledger.append([entry("e-2")], { landedAfter: 900 });
    await landed.ledger.append([entry("e-3")], { landedAfter: 100 });
    expect(given).toEqual([{ landedAfter: 500 }, { landedAfter: 900 }, { landedAfter: 500 }]);
    expect(
      ((await landed.ledger.readLanded?.({ limit: 10 })) ?? []).every(({ landed: at }) => at > 500),
    ).toBe(true);
  });

  it("hands every other call to the ledger it wraps, and leaves out what it lacks", async () => {
    const inner = createMemoryForgetLedgers().ledgerOf("acme");
    const closed: string[] = [];
    const ledger: ForgetLedger = {
      ...inner,
      storeId: "store",
      visibilityDelayMs: 5,
      close: async () => {
        closed.push("closed");
      },
    };
    const landed = landingLedger({
      ledger,
      checkpoints: checkpointsAt({}),
      clock: createFixedClock(AT),
    }).ledger;
    expect(landed.storeId).toBe("store");
    expect(landed.visibilityDelayMs).toBe(5);
    expect(landed.fence).toBe(inner.fence);
    await landed.append([entry("e-1")]);
    expect((await landed.read({ limit: 10 })).map(({ eventId }) => eventId)).toEqual(["e-1"]);
    expect((await landed.readLanded?.({ limit: 10 }))?.map(({ eventId }) => eventId)).toEqual([
      "e-1",
    ]);
    await landed.raiseMark("m", { value: 2, raisedAt: AT.toISOString() });
    expect(await landed.readMark("m")).toEqual([{ value: 2, raisedAt: AT.toISOString() }]);
    await landed.pruneMarks?.("m", "2027-01-01T00:00:00.000Z");
    expect(await landed.readMark("m")).toEqual([{ value: 2, raisedAt: AT.toISOString() }]);
    await landed.prune?.({ before: "2027-01-01T00:00:00.000Z" });
    expect(await landed.read({ limit: 10 })).toEqual([]);
    await landed.append([entry("e-2")]);
    expect(await landed.clear()).toBe(true);
    expect(await landed.read({ limit: 10 })).toEqual([]);
    await landed.close?.();
    expect(closed).toEqual(["closed"]);
    const { readLanded: _, prune: __, pruneMarks: ___, ...bare } = inner;
    const plain = landingLedger({
      ledger: bare,
      checkpoints: checkpointsAt({}),
      clock: createFixedClock(AT),
    }).ledger;
    for (const member of [
      "readLanded",
      "prune",
      "pruneMarks",
      "close",
      "storeId",
      "visibilityDelayMs",
    ]) {
      expect(Object.keys(plain)).not.toContain(member);
    }
  });

  it("leaves the cursor free on a ledger whose reads show every write at once", async () => {
    const { ledger, hold, release } = recording();
    const clock = createFixedClock(AT);
    const landed = landingLedger({ ledger, checkpoints: checkpointsAt({}), clock });
    expect(landed.landing.cap()).toBe(Number.POSITIVE_INFINITY);
    hold();
    const appending = landed.ledger.append([entry("e-1")]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(landed.landing.cap()).toBe(Number.POSITIVE_INFINITY);
    release();
    await appending;
  });

  it("holds the cursor on a ledger whose reads lag for its delay after the start, and behind each write of its own until its delay after it settled", async () => {
    const { ledger, hold, release } = recording(60_000);
    const clock = createFixedClock(AT);
    const rows: Record<string, number> = { [FORGET_LEDGER_LANDED]: 700 };
    const landed = landingLedger({ ledger, checkpoints: checkpointsAt(rows), clock });
    expect(landed.landing.cap()).toBe(Number.NEGATIVE_INFINITY);
    clock.advance(59_999);
    expect(landed.landing.cap()).toBe(Number.NEGATIVE_INFINITY);
    clock.advance(1);
    expect(landed.landing.cap()).toBe(Number.POSITIVE_INFINITY);
    hold();
    const first = landed.ledger.append([entry("e-1")]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(landed.landing.cap()).toBe(700);
    rows[FORGET_LEDGER_LANDED] = 900;
    const second = landed.ledger.append([entry("e-2")]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(landed.landing.cap()).toBe(700);
    release();
    await Promise.all([first, second]);
    clock.advance(59_999);
    expect(landed.landing.cap()).toBe(700);
    clock.advance(1);
    expect(landed.landing.cap()).toBe(Number.POSITIVE_INFINITY);
  });

  it("holds the cursor while it reads where an append lands past, and behind an append that failed, which may land still", async () => {
    const inner = createMemoryForgetLedgers().ledgerOf("acme");
    const ledger: ForgetLedger = {
      ...inner,
      visibilityDelayMs: 60_000,
      append: async () => {
        throw new Error("down");
      },
    };
    const clock = createFixedClock(AT);
    let resume: (value: number) => void = () => undefined;
    const landed = landingLedger({
      ledger,
      checkpoints: () => ({ get: () => new Promise<number>((resolve) => (resume = resolve)) }),
      clock,
    });
    clock.advance(60_000);
    expect(landed.landing.cap()).toBe(Number.POSITIVE_INFINITY);
    const appending = landed.ledger.append([entry("e-1")]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(landed.landing.cap()).toBe(Number.NEGATIVE_INFINITY);
    resume(300);
    await expect(appending).rejects.toThrow("down");
    expect(landed.landing.cap()).toBe(300);
  });
});

describe("the store of a configuration", () => {
  it("keeps the store's mark under a name of the configuration's, so a copy another names is a store apart", async () => {
    const inner = createMemoryForgetLedgers().ledgerOf("acme");
    const named = scopedForgetLedger(inner, "a");
    const copy = scopedForgetLedger(inner, "b");
    const at = AT.toISOString();
    await named.raiseMark(FORGET_LEDGER_STORE_MARK, { value: 3, raisedAt: at });
    expect(await landedRowIn(named)).toBe(landedRowOf(3));
    expect(await landedRowIn(copy)).toBeNull();
    expect(await landedRowIn(inner)).toBeNull();
    expect(await inner.readMark(`${FORGET_LEDGER_STORE_MARK}:a`)).toEqual([
      { value: 3, raisedAt: at },
    ]);
    // Every other mark is the store's own.
    await named.raiseMark("restore:generation", { value: 4, raisedAt: at });
    expect(await copy.readMark("restore:generation")).toEqual([{ value: 4, raisedAt: at }]);
    await named.raiseMark(FORGET_LEDGER_STORE_MARK, {
      value: 2,
      raisedAt: "2026-11-29T11:00:00.000Z",
    });
    await named.pruneMarks?.(FORGET_LEDGER_STORE_MARK, "2026-11-30T00:00:00.000Z");
    expect(await named.readMark(FORGET_LEDGER_STORE_MARK)).toEqual([{ value: 3, raisedAt: at }]);
    expect(scopedForgetLedger(inner, "")).toBe(inner);
  });

  it("hands every other call to the ledger it wraps, the one it gives another tenant scoped alike", async () => {
    const ledgers = createMemoryForgetLedgers();
    const inner = ledgers.ledgerOf("acme");
    const closed: string[] = [];
    const ledger: ForgetLedger = {
      ...inner,
      storeId: "store",
      visibilityDelayMs: 5,
      forTenant: async (tenant) => ledgers.ledgerOf(tenant),
      close: async () => {
        closed.push("closed");
      },
    };
    const scoped = scopedForgetLedger(ledger, "a");
    expect(scoped.storeId).toBe("store");
    expect(scoped.visibilityDelayMs).toBe(5);
    expect(scoped.fence).toBe(inner.fence);
    await scoped.append([entry("e-1")], { landedAfter: 10 ** 18 });
    expect((await scoped.readLanded?.({ limit: 10 }))?.[0]?.landed).toBe(10 ** 18 + 1);
    expect((await scoped.read({ limit: 10 })).map(({ eventId }) => eventId)).toEqual(["e-1"]);
    expect(await scoped.tenants?.()).toEqual(["acme"]);
    const other = await scoped.forTenant?.("other");
    await other?.raiseMark(FORGET_LEDGER_STORE_MARK, { value: 9, raisedAt: AT.toISOString() });
    expect(await ledgers.ledgerOf("other").readMark(`${FORGET_LEDGER_STORE_MARK}:a`)).toHaveLength(
      1,
    );
    await scoped.prune?.({ before: "2027-01-01T00:00:00.000Z" });
    expect(await scoped.read({ limit: 10 })).toEqual([]);
    expect(await scoped.clear()).toBe(true);
    await scoped.close?.();
    expect(closed).toEqual(["closed"]);
    const { readLanded: _, prune: __, pruneMarks: ___, tenants: ____, ...bare } = inner;
    const plain = scopedForgetLedger(bare, "a");
    for (const member of [
      "readLanded",
      "prune",
      "pruneMarks",
      "tenants",
      "forTenant",
      "close",
      "storeId",
      "visibilityDelayMs",
    ]) {
      expect(Object.keys(plain)).not.toContain(member);
    }
  });

  it("names the store by an adapter's kind and options, or a definition's storeId as text, and none for memory", () => {
    const sqlite = { kind: "bounda-adapter", name: "sqlite", options: { path: "./a.db" } };
    const scope = storeScopeOf(sqlite, {});
    expect(scope).toMatch(/^[0-9a-z]+$/);
    expect(scope).not.toContain("a.db");
    expect(storeScopeOf({ ...sqlite }, {})).toBe(scope);
    expect(storeScopeOf({ ...sqlite, options: { path: "./b.db" } }, {})).not.toBe(scope);
    expect(storeScopeOf({ ...sqlite, name: "postgresql" }, {})).not.toBe(scope);
    expect(storeScopeOf({ kind: "bounda-adapter", name: "memory", options: {} }, {})).toBe("");
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(storeScopeOf({ ...sqlite, options: circular }, {})).toBe("");
    // An adapter's store is named by its configuration alone, whatever its ledger tells.
    expect(storeScopeOf({ ...sqlite, options: circular }, { storeId: "text" })).toBe("");
    const definition = { kind: "bounda-forget-ledger" };
    expect(storeScopeOf(definition, { storeId: "kv:A" })).toMatch(/^[0-9a-z]+$/);
    expect(storeScopeOf(definition, { storeId: "kv:A" })).not.toBe(
      storeScopeOf(definition, { storeId: "kv:B" }),
    );
    expect(storeScopeOf(definition, { storeId: {} })).toBe("");
    expect(storeScopeOf(definition, {})).toBe("");
    // FNV-1a of the empty text.
    expect(storeScopeOf(definition, { storeId: "" })).toBe(0xcbf29ce484222325n.toString(36));
  });
});

describe("the value a store's mark is raised to", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const drawing = (high: number, low: number): void => {
    vi.spyOn(crypto, "getRandomValues").mockImplementation(
      <T extends ArrayBufferView | null>(array: T): T => {
        if (array instanceof Uint32Array) array.set([high, low]);
        return array;
      },
    );
  };

  it("spreads a new store's over forty bits, from one to two to the fortieth", async () => {
    for (const [high, low, value] of [
      [0, 0, 1],
      [255, 2 ** 32 - 1, 2 ** 40],
      [256 + 3, 5, 3 * 2 ** 32 + 6],
    ] as const) {
      drawing(high, low);
      const inner = createMemoryForgetLedgers().ledgerOf("acme");
      const { landing } = landingLedger({
        ledger: inner,
        checkpoints: checkpointsAt({}),
        clock: createFixedClock(AT),
      });
      expect(await landing.row()).toBe(landedRowOf(value));
    }
  });

  it("steps a renewed store's past the highest by one to two to the thirty-second", async () => {
    const inner = createMemoryForgetLedgers().ledgerOf("acme");
    const { landing } = landingLedger({
      ledger: inner,
      checkpoints: checkpointsAt({}),
      clock: createFixedClock(AT),
    });
    await inner.raiseMark(FORGET_LEDGER_STORE_MARK, { value: 1_000, raisedAt: AT.toISOString() });
    drawing(255, 0);
    await landing.renew();
    expect(await landing.row()).toBe(landedRowOf(1_001));
    drawing(7, 2 ** 32 - 1);
    await landing.renew();
    expect(await landing.row()).toBe(landedRowOf(1_001 + 2 ** 32));
  });
});

describe("the store of a forgotten tenant", () => {
  it("raises no mark once the tenant is known forgotten, read from the first, and renews nothing", async () => {
    const inner = createMemoryForgetLedgers().ledgerOf("acme");
    let forgotten = true;
    const { landing } = landingLedger({
      ledger: inner,
      checkpoints: checkpointsAt({}),
      clock: createFixedClock(AT),
      raises: () => !forgotten,
    });
    expect(await landing.row()).toBeNull();
    await landing.renew();
    expect(await inner.readMark(FORGET_LEDGER_STORE_MARK)).toEqual([]);
    // A mark the store holds already is read all the same.
    await inner.raiseMark(FORGET_LEDGER_STORE_MARK, { value: 4, raisedAt: AT.toISOString() });
    expect(await landing.row()).toBe(landedRowOf(4));
    forgotten = false;
    await landing.renew();
    expect(await inner.readMark(FORGET_LEDGER_STORE_MARK)).toHaveLength(2);
  });
});
