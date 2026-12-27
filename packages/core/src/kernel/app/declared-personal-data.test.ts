import { describe, expect, it } from "vitest";
import { resolveConfig } from "../../config/schema.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { memory } from "../../memory/index.ts";
import { gdpr } from "../laws/gdpr.ts";
import {
  type CheckDeclaredPersonalDataArgs,
  checkDeclaredPersonalData,
} from "./declared-personal-data.ts";

const started = async (
  fenceAtStart: CheckDeclaredPersonalDataArgs["fenceAtStart"],
  forgotten: boolean,
) => {
  const done: string[] = [];
  const none = <Part>(part: object = {}) => part as unknown as Part;
  await checkDeclaredPersonalData({
    registry: { aggregates: {}, readModels: {} },
    config: resolveConfig({ storage: memory() }, [gdpr], null),
    aggregates: none({ byName: {} }),
    processes: none({ byName: {}, all: [] }),
    readModels: none({ byName: {} }),
    opened: none({
      personalKeys: { recordedCategories: async () => [] },
      eventStore: {
        recordMarks: async () => {
          done.push("marks recorded");
        },
      },
    }),
    storedTypes: [],
    storedLineageNames: [],
    pendingDeclarations: none({ refresh: async () => undefined, held: () => [] }),
    fenceAtStart,
    tenantForgotten: () => forgotten,
    unreadLedgerCategoriesAtStart: async () => {
      done.push("ledgers read");
      return [];
    },
    thaw: { unlessFrozen: async (work) => work() },
    clock: createFixedClock(),
  });
  return done;
};

describe("checkDeclaredPersonalData", () => {
  it("reads the ledgers and records what the code marks, neither for a tenant forgotten before or during the start", async () => {
    expect(await started("open", false)).toEqual(["ledgers read", "marks recorded"]);
    expect(await started("forgotten", false)).toEqual([]);
    expect(await started("open", true)).toEqual([]);
  });
});
