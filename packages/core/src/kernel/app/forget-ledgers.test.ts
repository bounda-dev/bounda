import { describe, expect, it } from "vitest";
import { systemClock } from "../../contracts/clock.ts";
import { createMemoryForgetLedgers } from "../../memory/forget-ledger.ts";
import { boundForgetLedger, defineForgetLedger } from "../personal-data/forget-ledger.ts";
import { type OpenLedgerInForceArgs, openLedgerInForce, restoreMarksOf } from "./forget-ledgers.ts";

const RAISED = "2026-11-01T00:00:00.000Z";
const LATER = "2026-12-01T00:00:00.000Z";

describe("restoreMarksOf", () => {
  const marksOver = ({ prunes = true }: { readonly prunes?: boolean } = {}) => {
    const { pruneMarks, ...rest } = createMemoryForgetLedgers().ledgerOf("acme");
    const ledgerStore = boundForgetLedger({
      ledger: prunes && pruneMarks !== undefined ? { ...rest, pruneMarks } : rest,
      timeoutMs: 1000,
      clock: systemClock,
    });
    let forgotten = false;
    const marks = restoreMarksOf({ ledgerStore, tenantForgotten: () => forgotten });
    if (marks === null) throw new Error("The ledger has marks");
    return {
      marks,
      ledgerStore,
      forget: () => {
        forgotten = true;
      },
    };
  };

  it("has none without a ledger", () => {
    expect(restoreMarksOf({ ledgerStore: undefined, tenantForgotten: () => false })).toBeNull();
  });

  it("raises, reads and prunes the ledger's marks", async () => {
    const { marks, ledgerStore } = marksOver();
    await marks.raiseMark("m", { value: 1, raisedAt: RAISED });
    await marks.raiseMark("m", { value: 2, raisedAt: RAISED });
    await marks.raiseMark("m", { value: 3, raisedAt: LATER });
    expect((await marks.readMark("m")).map(({ value }) => value)).toEqual([3, 2, 1]);
    await marks.pruneMarks?.("m", LATER);
    expect((await ledgerStore.readMark("m")).map(({ value }) => value)).toEqual([3, 2]);
  });

  it("neither reads, raises nor prunes a mark once the tenant is forgotten", async () => {
    const { marks, ledgerStore, forget } = marksOver();
    await marks.raiseMark("m", { value: 1, raisedAt: RAISED });
    await marks.raiseMark("m", { value: 2, raisedAt: RAISED });
    await marks.raiseMark("m", { value: 3, raisedAt: LATER });
    forget();
    expect(await marks.readMark("m")).toEqual([]);
    await marks.raiseMark("m", { value: 4, raisedAt: LATER });
    await marks.pruneMarks?.("m", LATER);
    expect((await ledgerStore.readMark("m")).map(({ value }) => value)).toEqual([3, 2, 1]);
  });

  it("prunes nothing over a ledger that cannot", () => {
    expect(Object.hasOwn(marksOver({ prunes: false }).marks, "pruneMarks")).toBe(false);
  });
});

describe("openLedgerInForce", () => {
  it("gives up telling where a ledger that hangs is read from, as any other call to it", async () => {
    const inner = createMemoryForgetLedgers().ledgerOf("acme");
    const opened = await openLedgerInForce({
      config: {
        runtime: {
          personalData: {
            forgetLedger: {
              store: defineForgetLedger(async () => ({
                ...inner,
                readMark: () => new Promise<never>(() => undefined),
              })),
              timeoutMs: 10,
              keepForMs: null,
              reconcileEveryMs: null,
            },
          },
        },
      },
      env: {},
      tenant: "acme",
      tenantForgotten: () => false,
      closing: () => undefined,
      clock: systemClock,
    } as unknown as OpenLedgerInForceArgs);
    await expect(opened?.landing.row()).rejects.toMatchObject({
      code: "FORGET_LEDGER_TIMEOUT",
      operation: "readMark",
    });
  });
});
