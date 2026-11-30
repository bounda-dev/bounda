import { describe, expect, it } from "vitest";
import type { ForgetLedger } from "../../adapter/storage/forget-ledger.ts";
import { memory } from "../../memory/index.ts";
import { defineForgetLedger, type ForgetLedgerSource } from "./forget-ledger.ts";
import { namesFormer } from "./ledger-prune.ts";
import { DEFAULT_TENANT } from "./tenant-keys.ts";

// A definition made anew, as a configuration resolved again for a tenant makes it, of a store
// `storeId` tells.
const definitionOf = (storeId: string): ForgetLedgerSource =>
  defineForgetLedger(async () => ({
    ...(await memory().createForgetLedger({ tenant: DEFAULT_TENANT })),
    storeId,
  }));

const probing = () => {
  const opened: string[] = [];
  const closed: string[] = [];
  const open = async (source: ForgetLedgerSource): Promise<ForgetLedger> => {
    if (source.kind !== "bounda-forget-ledger") throw new Error("not a definition");
    const ledger = await source.create({ env: {}, tenant: DEFAULT_TENANT });
    const id = String(ledger.storeId);
    opened.push(id);
    if (id === "unopenable") throw new Error("unreachable");
    // A store with nothing to close.
    if (id === "b") {
      const { close: _, ...unclosed } = ledger;
      return unclosed;
    }
    return {
      ...ledger,
      close: async () => {
        closed.push(id);
        throw new Error("would not close");
      },
    };
  };
  return { opened, closed, open };
};

describe("whether a configuration names a store among its former ledgers", () => {
  it("tells it by the source itself, opening nothing", async () => {
    const source = definitionOf("a");
    const { opened, open } = probing();
    expect(await namesFormer({ sources: [source], source, ledger: { storeId: "a" }, open })).toBe(
      true,
    );
    expect(opened).toEqual([]);
  });

  it("tells it by the storeId each opens, closing each, though the definitions are other objects", async () => {
    const { opened, closed, open } = probing();
    expect(
      await namesFormer({
        sources: [definitionOf("unopenable"), definitionOf("b"), definitionOf("a")],
        source: definitionOf("a"),
        ledger: { storeId: "a" },
        open,
      }),
    ).toBe(true);
    expect(opened).toEqual(["unopenable", "b", "a"]);
    expect(closed).toEqual(["a"]);
    expect(
      await namesFormer({
        sources: [definitionOf("b")],
        source: definitionOf("a"),
        ledger: { storeId: "a" },
        open,
      }),
    ).toBe(false);
  });
});
