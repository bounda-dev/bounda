import { describe, expect, it } from "vitest";
import type { StoredEvent } from "../../contracts/event.ts";
import { memory } from "../../memory/index.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import { createGiving, givenKnownMark, givesOthers } from "./given-to-others.ts";

const naming = (person: string | null) => ({ person, fields: ["name"], categories: {} });

const aggregatesOf = (personal: ReturnType<typeof naming> | null) =>
  ({
    byName: {
      customer: {
        lineage: new Map(),
        eventsByType: { Referred: { personal }, Moved: { personal } },
      },
    },
  }) as unknown as AggregatesRuntime;

const event = (payload: unknown, type = "Referred"): StoredEvent =>
  ({ aggregateType: "customer", aggregateId: "agg", type, payload }) as StoredEvent;

const TYPE = "customer.Referred";

const table = async (known = true) => {
  const { checkpointStore } = await memory().createStorage();
  if (known) await checkpointStore.set(givenKnownMark("people"), 1);
  return {
    // A batch in which each event gives a value to a row of the person beside it.
    batch: async (
      aggregates: AggregatesRuntime,
      ...given: readonly (readonly [StoredEvent, string | null])[]
    ) => {
      const giving = createGiving({ readModel: "people", aggregates });
      for (const [of, person] of given) giving.onGiven(of, person);
      await giving.note(checkpointStore);
    },
    gives: async (aggregates: AggregatesRuntime, type = TYPE) =>
      givesOthers({ rows: await checkpointStore.list(), readModel: "people", aggregates })(type),
  };
};

const byReferrer = aggregatesOf(naming("referrerId"));
const ana = event({ referrerId: "ana", customerId: "bo" });

describe("givesOthers", () => {
  it("is so of a type that gave a value to a row of someone else, whatever it gave before or since", async () => {
    const { batch, gives } = await table();
    await batch(byReferrer, [ana, "ana"]);
    expect(await gives(byReferrer)).toBe(false);
    await batch(byReferrer, [ana, "ana"], [ana, "bo"], [ana, "ana"]);
    expect(await gives(byReferrer)).toBe(true);
    await batch(byReferrer, [ana, "ana"]);
    expect(await gives(byReferrer)).toBe(true);
    expect(await gives(byReferrer, "customer.Moved")).toBe(false);
  });

  it("is so where nothing tells whose the row is, or whom the event names", async () => {
    for (const [aggregates, given, person] of [
      [byReferrer, ana, null],
      [byReferrer, event({ customerId: "bo" }), "bo"],
      [byReferrer, event("unreadable"), "bo"],
      [aggregatesOf(null), ana, "ana"],
    ] as const) {
      const { batch, gives } = await table();
      await batch(aggregates, [given, person]);
      expect(await gives(byReferrer)).toBe(true);
    }
  });

  it("goes by the id of the aggregate where the marks name no field", async () => {
    const byId = aggregatesOf(naming(null));
    const { batch, gives } = await table();
    await batch(byId, [ana, "agg"]);
    expect(await gives(byId)).toBe(false);
  });

  it("is so once the marks say another field names the person", async () => {
    const { batch, gives } = await table();
    await batch(aggregatesOf(naming("customerId")), [ana, "bo"]);
    expect(await gives(byReferrer)).toBe(true);
    expect(await gives(aggregatesOf(null))).toBe(true);
  });

  it("is so of any type for a table that never noted it", async () => {
    const { gives } = await table(false);
    expect(await gives(byReferrer)).toBe(true);
  });
});
