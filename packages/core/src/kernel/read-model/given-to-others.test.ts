import { describe, expect, it } from "vitest";
import type { StoredEvent } from "../../contracts/event.ts";
import { memory } from "../../memory/index.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import { createGiving, givenKnownMark, givenPrefix, givesOthers } from "./given-to-others.ts";
import type { PersonalWrite } from "./sealed-rows.ts";

const naming = (person: string | null, categories: Readonly<Record<string, string>> = {}) => ({
  person,
  fields: ["name", ...Object.keys(categories)],
  categories,
});

const aggregatesOf = (personal: ReturnType<typeof naming> | null) =>
  ({
    byName: {
      customer: {
        lineage: new Map(),
        eventsByType: { Referred: { personal }, Moved: { personal } },
      },
    },
  }) as unknown as AggregatesRuntime;

const event = (payload: unknown, position = 1): StoredEvent =>
  ({
    aggregateType: "customer",
    aggregateId: "agg",
    type: "Referred",
    payload,
    position,
  }) as StoredEvent;

const TYPE = "customer.Referred";

const table = async (known = true) => {
  const { checkpointStore } = await memory().createStorage();
  if (known) await checkpointStore.set(givenKnownMark("people"), 1);
  return {
    note: (readModel: string) => checkpointStore.set(givenKnownMark(readModel), 1),
    // A batch in which each event gives a value to a row of the person beside it.
    batch: async (
      aggregates: AggregatesRuntime,
      ...given: readonly (readonly [StoredEvent, string | null, Partial<PersonalWrite>?])[]
    ) => {
      const giving = createGiving({ prefix: givenPrefix("people"), aggregates });
      for (const [of, person, write = {}] of given) {
        const whole = { held: true, category: "default", ...write };
        giving.onGiven(of, person === null ? null : { person, ...whole });
      }
      await giving.note(checkpointStore);
    },
    gives: async (aggregates: AggregatesRuntime, { type = TYPE, through = 9 } = {}) =>
      givesOthers({ rows: await checkpointStore.list(), readModel: "people", aggregates })(
        type,
        through,
      ),
  };
};

const byReferrer = aggregatesOf(naming("referrerId"));
const PAYLOAD = { referrerId: "ana", customerId: "bo" };
const ana = event(PAYLOAD);

describe("givesOthers", () => {
  it("is so of a type that gave a value to a row of someone else, whatever it gave before or since", async () => {
    const { batch, gives } = await table();
    await batch(byReferrer, [ana, "ana"]);
    expect(await gives(byReferrer)).toBe(false);
    await batch(byReferrer, [ana, "ana"], [ana, "bo"], [ana, "ana"]);
    expect(await gives(byReferrer)).toBe(true);
    await batch(byReferrer, [ana, "ana"]);
    expect(await gives(byReferrer)).toBe(true);
    expect(await gives(byReferrer, { type: "customer.Moved" })).toBe(false);
  });

  it("is so up to the first event that did", async () => {
    const { batch, gives } = await table();
    await batch(byReferrer, [event(PAYLOAD, 4), "bo"], [event(PAYLOAD, 5), "bo"]);
    await batch(byReferrer, [event(PAYLOAD, 6), "bo"]);
    expect(await gives(byReferrer, { through: 3 })).toBe(false);
    expect(await gives(byReferrer, { through: 4 })).toBe(true);
  });

  it("is so where nothing tells whose the row is, whom the event names, or who holds the key", async () => {
    for (const [aggregates, ...given] of [
      [byReferrer, ana, null],
      [byReferrer, event({ customerId: "bo" }), "bo"],
      [byReferrer, event("unreadable"), "bo"],
      [byReferrer, ana, "ana", { held: false }],
      [aggregatesOf(null), ana, "agg"],
    ] as const) {
      const { batch, gives } = await table();
      await batch(aggregates, given);
      expect(await gives(byReferrer)).toBe(true);
    }
  });

  it("goes by the id of the aggregate where the marks name no field", async () => {
    const byId = aggregatesOf(naming(null));
    const { batch, gives } = await table();
    await batch(byId, [ana, "agg"]);
    expect(await gives(byId)).toBe(false);
  });

  it("is so once the marks say another field names the person, or none does", async () => {
    const { batch, gives } = await table();
    await batch(aggregatesOf(naming("customerId")), [ana, "bo"]);
    expect(await gives(byReferrer)).toBe(true);
    expect(await gives(aggregatesOf(null))).toBe(true);
  });

  it("is so once the marks say a value may be of another category than the column's", async () => {
    const { batch, gives } = await table();
    await batch(byReferrer, [ana, "ana"]);
    expect(await gives(aggregatesOf(naming("referrerId", { name: "contact" })))).toBe(true);
    expect(await gives(aggregatesOf(naming("referrerId", { phone: "contact" })))).toBe(true);
    expect(await gives(aggregatesOf(naming("referrerId", { phone: "default" })))).toBe(false);
  });

  it("is so of a type that gave its person's values to columns of several categories", async () => {
    const { batch, gives } = await table();
    await batch(byReferrer, [ana, "ana"]);
    await batch(byReferrer, [ana, "ana", { category: "contact" }]);
    expect(await gives(byReferrer)).toBe(true);
    const other = await table();
    await other.batch(byReferrer, [ana, "ana"], [ana, "ana", { category: "contact" }]);
    await other.batch(byReferrer, [ana, "ana"]);
    expect(await other.gives(byReferrer)).toBe(true);
  });

  it("is so whatever the last of those categories, in one batch or in two", async () => {
    const contact = [ana, "ana", { category: "contact" }] as const;
    const one = await table();
    await one.batch(byReferrer, contact, [ana, "ana"]);
    expect(await one.gives(byReferrer)).toBe(true);
    const two = await table();
    await two.batch(byReferrer, contact);
    await two.batch(byReferrer, [ana, "ana"]);
    expect(await two.gives(byReferrer)).toBe(true);
  });

  it("is so of any type for a table that never noted it", async () => {
    const { gives, note } = await table(false);
    // Another's, whose name starts alike.
    await note("peopleByCity");
    expect(await gives(byReferrer)).toBe(true);
  });
});
