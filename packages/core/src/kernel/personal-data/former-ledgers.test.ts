import { describe, expect, it } from "vitest";
import type { ForgetLedger } from "../../adapter/storage/forget-ledger.ts";
import { memory } from "../../memory/index.ts";
import { defineForgetLedger, type ForgetLedgerSource, storeOf } from "./forget-ledger.ts";
import { createFormerLedgers } from "./former-ledgers.ts";
import { landedRowOf } from "./landing.ts";
import { DEFAULT_TENANT } from "./tenant-keys.ts";

// Every source a store of its own, unless it says which by `storeId`.
const sourceOf = (name: string, storeId?: string): ForgetLedgerSource =>
  defineForgetLedger(async () => ({
    ...(await memory().createForgetLedger({ tenant: DEFAULT_TENANT })),
    ...(storeId === undefined ? {} : { storeId }),
    // The test's name for it.
    toString: () => name,
  }));

const opening = (sources: readonly ForgetLedgerSource[], named: unknown = null) => {
  const opens: string[] = [];
  const closes: string[] = [];
  const failing = new Set<string>();
  const former = createFormerLedgers({
    sources,
    named,
    open: async (source) => {
      const name = String(sources.indexOf(source));
      opens.push(name);
      if (failing.has(name)) throw new Error(`${name} unreachable`);
      const ledger = await (source.kind === "bounda-forget-ledger"
        ? source.create({ env: {}, tenant: DEFAULT_TENANT })
        : source.createForgetLedger({ tenant: DEFAULT_TENANT }));
      return {
        ...ledger,
        close: async () => {
          closes.push(name);
          if (name === "2") throw new Error("2 would not close");
        },
      } satisfies ForgetLedger;
    },
    former: (ledger) => ({
      ledger,
      landing: {
        row: async () => landedRowOf(1),
        renew: async () => undefined,
        cap: () => Number.POSITIVE_INFINITY,
      },
    }),
  });
  return { former, opens, closes, failing };
};

describe("the former stores an app reads", () => {
  it("opens each store once, the same object every call, a store named twice or the one in force once at most", async () => {
    const sources = [sourceOf("a"), sourceOf("b", "shared"), sourceOf("c", "shared")];
    const { former, opens, closes } = opening([...sources, sourceOf("d", "named")], "named");
    const first = await former.opened();
    expect(first.failure).toBeNull();
    expect(first.ledgers).toHaveLength(2);
    expect(opens).toEqual(["0", "1", "2", "3"]);
    // The copies of a store opened already are read no more, and closed with the rest.
    expect(closes).toEqual([]);
    const again = await former.opened();
    expect(again.ledgers).toEqual(first.ledgers);
    expect(again.ledgers[0]).toBe(first.ledgers[0]);
    expect(opens).toHaveLength(4);
    await expect(former.close()).rejects.toThrow("2 would not close");
    expect(closes).toEqual(["0", "1", "2", "3"]);
  });

  it("skips, without opening it, a source of a store opened already or of the one in force", async () => {
    const twice = sourceOf("a");
    const { former, opens } = opening([twice, twice]);
    expect((await former.opened()).ledgers).toHaveLength(1);
    expect(opens).toEqual(["0"]);
    const inForce = sourceOf("in force");
    const named = opening([inForce], storeOf(inForce));
    expect((await named.former.opened()).ledgers).toEqual([]);
    expect(named.opens).toEqual([]);
  });

  it("tries a source that failed again at the next call, keeping those opened, and opens each once though called twice at a time", async () => {
    const { former, opens, failing } = opening([sourceOf("a"), sourceOf("b")]);
    failing.add("0");
    const [first, second] = await Promise.all([former.opened(), former.opened()]);
    expect(first.failure?.error).toMatchObject({ message: "0 unreachable" });
    expect(first.ledgers).toHaveLength(1);
    expect(second.ledgers).toEqual(first.ledgers);
    expect(opens).toEqual(["0", "1", "0"]);
    failing.clear();
    const third = await former.opened();
    expect(third.failure).toBeNull();
    expect(third.ledgers).toHaveLength(2);
    expect(opens).toEqual(["0", "1", "0", "0"]);
  });

  it("closes every store opened, and rejects with the first that would not close once all are tried", async () => {
    const { former, closes } = opening([
      sourceOf("a"),
      sourceOf("b"),
      sourceOf("c"),
      sourceOf("d"),
    ]);
    await former.opened();
    await expect(former.close()).rejects.toThrow("2 would not close");
    expect(closes).toEqual(["0", "1", "2", "3"]);
    // Nothing is read or opened once closed.
    expect((await former.opened()).ledgers).toEqual([]);
    await expect(former.close()).resolves.toBeUndefined();
    expect(closes).toHaveLength(4);
  });

  it("skips, without opening it, an adapter of the kind and options of one opened already", async () => {
    const adapterOf = (): ForgetLedgerSource =>
      ({
        kind: "bounda-adapter",
        name: "sqlite",
        options: { path: "./ledger/former.db" },
        createForgetLedger: () => memory().createForgetLedger({ tenant: DEFAULT_TENANT }),
      }) as unknown as ForgetLedgerSource;
    const { former, opens } = opening([adapterOf(), adapterOf()]);
    expect((await former.opened()).ledgers).toHaveLength(1);
    expect(opens).toEqual(["0"]);
  });

  it("opens nothing more once closed, a source that failed before included, and closes a store without close", async () => {
    const sources = [sourceOf("a"), sourceOf("b")];
    const former = createFormerLedgers({
      sources,
      named: null,
      open: async (source) => {
        if (source === sources[0]) throw new Error("unreachable");
        const { close: _, ...ledger } = await memory().createForgetLedger({
          tenant: DEFAULT_TENANT,
        });
        return ledger;
      },
      former: (ledger) => ({
        ledger,
        landing: {
          row: async () => landedRowOf(1),
          renew: async () => undefined,
          cap: () => Number.POSITIVE_INFINITY,
        },
      }),
    });
    expect((await former.opened()).ledgers).toHaveLength(1);
    await expect(former.close()).resolves.toBeUndefined();
    expect(await former.opened()).toStrictEqual({ ledgers: [], failure: null });
  });
});
