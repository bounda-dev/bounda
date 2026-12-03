import { describe, expect, it } from "vitest";
import type { StoredEvent } from "../../contracts/event.ts";
import { memory } from "../../memory/index.ts";
import { BOUNDA_AGGREGATE, PROCESSING_RESTRICTED_EVENT } from "../../modules/bounda-events.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import { createTestApp } from "../../testing/index.ts";
import { RESEAL_SWITCH_MS } from "./reseal.ts";

// A customer app whose `CustomerRegistered` is in schema version `version`: its payload names the
// address `mail` in the first and `email` from the second on.
const registryOf = (version: 1 | 2 | 3): Registry => {
  const field = version === 1 ? "mail" : "email";
  const upcasts = [
    (old: { mail: string }) => ({ email: old.mail }),
    (old: { email: string }) => old,
  ].slice(0, version - 1);
  return {
    aggregates: {
      customer: {
        state: { initialState: {} },
        events: {
          customerRegistered: {
            payload: ({ z, personal }: EventPayloadArgs) =>
              z.object({ [field]: personal(z.string()) }),
            evolve: () => ({}),
          },
        },
        ...(upcasts.length === 0 ? {} : { upcasts: { customerRegistered: { upcasts } } }),
        commands: {
          registerCustomer: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({ customerId: notPersonal(z.string()), email: notPersonal(z.string()) }),
              handler: ({
                command,
                events,
              }: {
                command: { payload: { email: string } };
                events: Record<string, (payload?: unknown) => unknown>;
              }) => [events.customerRegistered?.({ [field]: command.payload.email })],
            },
          },
        },
        policies: {},
        processes: {},
      },
    },
    readModels: {},
  } as unknown as Registry;
};

const register = (
  app: { commands: Record<string, unknown> },
  customerId: string,
): Promise<unknown> =>
  (app.commands.registerCustomer as (payload: object) => Promise<unknown>)({
    customerId,
    email: `${customerId}@example.com`,
  });

const AHEAD = { code: "SCHEMA_AHEAD" } as const;

describe("the runtime's work on a person's data", () => {
  it("reseals an event in an older shape in its current one, recording the kind it gives it", async () => {
    const adapter = memory();
    const older = await createTestApp({ registry: registryOf(1), adapter });
    await register(older.app, "c-1");
    await older.app.stop();

    const { app, clock } = await createTestApp({ registry: registryOf(2), adapter });
    await app.rotateTenantKey({ reseal: true });
    await app.runUntilIdle();
    clock.advance(RESEAL_SWITCH_MS);
    await app.runUntilIdle();
    expect(await app.status()).toMatchObject({ keyRotation: { reseal: { superseded: 0 } } });

    const raw = await adapter.createStorage();
    const [stored] = await raw.eventStore.readAll({ afterPosition: 0, limit: 10 });
    expect(stored?.metadata.schemaVersion).toBe(2);
    expect(Object.keys(stored?.payload as object)).toEqual(["email"]);
    expect(await raw.eventStore.types()).toContainEqual({
      aggregateType: "customer",
      type: "CustomerRegistered",
      schemaVersion: 2,
    });
    expect((await app.exportPersonalData("c-1")).events[0]?.data).toEqual({
      email: "c-1@example.com",
    });
    await app.stop();
  });

  it("refuses, rewriting nothing, a reseal, a redaction and an export that meet an event newer code wrote, and forgets its person, which reads none", async () => {
    const adapter = memory();
    const { app, clock } = await createTestApp({ registry: registryOf(2), adapter });
    await register(app, "c-1");
    const newer = await createTestApp({ registry: registryOf(3), adapter });
    await register(newer.app, "c-2");
    const raw = await adapter.createStorage();
    const before = await raw.eventStore.readAll({ afterPosition: 0, limit: 100 });
    const ahead = before.find(({ aggregateId }) => aggregateId === "c-2") as StoredEvent;
    expect(ahead.metadata.schemaVersion).toBe(3);

    await expect(app.exportPersonalData("c-2")).rejects.toMatchObject(AHEAD);
    await expect(
      app.redact("c-2", {
        events: [
          {
            id: ahead.id,
            aggregateType: "customer",
            aggregateId: "c-2",
            type: "CustomerRegistered",
            fields: ["email"],
          },
        ],
      } as never),
    ).rejects.toMatchObject(AHEAD);

    await app.rotateTenantKey({ reseal: true });
    await app.runUntilIdle();
    clock.advance(RESEAL_SWITCH_MS);
    await app.runUntilIdle();
    const after = await raw.eventStore.readAll({ afterPosition: 0, limit: 100 });
    expect(after.find(({ position }) => position === ahead.position)).toEqual(ahead);
    // c-1, whom this code reads, is still readable.
    expect((await app.exportPersonalData("c-1")).events[0]?.data).toEqual({
      email: "c-1@example.com",
    });
    // A forgetting destroys the person's keys, whatever their events hold.
    expect(await raw.personalKeys.list("c-2")).not.toEqual([]);
    await app.forget("c-2");
    expect(await raw.personalKeys.list("c-2")).toEqual([]);
    await newer.app.stop();
    await app.stop();
  });

  it("refuses, writing nothing, a restriction and its lift of a person whose own stream holds an event a newer Bounda wrote, and forgets them", async () => {
    const adapter = memory();
    const { app } = await createTestApp({ registry: registryOf(2), adapter });
    await register(app, "c-1");
    const raw = await adapter.createStorage();
    await raw.eventStore.append({
      aggregateType: BOUNDA_AGGREGATE,
      aggregateId: "c-1",
      expectedVersion: 0,
      events: [
        {
          id: "restricted-ahead",
          aggregateType: BOUNDA_AGGREGATE,
          aggregateId: "c-1",
          version: 1,
          type: PROCESSING_RESTRICTED_EVENT,
          payload: { personId: "c-1", grounds: ["accuracy-contested"] },
          timestamp: "2026-01-01T00:00:00.000Z",
          metadata: {
            correlationId: "c",
            causationId: "c",
            depth: 0,
            schemaVersion: 2,
            system: true,
          },
          person: "c-1",
        },
      ],
    });
    const position = await raw.eventStore.lastPosition();

    await expect(app.restrict("c-1", { ground: "accuracy-contested" })).rejects.toMatchObject(
      AHEAD,
    );
    await expect(app.unrestrict("c-1", { notice: "given" })).rejects.toMatchObject(AHEAD);
    await app.runUntilIdle();
    expect(await raw.eventStore.lastPosition()).toBe(position);
    await app.forget("c-1");
    expect(await raw.personalKeys.list("c-1")).toEqual([]);
    await app.stop();
  });
});
