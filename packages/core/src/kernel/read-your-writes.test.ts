import { describe, expect, it } from "vitest";
import type { Table } from "../adapter/storage/table.ts";
import { ConfigurationError } from "../contracts/errors.ts";
import type { Registry } from "../modules/registry.ts";
import type { FieldsArgs } from "../modules/view.ts";
import { createTestApp } from "../testing/index.ts";
import { type HandBuiltRegistry, stamped } from "../testing/stamped.ts";
import { type Consistency, checkConsistency, readYourWrites } from "./read-your-writes.ts";
import { lagIn, orderAggregateEntry } from "./test-support.ts";

interface Placed {
  readonly orderId: string;
  readonly total: number;
}

interface Archived {
  readonly orderId: string;
}

const registry = stamped({
  aggregates: { order: orderAggregateEntry() },
  readModels: {
    placedOrders: {
      view: {
        fields: ({ f }: FieldsArgs) => ({
          orderId: f.string().primaryKey().notPersonal(),
          total: f.number(),
        }),
      },
      projections: {
        order: {
          orderPlaced: {
            project: async ({
              event,
              table,
            }: {
              event: { aggregateId: string; payload: { total: number } };
              table: Table<Placed>;
            }) => {
              await table.upsert({ orderId: event.aggregateId, total: event.payload.total });
            },
          },
        },
      },
      queries: {},
    },
    archivedOrders: {
      view: { fields: ({ f }: FieldsArgs) => ({ orderId: f.string().primaryKey().notPersonal() }) },
      projections: {
        order: {
          orderArchived: {
            project: async ({
              event,
              table,
            }: {
              event: { aggregateId: string };
              table: Table<Archived>;
            }) => {
              await table.upsert({ orderId: event.aggregateId });
            },
          },
        },
      },
      queries: {},
    },
  },
} as const satisfies HandBuiltRegistry);

describe("checkConsistency", () => {
  it("accepts the two consistencies and refuses anything else", () => {
    expect(() => checkConsistency("read-your-writes")).not.toThrow();
    expect(() => checkConsistency("eventual")).not.toThrow();
    expect(() => checkConsistency("immediate" as Consistency)).toThrow(
      new ConfigurationError(
        'consistency must be "read-your-writes" or "eventual", got "immediate"',
      ),
    );
    expect(() => checkConsistency(undefined as unknown as Consistency)).toThrow(
      new ConfigurationError('consistency must be "read-your-writes" or "eventual", got undefined'),
    );
  });
});

describe("readYourWrites", () => {
  it("brings up to date the read models a command changed, up to its events, and no other", async () => {
    const { app } = await createTestApp({
      registry,
      config: { runtime: { role: "web" } },
      ports: { order: { notifier: "silent" } },
    });
    const lagOf = async (name: string) =>
      lagIn((await app.getLag()).subscribers.find((lag) => lag.subscriber === name));
    await app.commands.placeOrder({ orderId: "o-1", total: 5 });
    await app.commands.archiveOrder({ orderId: "o-1" });
    const consistent = readYourWrites(app);

    const placed = await consistent.commands.placeOrder({ orderId: "o-2", total: 9 });
    expect(placed).toMatchObject({ eventTypes: ["OrderPlaced"], position: 3 });
    expect(await lagOf("projection:placedOrders")).toBe(0);
    expect(await lagOf("projection:archivedOrders")).toBe(3);

    // The archive is nothing placedOrders projects, so it leaves it with nothing to do.
    await consistent.commands.archiveOrder({ orderId: "o-2" });
    expect(await lagOf("projection:archivedOrders")).toBe(0);
    expect(await lagOf("projection:placedOrders")).toBe(0);
    await app.stop();
  });

  it("brings the read models up to what forgetting someone appended", async () => {
    const { app } = await createTestApp({
      registry,
      config: { runtime: { role: "web" } },
      ports: { order: { notifier: "silent" } },
    });
    const through: unknown[] = [];
    const consistent = readYourWrites<typeof registry>({
      ...app,
      catchUpReadModels: async (args) => {
        through.push(args?.through);
      },
    });
    const forgotten = await consistent.forget("p-1");
    expect(forgotten).toMatchObject({ eventTypes: ["PersonalDataForgotten"] });
    const restricted = await consistent.restrict("p-2", { ground: "accuracy-contested" });
    expect(restricted).toMatchObject({ eventTypes: ["ProcessingRestricted"] });
    const lifted = await consistent.unrestrict("p-2", { notice: "given" });
    expect(lifted).toMatchObject({ eventTypes: ["ProcessingRestrictionLifted"] });
    expect(through).toEqual([forgotten, restricted, lifted]);
    await app.stop();
  });

  it("waits the same way for a client bound with as, and binds it again", async () => {
    const { app } = await createTestApp({
      registry,
      config: { runtime: { role: "web" } },
      ports: { order: { notifier: "silent" } },
    });
    const through: unknown[] = [];
    const consistent = readYourWrites<typeof registry>({
      ...app,
      catchUpReadModels: async (args) => {
        through.push(args?.through);
      },
    });
    const bound = consistent.as("user-1").as("user-2");
    const placed = await bound.commands.placeOrder({ orderId: "o-1", total: 5 });
    const forgotten = await bound.forget("p-1");
    const restricted = await bound.restrict("p-2", { ground: "accuracy-contested" });
    const lifted = await bound.unrestrict("p-2", { notice: "given" });
    expect(through).toEqual([placed, forgotten, restricted, lifted]);
    const actors = (await app.events.read()).map((event) => event.metadata.actor);
    expect(actors).toEqual(["user-2", "user-2", "user-2", "user-2"]);
    await app.stop();
  });
});
