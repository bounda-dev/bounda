import { describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import type { LandedForgetLedgerEntry } from "../../adapter/storage/forget-ledger.ts";
import { memory } from "../../memory/index.ts";
import { BOUNDA_AGGREGATE } from "../../modules/bounda-events.ts";
import { address, ordersOf, setup } from "./moves.test-support.ts";

// A ledger that takes no commit while it is told so, only what is about to commit.
const ledgerMissingCommits = () => {
  const store = memory();
  const state = { missing: false };
  const adapter: Adapter = {
    ...store,
    createForgetLedger: async (args) => {
      const ledger = await store.createForgetLedger(args);
      return {
        ...ledger,
        append: async (entries, options) => {
          if (state.missing && entries.some(({ committed }) => committed !== false)) {
            throw new Error("the ledger takes no commit");
          }
          await ledger.append(entries, options);
        },
      };
    },
  };
  const landed = async (): Promise<readonly LandedForgetLedgerEntry[]> =>
    (await store.createForgetLedger({ tenant: "default" })).readLanded({ limit: 10 });
  return { adapter, state, landed };
};

describe("a copy from before two forgettings of a person that reached the ledger the later first, on SQLite (node:sqlite)", () => {
  it.each([1, 8, 400])(
    "destroys what the first one destroyed, though the law keeps its field since, %s days between them",
    async (days) => {
      const { adapter: ledger, state, landed } = ledgerMissingCommits();
      const { adapter, copy, deploy, stopped } = setup(ledger);
      const first = await deploy(adapter, address("contact"));
      await first.order();
      await first.pass(0.01);
      const before = copy();
      state.missing = true;
      await first.forget("c-1");
      await first.app.stop();
      stopped(days);
      const live = await deploy(adapter, address("invoices"));
      await live.order();
      state.missing = false;
      await live.forget("c-1");
      await live.pass(1);
      const asked = (await landed()).map(({ forgottenAt }) => forgottenAt);
      expect(asked).toHaveLength(2);
      expect(asked).toEqual([...asked].sort().reverse());
      expect(await ordersOf(adapter)).toEqual([["gone"], ["invoices, kept"]]);
      await live.app.stop();

      const restored = await deploy(before, address("invoices"));
      await restored.pass(1);
      expect(await ordersOf(before)).toEqual([["gone"]]);
      expect(await restored.exports("the address")).toBe(false);
    },
  );

  it("redacts what was corrected before the first one", async () => {
    const { adapter: ledger, state } = ledgerMissingCommits();
    const { adapter, copy, deploy } = setup(ledger);
    const live = await deploy(adapter, address("contact"));
    await live.order();
    await live.pass(0.01);
    const before = copy();
    state.missing = true;
    await live.redact("address");
    await live.forget("c-1");
    await live.app.stop();
    const later = await deploy(adapter, address("contact"));
    await later.order();
    state.missing = false;
    await later.forget("c-1");
    await later.pass(1);
    const told = async (store: Adapter) => {
      const { events } = await (await store.createStorage()).eventStore.load({
        aggregateType: BOUNDA_AGGREGATE,
        aggregateId: "c-1",
      });
      return events.map(({ type }) => type);
    };
    expect(await told(adapter)).toEqual([
      "PersonalDataRedacted",
      "PersonalDataForgotten",
      "PersonalDataForgotten",
    ]);
    await later.app.stop();
    const restored = await deploy(before, address("contact"));
    await restored.pass(1);
    expect((await told(before)).slice(0, 2)).toEqual([
      "PersonalDataRedacted",
      "PersonalDataForgotten",
    ]);
  });
});
