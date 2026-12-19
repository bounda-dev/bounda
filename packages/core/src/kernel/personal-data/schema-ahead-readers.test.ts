import { describe, expect, it } from "vitest";
import type { EventStore, PendingEvent } from "../../adapter/storage/event-store.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import type { Logger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import {
  BOUNDA_AGGREGATE,
  PERSONAL_DATA_FORGOTTEN_EVENT,
  PERSONAL_DATA_REDACTED_EVENT,
  PROCESSING_RESTRICTED_EVENT,
  TENANT_FORGOTTEN_EVENT,
} from "../../modules/bounda-events.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import { createTestApp, type FixedClock } from "../../testing/index.ts";
import { stamped } from "../../testing/stamped.ts";
import type { BoundaApp } from "../app.ts";
import { createRecordingLogger, type Race, type RacedRead, racedAdapter } from "../test-support.ts";
import { RESEAL_SWITCH_MS } from "./reseal.ts";
import { DEFAULT_TENANT } from "./tenant-keys.ts";

// A customer app whose `CustomerRegistered` is in schema version `version`: its payload names the
// address `mail` in the first and `email` from the second on, personal unless `marked` is false.
const registryOf = (version: 1 | 2 | 3, marked = true): Registry => {
  const field = version === 1 ? "mail" : "email";
  const upcasts = [
    (old: { mail: string }) => ({ email: old.mail }),
    (old: { email: string }) => old,
  ].slice(0, version - 1);
  return stamped({
    aggregates: {
      customer: {
        state: { initialState: {} },
        events: {
          customerRegistered: {
            payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
              z.object({ [field]: marked ? personal(z.string()) : notPersonal(z.string()) }),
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
  } as unknown as Registry);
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
      opened: true,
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

type Unpositioned = Omit<PendingEvent, "version">;

interface RuntimeEventArgs {
  readonly id: string;
  readonly aggregateId: string;
  readonly type: string;
  readonly payload: object;
  readonly person?: string | null;
}

// An event of the runtime's, as a Bounda that writes it in `schemaVersion` writes it.
const runtimeEvent = (
  schemaVersion: number,
  { id, aggregateId, type, payload, person = aggregateId }: RuntimeEventArgs,
): Unpositioned => ({
  id,
  aggregateType: BOUNDA_AGGREGATE,
  aggregateId,
  type,
  payload,
  timestamp: "2026-01-01T00:00:00.000Z",
  metadata: { correlationId: "c", causationId: "c", depth: 0, schemaVersion, system: true },
  person,
});

const forgottenPayload = (personId: string) => ({
  personId,
  reason: "requested",
  whole: true,
  categories: ["default"],
  retained: [],
  expired: [],
  cancelledCommands: [],
  removedDeadLetters: [],
});

const appendTo = async (
  eventStore: Pick<EventStore, "load" | "append">,
  event: Unpositioned,
): Promise<void> => {
  const { aggregateType, aggregateId } = event;
  const { version } = await eventStore.load({ aggregateType, aggregateId });
  await eventStore.append({
    aggregateType,
    aggregateId,
    expectedVersion: version,
    events: [{ ...event, version: version + 1 }],
  });
};

// Appends to `eventStore`, once, what `appended` makes of the first read it makes an event of.
const appendingOnce = (
  eventStore: Pick<EventStore, "load" | "append">,
  appended: (read: RacedRead) => Unpositioned | null,
): Race => {
  let done = false;
  return async (read) => {
    const event = done ? null : appended(read);
    if (event === null) return;
    done = true;
    await appendTo(eventStore, event);
  };
};

// The id the read of an event of the person's `bounda` stream asks for, `null` for any other read.
const boundaReadOf = (read: RacedRead, aggregateId: string): string | null =>
  read.method === "readOne" &&
  read.aggregateType === BOUNDA_AGGREGATE &&
  read.aggregateId === aggregateId &&
  read.eventId !== undefined
    ? read.eventId
    : null;

interface RacedAppArgs {
  readonly adapter?: ReturnType<typeof memory>;
  readonly registry?: Registry;
  readonly logger?: Logger;
}

// An app of this code over a store whose transactions run the race the test sets, none at first.
const racedApp = async ({
  adapter = memory(),
  registry = registryOf(2),
  logger,
}: RacedAppArgs = {}) => {
  let race: Race = async () => undefined;
  const { app, clock } = await createTestApp({
    registry,
    adapter: racedAdapter(adapter, (read) => race(read)),
    ...(logger === undefined ? {} : { logger }),
  });
  return {
    app,
    clock,
    raw: await adapter.createStorage(),
    race: (next: Race): void => {
      race = next;
    },
  };
};

const rotateAndReseal = async (
  app: Pick<BoundaApp, "rotateTenantKey" | "runUntilIdle">,
  clock: FixedClock,
): Promise<void> => {
  await app.rotateTenantKey({ reseal: true });
  await app.runUntilIdle();
  clock.advance(RESEAL_SWITCH_MS);
  await app.runUntilIdle();
};

describe("what the runtime reads again in the transaction that writes", () => {
  const forgetRacing = async (schemaVersion: number) => {
    const { app, raw, race } = await racedApp();
    await register(app, "c-1");
    const position = await raw.eventStore.lastPosition();
    const held: string[] = [];
    race(
      appendingOnce(raw.eventStore, (read) => {
        const id = boundaReadOf(read, "c-1");
        if (id === null) return null;
        held.push(id);
        return runtimeEvent(schemaVersion, {
          id,
          aggregateId: "c-1",
          type: PERSONAL_DATA_FORGOTTEN_EVENT,
          payload: forgottenPayload("c-1"),
        });
      }),
    );
    return { app, raw, position, held };
  };

  it("answers a forget with the forgetting another instance committed under its intention's id meanwhile, writing nothing of its own", async () => {
    const { app, raw, position, held } = await forgetRacing(1);
    const answered = await app.forget("c-1");
    expect(held).toHaveLength(1);
    expect(answered).toMatchObject({ eventIds: held, position: position + 1 });
    expect(await raw.eventStore.lastPosition()).toBe(position + 1);
    await app.stop();
  });

  it("refuses, writing nothing, a forget whose intention's id another instance committed meanwhile in a version a newer Bounda wrote", async () => {
    const { app, raw, position, held } = await forgetRacing(2);
    await expect(app.forget("c-1")).rejects.toMatchObject(AHEAD);
    expect(held).toHaveLength(1);
    expect(await raw.eventStore.lastPosition()).toBe(position + 1);
    expect(await raw.personalKeys.list("c-1")).not.toEqual([]);
    await app.stop();
  });

  const tenantRacing = async (schemaVersion: number) => {
    const { app, raw, race } = await racedApp();
    await register(app, "c-1");
    const held: string[] = [];
    race(
      appendingOnce(raw.forgotten().eventStore, (read) => {
        const id = boundaReadOf(read, DEFAULT_TENANT);
        if (id === null) return null;
        held.push(id);
        return runtimeEvent(schemaVersion, {
          id,
          aggregateId: DEFAULT_TENANT,
          type: TENANT_FORGOTTEN_EVENT,
          payload: { tenant: DEFAULT_TENANT, categories: ["default"] },
          person: null,
        });
      }),
    );
    const forgettings = async () =>
      (await raw.eventStore.readAll({ afterPosition: 0, limit: 100 }))
        .filter(({ type }) => type === TENANT_FORGOTTEN_EVENT)
        .map(({ id, metadata }) => [id, metadata.schemaVersion]);
    return { app, held, forgettings };
  };

  it("settles a tenant's forgetting another instance committed meanwhile, appending none of its own", async () => {
    const { app, held, forgettings } = await tenantRacing(1);
    await app.forgetTenant(DEFAULT_TENANT);
    expect(held).toHaveLength(1);
    expect(await forgettings()).toEqual([[held[0], 1]]);
    await app.stop();
  });

  it("refuses, appending nothing, to settle a tenant's forgetting another instance committed meanwhile in a version a newer Bounda wrote", async () => {
    const { app, held, forgettings } = await tenantRacing(2);
    await expect(app.forgetTenant(DEFAULT_TENANT)).rejects.toMatchObject(AHEAD);
    expect(held).toHaveLength(1);
    expect(await forgettings()).toEqual([[held[0], 2]]);
    await app.stop();
  });

  const redactionRacing = async (schemaVersion: number) => {
    const { app, raw, race } = await racedApp();
    await register(app, "c-1");
    const [target] = await raw.eventStore.readAll({ afterPosition: 0, limit: 1 });
    const redacted = {
      id: (target as StoredEvent).id,
      aggregateType: "customer",
      aggregateId: "c-1",
      type: "CustomerRegistered",
      fields: ["email"],
    };
    const position = await raw.eventStore.lastPosition();
    const held: string[] = [];
    race(
      appendingOnce(raw.eventStore, (read) => {
        const id = boundaReadOf(read, "c-1");
        if (id === null) return null;
        held.push(id);
        return runtimeEvent(schemaVersion, {
          id,
          aggregateId: "c-1",
          type: PERSONAL_DATA_REDACTED_EVENT,
          payload: {
            personId: "c-1",
            events: [redacted],
            categories: ["default"],
            cancelledCommands: [],
            removedDeadLetters: [],
          },
        });
      }),
    );
    const redact = () => app.redact("c-1", { events: [redacted] } as never);
    const targetNow = async () =>
      raw.eventStore.readOne({
        aggregateType: "customer",
        aggregateId: "c-1",
        eventId: redacted.id,
      });
    return { app, raw, target, position, held, redact, targetNow };
  };

  it("answers a redaction with the one another instance committed under its id meanwhile, resealing nothing", async () => {
    const { app, raw, target, position, held, redact, targetNow } = await redactionRacing(1);
    const answered = await redact();
    expect(held).toHaveLength(1);
    expect(answered).toMatchObject({ eventIds: held, position: position + 1 });
    expect(await targetNow()).toEqual(target);
    expect(await raw.eventStore.lastPosition()).toBe(position + 1);
    expect((await app.exportPersonalData("c-1")).events[0]?.data).toEqual({
      email: "c-1@example.com",
    });
    await app.stop();
  });

  it("refuses, resealing nothing, a redaction whose id another instance committed meanwhile in a version a newer Bounda wrote", async () => {
    const { app, raw, target, position, held, redact, targetNow } = await redactionRacing(2);
    await expect(redact()).rejects.toMatchObject(AHEAD);
    expect(held).toHaveLength(1);
    expect(await targetNow()).toEqual(target);
    expect(await raw.eventStore.lastPosition()).toBe(position + 1);
    await app.stop();
  });

  it("reseals for a new key an event in an older shape as it is stored, never in the shape it is read in", async () => {
    const adapter = memory();
    const older = await createTestApp({ registry: registryOf(1), adapter });
    await register(older.app, "c-1");
    await older.app.stop();
    let started = false;
    const { app, clock, raw } = await racedApp({
      adapter: {
        ...adapter,
        createStorage: async () => {
          const storage = await adapter.createStorage();
          return {
            ...storage,
            transact: (work) =>
              storage.transact((transaction) =>
                work({
                  ...transaction,
                  acceptedDeclaration: {
                    ...transaction.acceptedDeclaration,
                    get: async () => {
                      if (started) throw new Error("the database is busy");
                      return transaction.acceptedDeclaration.get();
                    },
                  },
                }),
              ),
          };
        },
      },
    });
    // The backfill, which would write the event in its current shape first, cannot run.
    started = true;
    const [before] = await raw.eventStore.readAll({ afterPosition: 0, limit: 1 });
    await rotateAndReseal(app, clock);
    expect(await app.status()).toMatchObject({ keyRotation: { reseal: { superseded: 0 } } });
    const [after] = await raw.eventStore.readAll({ afterPosition: 0, limit: 1 });
    expect(after?.metadata.schemaVersion).toBe(1);
    expect(Object.keys(after?.payload as object)).toEqual(["mail"]);
    expect(after?.payload).not.toEqual(before?.payload);
    await app.stop();
  });

  it("refuses, resealing nothing, an event another instance wrote again in a version a newer Bounda wrote once the reseal had read it", async () => {
    const { logger, entries } = createRecordingLogger();
    const { app, clock, raw, race } = await racedApp({ logger });
    await register(app, "c-1");
    const [before] = (await raw.eventStore.readAll({ afterPosition: 0, limit: 1 })) as [
      StoredEvent,
    ];
    let rewritten = false;
    race(async (read) => {
      if (rewritten || read.method !== "readOne" || read.eventId !== before.id) return;
      rewritten = true;
      await raw.eventStore.reseal([
        {
          position: before.position,
          payload: before.payload,
          person: before.person,
          schemaVersion: 3,
        },
      ]);
    });
    await rotateAndReseal(app, clock);
    expect(rewritten).toBe(true);
    const [after] = await raw.eventStore.readAll({ afterPosition: 0, limit: 1 });
    expect(after).toEqual({ ...before, metadata: { ...before.metadata, schemaVersion: 3 } });
    expect(entries).toContainEqual({
      level: "error",
      message: "personal data reseal failed; it goes on at the next pass",
      fields: expect.objectContaining({ errorCode: "SCHEMA_AHEAD" }),
    });
    await app.stop();
  });

  // A customer registered while the address was no one's personal data, by an app that `then` acts
  // on, and the app that marks it, whose backfill seals it.
  const backfilled = async (
    then: (app: Pick<BoundaApp, "forget">) => Promise<unknown>,
    logger?: Logger,
  ) => {
    const adapter = memory();
    const clear = await createTestApp({ registry: registryOf(2, false), adapter });
    await register(clear.app, "c-1");
    await then(clear.app);
    await clear.app.stop();
    const marked = await createTestApp({
      registry: registryOf(2),
      adapter,
      ...(logger === undefined ? {} : { logger }),
    });
    const raw = await adapter.createStorage();
    const registered = async () =>
      (await raw.eventStore.readAll({ afterPosition: 0, limit: 1 }))[0]?.payload;
    return { app: marked.app, raw, registered };
  };

  it("seals what a person forgotten since wrote in the clear under a key no store keeps, as the forgetting it reads left it", async () => {
    const { app, raw, registered } = await backfilled((clear) => clear.forget("c-1"));
    expect(await registered()).toEqual({ email: "c-1@example.com" });
    await app.runUntilIdle();
    expect(await registered()).not.toEqual({ email: "c-1@example.com" });
    expect(await raw.personalKeys.list("c-1")).toEqual([]);
    await app.stop();
  });

  it("seals nothing, giving no key, of a person whose stream holds a forgetting a newer Bounda wrote, and waits for the code that reads it", async () => {
    const { logger, entries } = createRecordingLogger();
    const { app, raw, registered } = await backfilled(async () => undefined, logger);
    await appendTo(
      raw.eventStore,
      runtimeEvent(2, {
        id: "forgotten-ahead",
        aggregateId: "c-1",
        type: PERSONAL_DATA_FORGOTTEN_EVENT,
        payload: forgottenPayload("c-1"),
      }),
    );
    await app.runUntilIdle();
    expect(await registered()).toEqual({ email: "c-1@example.com" });
    expect(await raw.personalKeys.list("c-1")).toEqual([]);
    expect(entries).toContainEqual({
      level: "warn",
      message: "personal data backfill waits at an event newer code wrote",
      fields: expect.objectContaining({ errorCode: "SCHEMA_AHEAD" }),
    });
    await app.stop();
  });

  const restricted = async () => {
    const { app, raw, race } = await racedApp();
    await register(app, "c-1");
    await app.restrict("c-1", { ground: "accuracy-contested" });
    return { app, raw, race, position: await raw.eventStore.lastPosition() };
  };

  it("answers a restriction that adds nothing with the version of the stream it read, appending nothing", async () => {
    const { app, raw, position } = await restricted();
    expect(await app.restrict("c-1", { ground: "accuracy-contested" })).toMatchObject({
      eventIds: [],
      version: 1,
    });
    expect(await raw.eventStore.lastPosition()).toBe(position);
    await app.stop();
  });

  it("refuses, appending nothing, a restriction that adds nothing once the person's stream took meanwhile an event a newer Bounda wrote", async () => {
    const { app, raw, race, position } = await restricted();
    race(
      appendingOnce(raw.eventStore, (read) =>
        read.method === "load" &&
        read.aggregateType === BOUNDA_AGGREGATE &&
        read.aggregateId === "c-1"
          ? runtimeEvent(2, {
              id: "restricted-ahead",
              aggregateId: "c-1",
              type: PROCESSING_RESTRICTED_EVENT,
              payload: { personId: "c-1", grounds: ["accuracy-contested"] },
            })
          : null,
      ),
    );
    await expect(app.restrict("c-1", { ground: "accuracy-contested" })).rejects.toMatchObject(
      AHEAD,
    );
    expect(await raw.eventStore.lastPosition()).toBe(position + 1);
    await app.stop();
  });
});
