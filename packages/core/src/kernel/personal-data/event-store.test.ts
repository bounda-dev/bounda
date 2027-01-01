import { describe, expect, it } from "vitest";
import { ForgottenSinceLoadError } from "../../adapter/storage/append-checks.ts";
import type { AppendArgs } from "../../adapter/storage/event-store.ts";
import {
  DEFAULT_PERSONAL_CATEGORY,
  type KeyedPerson,
  type PersonalKeyStore,
  type SealedValue,
} from "../../adapter/storage/personal-key-store.ts";
import { pendingEvent } from "../../adapter/testing/fixtures.ts";
import {
  ConcurrencyError,
  ProcessingRestrictedError,
  SealedElsewhereError,
  ValidationError,
} from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { memory } from "../../memory/index.ts";
import type { EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import { stamped } from "../../testing/stamped.ts";
import { buildAggregates } from "../aggregate/build-aggregates.ts";
import { storedTypesOf } from "../aggregate/stored-types.ts";
import { withUpcasting } from "../aggregate/upcasting.ts";
import type { ProcessesRuntime } from "../process/build-processes.ts";
import { keysOver, newStoredKey, removeKeys } from "../test-support.ts";
import { createDisposableKey, isSealed, seal } from "./crypto.ts";
import {
  carryOpening,
  envelopesIn,
  hidingRetained,
  keysHolding,
  openedFieldsOf,
  openedUnder,
  redactedIn,
  redactedSince,
  retainedHidden,
  sealedCategoriesIn,
  withoutRetained,
  withPersonalData,
} from "./event-store.ts";
import { fenceOf } from "./fences.ts";
import { personOfEvent } from "./persons.ts";
import { eventPlaces } from "./places.ts";

const registry: Registry = stamped({
  aggregates: {
    customer: {
      events: {
        customerRegistered: {
          payload: ({ z, personal }: EventPayloadArgs) =>
            z.object({ email: personal(z.email()), plan: z.string() }),
          evolve: () => ({}),
        },
        customerRenamed: { evolve: () => ({}) },
        customerBilled: {
          payload: ({ z, personal }: EventPayloadArgs) =>
            z.object({
              name: personal(z.string(), { category: "profile" }),
              iban: personal(z.string(), { category: "invoices" }),
              email: personal(z.email()).optional(),
            }),
          evolve: () => ({}),
        },
      },
      commands: {},
      policies: {},
      processes: {},
    },
    order: {
      events: {
        orderPlaced: {
          payload: ({ z, personal, person }: EventPayloadArgs) =>
            z.object({
              customerId: person(z.string()),
              note: personal(z.string()).optional(),
              address: personal(z.object({ street: z.string() })),
              total: z.number(),
            }),
          evolve: () => ({}),
        },
      },
      commands: {},
      policies: {},
      processes: {},
    },
  },
  readModels: {},
});

const setup = async () => {
  const storage = await memory().createStorage();
  const calls: string[] = [];
  const keys: PersonalKeyStore = {
    ...storage.personalKeys,
    get: async (person, category) => {
      calls.push(`get:${person}`);
      return storage.personalKeys.get(person, category);
    },
    find: async (person, fingerprint) => {
      calls.push(`find:${person}`);
      return storage.personalKeys.find(person, fingerprint);
    },
    add: async (person, category, key) => {
      calls.push(`add:${person}`);
      return storage.personalKeys.add(person, category, key);
    },
  };
  const store = withPersonalData({
    eventStore: storage.eventStore,
    aggregates: buildAggregates({ registry, ports: {} }),
    processes: { byName: {} },
    keys: keysOver(keys),
  });
  const registered = (version: number, email: string) =>
    pendingEvent({
      aggregateType: "customer",
      aggregateId: "c-1",
      version,
      type: "CustomerRegistered",
      payload: { email, plan: "pro" },
    });
  const placed = (payload: object, aggregateId = "o-1") =>
    pendingEvent({ aggregateType: "order", aggregateId, version: 1, type: "OrderPlaced", payload });
  return { storage, store, calls, registered, placed };
};

describe("withPersonalData", () => {
  it("stores the personal fields sealed under the aggregate's id and reads them back in the clear", async () => {
    const { storage, store, registered } = await setup();
    const appended = await store.append({
      aggregateType: "customer",
      aggregateId: "c-1",
      expectedVersion: 0,
      events: [registered(1, "ana@example.com")],
    });
    expect(appended.events[0]?.payload).toEqual({ email: "ana@example.com", plan: "pro" });
    const [stored] = await storage.eventStore.readAll({ afterPosition: 0, limit: 10 });
    const payload = stored?.payload as { email: unknown; plan: string };
    expect(payload.plan).toBe("pro");
    expect(isSealed(payload.email)).toBe(true);
    expect(JSON.stringify(stored)).not.toContain("ana@example.com");
    expect((payload.email as { $personal: { person: string } }).$personal.person).toBe("c-1");
    expect(
      (await storage.personalKeys.get("c-1", DEFAULT_PERSONAL_CATEGORY))?.fingerprint,
    ).toHaveLength(24);
    const loaded = await store.load({ aggregateType: "customer", aggregateId: "c-1" });
    expect(loaded.events[0]?.payload).toEqual({ email: "ana@example.com", plan: "pro" });
    // Read with no fence, as an app whose ports tell no recipients reads.
    expect(openedUnder(loaded.events[0] as StoredEvent).map(fenceOf)).toEqual([undefined]);
    expect((await store.readAll({ afterPosition: 0, limit: 10 }))[0]?.payload).toEqual({
      email: "ana@example.com",
      plan: "pro",
    });
    const stream = { aggregateType: "customer", aggregateId: "c-1" };
    expect((await store.readOne({ ...stream, eventId: stored?.id ?? "" }))?.payload).toEqual({
      email: "ana@example.com",
      plan: "pro",
    });
    expect(await store.readOne({ ...stream, eventId: "missing" })).toBeNull();
  });

  it("seals under the person the payload names, leaves an absent optional field out, and seals an object whole", async () => {
    const { storage, store, placed } = await setup();
    await store.append({
      aggregateType: "order",
      aggregateId: "o-1",
      expectedVersion: 0,
      events: [placed({ customerId: "c-7", address: { street: "Main 1" }, total: 10 })],
    });
    const [stored] = await storage.eventStore.readAll({ afterPosition: 0, limit: 10 });
    const payload = stored?.payload as Record<string, unknown>;
    expect(Object.keys(payload)).toEqual(["customerId", "address", "total"]);
    expect(payload.customerId).toBe("c-7");
    expect(isSealed(payload.address)).toBe(true);
    expect((payload.address as { $personal: { person: string } }).$personal.person).toBe("c-7");
    expect(
      (await storage.personalKeys.get("c-7", DEFAULT_PERSONAL_CATEGORY))?.fingerprint,
    ).toHaveLength(24);
    expect(await storage.personalKeys.get("o-1", DEFAULT_PERSONAL_CATEGORY)).toBeNull();
    const loaded = await store.load({ aggregateType: "order", aggregateId: "o-1" });
    expect(loaded.events[0]?.payload).toEqual({
      customerId: "c-7",
      address: { street: "Main 1" },
      total: 10,
    });
  });

  it("rejects every read that meets a value copied from another record", async () => {
    const { storage, store, registered } = await setup();
    const customer = { aggregateType: "customer", aggregateId: "c-1" };
    await store.append({ ...customer, expectedVersion: 0, events: [registered(1, "ana@x.com")] });
    const { events } = await storage.eventStore.load(customer);
    const copy = { aggregateType: "customer", aggregateId: "c-2" };
    await storage.eventStore.append({
      ...copy,
      expectedVersion: 0,
      events: [
        pendingEvent({
          ...copy,
          version: 1,
          type: "CustomerRegistered",
          payload: events[0]?.payload,
          person: "c-1",
        }),
      ],
    });
    await expect(store.load(copy)).rejects.toThrow(SealedElsewhereError);
    await expect(store.readAll({ afterPosition: 0, limit: 10 })).rejects.toThrow(
      SealedElsewhereError,
    );
    await expect(store.loadMany({ ...customer, aggregateIds: ["c-2"] })).rejects.toThrow(
      SealedElsewhereError,
    );
  });

  it("reads a forgotten person's fields as null and keeps the rest", async () => {
    const { storage, store, registered, placed } = await setup();
    await store.append({
      aggregateType: "customer",
      aggregateId: "c-1",
      expectedVersion: 0,
      events: [registered(1, "ana@example.com")],
    });
    await store.append({
      aggregateType: "order",
      aggregateId: "o-1",
      expectedVersion: 0,
      events: [
        placed({ customerId: "c-1", note: "ring twice", address: { street: "x" }, total: 1 }),
      ],
    });
    await removeKeys(storage.personalKeys, "c-1");
    const all = await store.readAll({ afterPosition: 0, limit: 10 });
    expect(all.map((event) => event.payload)).toEqual([
      { email: null, plan: "pro" },
      { customerId: "c-1", note: null, address: null, total: 1 },
    ]);
    const loaded = await store.load({ aggregateType: "customer", aggregateId: "c-1" });
    expect(loaded.opened).toEqual([]);
  });

  it("reads what was sealed under a key the person no longer has as null, next to what their new key opens", async () => {
    const { storage, store, registered } = await setup();
    await store.append({
      aggregateType: "customer",
      aggregateId: "c-1",
      expectedVersion: 0,
      events: [registered(1, "ana@example.com")],
    });
    await removeKeys(storage.personalKeys, "c-1");
    await store.append({
      aggregateType: "customer",
      aggregateId: "c-1",
      expectedVersion: 1,
      events: [registered(2, "ana@again.example")],
    });
    const loaded = await store.load({ aggregateType: "customer", aggregateId: "c-1" });
    expect(loaded.events.map((event) => (event.payload as { email: unknown }).email)).toEqual([
      null,
      "ana@again.example",
    ]);
    const again = await storage.personalKeys.get("c-1", DEFAULT_PERSONAL_CATEGORY);
    expect(loaded.opened).toEqual([{ person: "c-1", fingerprint: again?.fingerprint }]);
  });

  it("seals a person the events were decided on only under the key they were read under", async () => {
    const { storage, store, calls, registered } = await setup();
    await store.append({
      aggregateType: "customer",
      aggregateId: "c-1",
      expectedVersion: 0,
      events: [registered(1, "ana@example.com")],
    });
    const { opened = [] } = await store.load({ aggregateType: "customer", aggregateId: "c-1" });
    const other = await newStoredKey();
    await storage.personalKeys.add("c-2", DEFAULT_PERSONAL_CATEGORY, other);
    const read = [{ person: "c-2", fingerprint: other.fingerprint }, ...opened];
    const append = (version: number, persons: readonly KeyedPerson[]) =>
      store.append({
        aggregateType: "customer",
        aggregateId: "c-1",
        expectedVersion: version - 1,
        events: [registered(version, "ana@example.com")],
        persons,
      });
    await append(2, read);
    await removeKeys(storage.personalKeys, "c-1");
    calls.length = 0;
    const refused = await append(3, read).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ForgottenSinceLoadError);
    expect(refused).toMatchObject({
      code: "CONCURRENCY_CONFLICT",
      streamId: "customer:c-1",
      expectedVersion: 2,
      actualVersion: 2,
      message: "Person c-1 was forgotten since customer:c-1 was loaded at version 2",
    });
    expect(calls).toEqual(["find:c-1"]);
    expect(await storage.personalKeys.get("c-1", DEFAULT_PERSONAL_CATEGORY)).toBeNull();
    await append(3, [{ person: "c-1", fingerprint: null }]);
    const fresh = await storage.personalKeys.get("c-1", DEFAULT_PERSONAL_CATEGORY);
    expect(fresh).not.toBeNull();
    expect(read.map(({ fingerprint }) => fingerprint)).not.toContain(fresh?.fingerprint);
    await expect(append(4, read)).rejects.toBeInstanceOf(ConcurrencyError);
    await append(4, [
      { person: "c-1", fingerprint: fresh?.fingerprint ?? null },
      ...read.slice(0, 1),
    ]);
    await removeKeys(storage.personalKeys, "c-1");
    await append(5, [{ person: "c-1", fingerprint: null }]);
    const renewed = await storage.personalKeys.get("c-1", DEFAULT_PERSONAL_CATEGORY);
    expect(renewed?.fingerprint).not.toBe(fresh?.fingerprint);
    const loaded = await store.load({ aggregateType: "customer", aggregateId: "c-1" });
    expect(loaded.events.map((event) => (event.payload as { email: unknown }).email)).toEqual([
      null,
      null,
      null,
      null,
      "ana@example.com",
    ]);
  });

  it("reuses a person's key across events and appends, and fetches it once per call", async () => {
    const { storage, store, calls, registered } = await setup();
    await store.append({
      aggregateType: "customer",
      aggregateId: "c-1",
      expectedVersion: 0,
      events: [registered(1, "ana@example.com"), registered(2, "ana@other.example")],
    });
    expect(calls).toEqual(["get:c-1", "add:c-1"]);
    await store.append({
      aggregateType: "customer",
      aggregateId: "c-1",
      expectedVersion: 2,
      events: [registered(3, "ana@third.example")],
    });
    expect(calls).toEqual(["get:c-1", "add:c-1", "get:c-1"]);
    calls.length = 0;
    const loaded = await store.load({ aggregateType: "customer", aggregateId: "c-1" });
    expect(loaded.events.map((event) => (event.payload as { email: string }).email)).toEqual([
      "ana@example.com",
      "ana@other.example",
      "ana@third.example",
    ]);
    expect(calls).toEqual(["find:c-1"]);
    const persons = new Set(
      (await storage.eventStore.readAll({ afterPosition: 0, limit: 10 })).map(
        (event) =>
          (event.payload as { email: { $personal: { person: string } } }).email.$personal.person,
      ),
    );
    expect(persons).toEqual(new Set(["c-1"]));
    // A person the events were decided on is checked once per call too.
    const fingerprint =
      (await storage.personalKeys.get("c-1", DEFAULT_PERSONAL_CATEGORY))?.fingerprint ?? null;
    calls.length = 0;
    await store.append({
      aggregateType: "customer",
      aggregateId: "c-1",
      expectedVersion: 3,
      events: [registered(4, "ana@fourth.example"), registered(5, "ana@fifth.example")],
      persons: [{ person: "c-1", fingerprint }],
    });
    expect(calls).toEqual(["find:c-1", "get:c-1"]);
  });

  it("fails as a conflict when the key it sealed under is removed before the store writes", async () => {
    const { storage, registered } = await setup();
    await storage.personalKeys.add("c-1", DEFAULT_PERSONAL_CATEGORY, await newStoredKey());
    const forgetting: PersonalKeyStore = {
      ...storage.personalKeys,
      get: async (person, category) => {
        const read = await storage.personalKeys.get(person, category);
        if (read !== null) await storage.personalKeys.remove(person, read.fingerprint);
        return read;
      },
    };
    const refused = await withPersonalData({
      eventStore: storage.eventStore,
      aggregates: buildAggregates({ registry, ports: {} }),
      processes: { byName: {} },
      keys: keysOver(forgetting),
    })
      .append({
        aggregateType: "customer",
        aggregateId: "c-1",
        expectedVersion: 0,
        events: [registered(1, "ana@example.com")],
      })
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ForgottenSinceLoadError);
    expect(refused).toMatchObject({ code: "CONCURRENCY_CONFLICT", personId: "c-1" });
    expect(await storage.eventStore.lastPosition()).toBe(0);
  });

  it("refuses events of a person restricted after it read their key, and of one it touches", async () => {
    const { storage, store, registered, placed } = await setup();
    const restricting: PersonalKeyStore = {
      ...storage.personalKeys,
      get: async (person, category) => {
        await storage.persons.restrict(person, {
          ground: "accuracy-contested",
          categories: null,
          since: new Date(),
          by: "r-1",
        });
        return storage.personalKeys.get(person, category);
      },
    };
    const refused = await withPersonalData({
      eventStore: storage.eventStore,
      aggregates: buildAggregates({ registry, ports: {} }),
      processes: { byName: {} },
      keys: keysOver(restricting),
    })
      .append({
        aggregateType: "customer",
        aggregateId: "c-1",
        expectedVersion: 0,
        events: [registered(1, "ana@example.com")],
      })
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ProcessingRestrictedError);
    expect(refused).toMatchObject({ personId: "c-1" });
    await storage.persons.restrict("c-9", {
      ground: "accuracy-contested",
      categories: null,
      since: new Date(),
      by: "r-2",
    });
    await expect(
      store.append({
        aggregateType: "order",
        aggregateId: "o-1",
        expectedVersion: 0,
        events: [placed({ customerId: "c-2", address: { street: "Main" }, total: 1 })],
        touches: ["c-9"],
      }),
    ).rejects.toMatchObject({ personId: "c-9" });
    expect(await storage.eventStore.lastPosition()).toBe(0);
  });

  it("hands the store every person it read, sealed or touched", async () => {
    const { storage, placed } = await setup();
    const appended: AppendArgs[] = [];
    const recording = withPersonalData({
      eventStore: {
        ...storage.eventStore,
        append: (args) => {
          appended.push(args);
          return storage.eventStore.append(args);
        },
      },
      aggregates: buildAggregates({ registry, ports: {} }),
      processes: { byName: {} },
      keys: keysOver(storage.personalKeys),
    });
    const read = { person: "c-3", fingerprint: null };
    await recording.append({
      aggregateType: "order",
      aggregateId: "o-1",
      expectedVersion: 0,
      events: [placed({ customerId: "c-2", address: { street: "Main" }, total: 1 })],
      persons: [read],
      touches: ["c-4"],
    });
    const key = await storage.personalKeys.get("c-2", DEFAULT_PERSONAL_CATEGORY);
    expect(appended[0]?.persons).toEqual([read]);
    expect(appended[0]?.seals).toEqual([{ person: "c-2", fingerprint: key?.fingerprint }]);
    expect(appended[0]?.touches).toEqual(["c-4", "c-2"]);
    expect(appended[0]).not.toHaveProperty("basis");
    await recording.append({
      aggregateType: "order",
      aggregateId: "o-2",
      expectedVersion: 0,
      events: [placed({ customerId: "c-5", total: 1 }, "o-2")].map((event) => ({
        ...event,
        payload: { customerId: "c-5", total: 1 },
      })),
    });
    expect(appended[1]?.persons).toEqual([]);
    expect(appended[1]?.touches).toEqual(["c-5"]);
    await recording.append({
      aggregateType: "order",
      aggregateId: "o-3",
      expectedVersion: 0,
      events: [placed({ customerId: "c-2", address: { street: "Main" }, total: 1 }, "o-3")],
      touches: ["c-4"],
      basis: "legal-claims",
    });
    expect(appended[2]).toMatchObject({
      persons: [{ person: "c-2", fingerprint: key?.fingerprint }],
      seals: [],
      touches: [],
    });
    await recording.append({
      aggregateType: "order",
      aggregateId: "o-4",
      expectedVersion: 0,
      events: [placed({ customerId: "c-2", address: { street: "Main" }, total: 1 }, "o-4")],
      basis: "erasure-exemption",
    });
    expect(appended[3]).toMatchObject({
      persons: [],
      seals: [{ person: "c-2", fingerprint: key?.fingerprint }],
      touches: ["c-2"],
    });
  });

  it("tells the key it opened each event it hands out under, through an upcast too", async () => {
    const storage = await memory().createStorage();
    const upcast = {
      aggregates: {
        customer: {
          ...registry.aggregates.customer,
          upcasts: {
            customerRegistered: {
              upcasts: [(payload: { email: string }) => ({ ...payload, plan: "free" })],
            },
          },
        },
      },
      readModels: {},
    } as Registry;
    const aggregates = buildAggregates({ registry: upcast, ports: {} });
    const sealing = withPersonalData({
      eventStore: storage.eventStore,
      aggregates,
      processes: { byName: {} },
      keys: keysOver(storage.personalKeys),
    });
    const store = withUpcasting({ eventStore: sealing, aggregates, stored: storedTypesOf([]) });
    await sealing.append({
      aggregateType: "customer",
      aggregateId: "c-1",
      expectedVersion: 0,
      events: [
        pendingEvent({
          aggregateType: "customer",
          aggregateId: "c-1",
          version: 1,
          type: "CustomerRegistered",
          payload: { email: "ana@example.com" },
        }),
        pendingEvent({
          aggregateType: "customer",
          aggregateId: "c-1",
          version: 2,
          type: "CustomerRenamed",
          payload: { name: "Ana" },
        }),
      ],
    });
    const key = await storage.personalKeys.get("c-1", DEFAULT_PERSONAL_CATEGORY);
    const read = [{ person: "c-1", fingerprint: key?.fingerprint }];
    const [registered, renamed] = await store.readAll({ afterPosition: 0, limit: 10 });
    expect(registered?.payload).toEqual({ email: "ana@example.com", plan: "free" });
    expect(openedUnder(registered as StoredEvent)).toEqual(read);
    expect(openedUnder(renamed as StoredEvent)).toEqual([]);
    const one = await store.readOne({
      aggregateType: "customer",
      aggregateId: "c-1",
      eventId: registered?.id ?? "",
    });
    expect(openedUnder(one as StoredEvent)).toEqual(read);
    expect(retainedHidden(registered as StoredEvent)).toBeNull();
    expect(withoutRetained(registered as StoredEvent)).toBe(registered);
    // A key a forgetting kept: work that names no basis reads its field as null, upcast or not.
    await storage.personalKeys.retain("c-1", key?.fingerprint ?? "", {
      since: "2026-02-01T00:00:00.000Z",
      lastActiveAt: "2026-01-01T00:00:00.000Z",
    });
    const [kept] = await store.readAll({ afterPosition: 0, limit: 1 });
    expect(kept?.payload).toEqual({ email: "ana@example.com", plan: "free" });
    expect(openedUnder(kept as StoredEvent)).toEqual([{ ...read[0], retained: true }]);
    const hidden = withoutRetained(kept as StoredEvent);
    expect(hidden.payload).toEqual({ email: null, plan: "free" });
    expect(hidden.metadata.schemaVersion).toBe(kept?.metadata.schemaVersion);
    expect(openedUnder(hidden)).toEqual([]);
    const loaded = await hidingRetained(store).load({
      aggregateType: "customer",
      aggregateId: "c-1",
    });
    expect(loaded.events.map((event) => event.payload)).toEqual([
      { email: null, plan: "free" },
      { name: "Ana" },
    ]);
    expect(loaded.opened).toEqual([]);
    expect((await store.load({ aggregateType: "customer", aggregateId: "c-1" })).opened).toEqual([
      { ...read[0], retained: true },
    ]);
    await removeKeys(storage.personalKeys, "c-1");
    const [forgotten] = await store.readAll({ afterPosition: 0, limit: 1 });
    expect(openedUnder(forgotten as StoredEvent)).toEqual([]);
  });

  it("tells the fields of each event it hands out a redaction sealed for good, through an upcast and with what a forgetting kept hidden", async () => {
    const storage = await memory().createStorage();
    const upcast = {
      aggregates: {
        customer: {
          ...registry.aggregates.customer,
          upcasts: {
            customerBilled: {
              upcasts: [(payload: object) => ({ ...payload, email: "none" })],
            },
          },
        },
      },
      readModels: {},
    } as Registry;
    const aggregates = buildAggregates({ registry: upcast, ports: {} });
    const sealing = withPersonalData({
      eventStore: storage.eventStore,
      aggregates,
      processes: { byName: {} },
      keys: keysOver(storage.personalKeys),
    });
    const store = withUpcasting({ eventStore: sealing, aggregates, stored: storedTypesOf([]) });
    const billed = (version: number) =>
      pendingEvent({
        aggregateType: "customer",
        aggregateId: "c-1",
        version,
        type: "CustomerBilled",
        payload: { name: "Ana", iban: "ES00" },
      });
    await sealing.append({
      aggregateType: "customer",
      aggregateId: "c-1",
      expectedVersion: 0,
      events: [billed(1), billed(2)],
    });
    const [first] = await storage.eventStore.readAll({ afterPosition: 0, limit: 1 });
    const stored = first?.payload as Readonly<Record<string, SealedValue>>;
    const name = await seal({
      key: await createDisposableKey(),
      place: eventPlaces(aggregates, first as StoredEvent)("name").place,
      person: "c-1",
      category: "profile",
      value: "Ana",
      redacted: true,
    });
    expect(name.$personal.redacted).toBe(true);
    expect(stored.iban?.$personal).not.toHaveProperty("redacted");
    await storage.eventStore.reseal([
      { position: first?.position ?? 0, payload: { ...stored, name }, person: "c-1" },
    ]);

    const [redacted, whole] = await store.readAll({ afterPosition: 0, limit: 10 });
    expect(redacted?.payload).toEqual({ name: null, iban: "ES00", email: "none" });
    expect(redactedIn(redacted as StoredEvent)).toEqual(["name"]);
    expect(redactedIn(whole as StoredEvent)).toEqual([]);
    expect(redactedIn({ ...(redacted as StoredEvent) })).toEqual([]);
    const [opened] = await sealing.readByPerson({ person: "c-1", afterPosition: 0, limit: 1 });
    expect(redactedIn(opened as StoredEvent)).toEqual(["name"]);

    const invoices = await storage.personalKeys.get("c-1", "invoices");
    await storage.personalKeys.retain("c-1", invoices?.fingerprint ?? "", {
      since: "2026-02-01T00:00:00.000Z",
      lastActiveAt: "2026-01-01T00:00:00.000Z",
    });
    const [kept] = await store.readAll({ afterPosition: 0, limit: 1 });
    const hidden = withoutRetained(kept as StoredEvent);
    expect(hidden.payload).toEqual({ name: null, iban: null, email: "none" });
    expect(redactedIn(kept as StoredEvent)).toEqual(["name"]);
    expect(redactedIn(hidden)).toEqual(["name"]);
    const [direct] = await sealing.readAll({ afterPosition: 0, limit: 1 });
    expect(redactedIn(withoutRetained(direct as StoredEvent))).toEqual(["name"]);

    // None of it is new since any of them was read, and all of it is since the other was.
    const [held] = await storage.eventStore.readAll({ afterPosition: 0, limit: 1 });
    for (const read of [
      redacted,
      opened,
      kept,
      hidden,
      direct,
      withoutRetained(direct as StoredEvent),
    ]) {
      expect(redactedSince(read as StoredEvent, held as StoredEvent)).toBe(false);
    }
    expect(redactedSince(whole as StoredEvent, held as StoredEvent)).toBe(true);
    expect(redactedSince(whole as StoredEvent, { ...(held as StoredEvent), payload: null })).toBe(
      false,
    );
  });

  it("tells whom and under which category each field of an event it hands out was sealed, through an upcast and with what a forgetting kept hidden", async () => {
    const storage = await memory().createStorage();
    const upcast = {
      aggregates: {
        customer: {
          ...registry.aggregates.customer,
          upcasts: {
            customerBilled: {
              upcasts: [(payload: object) => ({ ...payload, email: "none" })],
            },
          },
        },
      },
      readModels: {},
    } as Registry;
    const aggregates = buildAggregates({ registry: upcast, ports: {} });
    const sealing = withPersonalData({
      eventStore: storage.eventStore,
      aggregates,
      processes: { byName: {} },
      keys: keysOver(storage.personalKeys),
    });
    const store = withUpcasting({ eventStore: sealing, aggregates, stored: storedTypesOf([]) });
    await sealing.append({
      aggregateType: "customer",
      aggregateId: "c-1",
      expectedVersion: 0,
      events: [
        pendingEvent({
          aggregateType: "customer",
          aggregateId: "c-1",
          version: 1,
          type: "CustomerBilled",
          payload: { name: "Ana", iban: "ES00" },
        }),
        pendingEvent({
          aggregateType: "customer",
          aggregateId: "c-1",
          version: 2,
          type: "CustomerRenamed",
          payload: { name: "Ana" },
        }),
      ],
    });
    const profile = await storage.personalKeys.get("c-1", "profile");
    const invoices = await storage.personalKeys.get("c-1", "invoices");
    const sealed = {
      name: { person: "c-1", category: "profile", key: profile?.fingerprint },
      iban: { person: "c-1", category: "invoices", key: invoices?.fingerprint },
    };

    const [billed, renamed] = await store.readAll({ afterPosition: 0, limit: 10 });
    expect(billed?.payload).toEqual({ name: "Ana", iban: "ES00", email: "none" });
    expect(envelopesIn(billed as StoredEvent)).toEqual(sealed);
    expect(envelopesIn(renamed as StoredEvent)).toEqual({});
    expect(envelopesIn({ ...(billed as StoredEvent) })).toEqual({});
    const [opened] = await sealing.readByPerson({ person: "c-1", afterPosition: 0, limit: 1 });
    expect(envelopesIn(opened as StoredEvent)).toEqual(sealed);
    const holding = (event: StoredEvent | undefined, person: string, value: unknown) => [
      ...keysHolding({ event: event as StoredEvent, person, value }),
    ];
    expect(holding(billed, "c-1", "Ana")).toEqual([profile?.fingerprint]);
    // Another person's, one no field holds sealed, and none.
    expect(holding(billed, "c-2", "Ana")).toEqual([]);
    expect(holding(billed, "c-1", "none")).toEqual([]);
    expect(holding(billed, "c-1", undefined)).toEqual([]);

    await storage.personalKeys.retain("c-1", invoices?.fingerprint ?? "", {
      since: "2026-02-01T00:00:00.000Z",
      lastActiveAt: "2026-01-01T00:00:00.000Z",
    });
    const [kept] = await store.readAll({ afterPosition: 0, limit: 1 });
    expect(envelopesIn(withoutRetained(kept as StoredEvent))).toEqual(sealed);
    const [direct] = await sealing.readAll({ afterPosition: 0, limit: 1 });
    expect(envelopesIn(withoutRetained(direct as StoredEvent))).toEqual(sealed);
    // Opened, as work that names no basis reads it, under the key in force alone.
    for (const event of [kept, direct]) {
      expect(openedUnder(withoutRetained(event as StoredEvent))).toEqual([
        { person: "c-1", fingerprint: profile?.fingerprint },
      ]);
    }
    // Forgotten, the fields read null, and their envelopes still say whose they were.
    await removeKeys(storage.personalKeys, "c-1");
    const [forgotten] = await sealing.readAll({ afterPosition: 0, limit: 1 });
    expect(forgotten?.payload).toEqual({ name: null, iban: null });
    expect(holding(forgotten, "c-1", null)).toEqual([]);
    expect(envelopesIn(forgotten as StoredEvent)).toEqual({
      name: { person: "c-1", category: "profile" },
      iban: { person: "c-1", category: "invoices" },
    });
  });

  it.each<[string, string, object, string]>([
    ["as it was written", "customerBilled", {}, "iban"],
    ["through a new name of its type", "customerCharged", { formerly: ["CustomerBilled"] }, "iban"],
    [
      "through an upcast that renames it",
      "customerBilled",
      {
        upcasts: [({ iban, ...rest }: { readonly iban: string }) => ({ ...rest, account: iban })],
      },
      "account",
    ],
    [
      "through a new name of its type and an upcast that renames it",
      "customerCharged",
      {
        formerly: ["CustomerBilled"],
        upcasts: [({ iban, ...rest }: { readonly iban: string }) => ({ ...rest, account: iban })],
      },
      "account",
    ],
  ])(
    "tells the category a field opened was sealed under and the one it is in since, %s",
    async (_, type, upcast, field) => {
      const storage = await memory().createStorage();
      const opening = (of: Registry) => {
        const aggregates = buildAggregates({ registry: of, ports: {} });
        const sealing = withPersonalData({
          eventStore: storage.eventStore,
          aggregates,
          processes: { byName: {} },
          keys: keysOver(storage.personalKeys),
        });
        return withUpcasting({ eventStore: sealing, aggregates, stored: storedTypesOf([]) });
      };
      const stream = { aggregateType: "customer", aggregateId: "c-1" };
      await opening(registry).append({
        ...stream,
        expectedVersion: 0,
        events: [
          pendingEvent({
            ...stream,
            version: 1,
            type: "CustomerBilled",
            payload: { name: "Ana", iban: "ES00" },
          }),
        ],
      });
      const since = opening({
        aggregates: {
          customer: {
            ...registry.aggregates.customer,
            events: {
              [type]: {
                payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
                  z.object({
                    name: notPersonal(z.string()),
                    [field]: personal(z.string(), { category: "contracts" }),
                  }),
                evolve: () => ({}),
              },
            },
            upcasts: { [type]: upcast },
          },
        },
        readModels: {},
      } as unknown as Registry);
      const told = async () => {
        const [event] = await since.readAll({ afterPosition: 0, limit: 1 });
        return [event, withoutRetained(event as StoredEvent)].map((each) =>
          openedFieldsOf(each as StoredEvent)
            .map((one) => [one.field, one.category, one.declared])
            .sort(([one], [other]) => (one === "name" ? -1 : other === "name" ? 1 : 0)),
        );
      };
      const fields = [
        ["name", "profile", null],
        [field, "invoices", "contracts"],
      ];
      expect(await told()).toEqual([fields, fields]);
      // What a forgetting kept is in no field of the copy that hides it.
      const profile = await storage.personalKeys.get("c-1", "profile");
      await storage.personalKeys.retain("c-1", profile?.fingerprint ?? "", {
        since: "2026-02-01T00:00:00.000Z",
        lastActiveAt: "2026-01-01T00:00:00.000Z",
      });
      expect(await told()).toEqual([fields, fields.slice(1)]);
    },
  );

  it("names the person a retired type's fields were sealed for, as it hands the event out, and nobody once they are forgotten", async () => {
    const storage = await memory().createStorage();
    const writing = withPersonalData({
      eventStore: storage.eventStore,
      aggregates: buildAggregates({ registry, ports: {} }),
      processes: { byName: {} },
      keys: keysOver(storage.personalKeys),
    });
    const { customerBilled: _, ...events } = registry.aggregates.customer?.events ?? {};
    const retired = buildAggregates({
      registry: {
        ...registry,
        aggregates: {
          ...registry.aggregates,
          customer: {
            ...registry.aggregates.customer,
            events,
            retired: { customerBilled: { retired: true } },
          },
        },
      } as Registry,
      ports: {},
    });
    const reading = withPersonalData({
      eventStore: storage.eventStore,
      aggregates: retired,
      processes: { byName: {} },
      keys: keysOver(storage.personalKeys),
    });
    await writing.append({
      aggregateType: "customer",
      aggregateId: "c-1",
      expectedVersion: 0,
      events: [
        pendingEvent({
          aggregateType: "customer",
          aggregateId: "c-1",
          version: 1,
          type: "CustomerBilled",
          payload: { name: "Ana", iban: "ES00" },
        }),
      ],
    });

    const [billed] = await reading.readAll({ afterPosition: 0, limit: 1 });
    expect(billed?.payload).toEqual({ name: "Ana", iban: "ES00" });
    expect(personOfEvent({ aggregates: retired, event: billed as StoredEvent })).toBe("c-1");
    await removeKeys(storage.personalKeys, "c-1");
    const [forgotten] = await reading.readAll({ afterPosition: 0, limit: 1 });
    expect(personOfEvent({ aggregates: retired, event: forgotten as StoredEvent })).toBeNull();
    const [stored] = await storage.eventStore.readAll({ afterPosition: 0, limit: 1 });
    expect(personOfEvent({ aggregates: retired, event: stored as StoredEvent })).toBe("c-1");
  });

  it("hides what a forgetting kept in a process's state as in an event's payload", async () => {
    const storage = await memory().createStorage();
    const sealing = withPersonalData({
      eventStore: storage.eventStore,
      aggregates: buildAggregates({ registry, ports: {} }),
      processes: {
        byName: {
          "signup.onboarding": {
            personal: {
              person: "customerId",
              fields: ["email"],
              categories: { email: DEFAULT_PERSONAL_CATEGORY },
            },
          },
        } as never,
      },
      keys: keysOver(storage.personalKeys),
    });
    await sealing.append({
      aggregateType: "process:signup.onboarding",
      aggregateId: "s-1",
      expectedVersion: 0,
      events: [
        pendingEvent({
          aggregateType: "process:signup.onboarding",
          aggregateId: "s-1",
          version: 1,
          type: "ProcessStarted",
          payload: { state: { customerId: "c-1", email: "ana@example.com" } },
        }),
      ],
    });
    const key = await storage.personalKeys.get("c-1", DEFAULT_PERSONAL_CATEGORY);
    await storage.personalKeys.retain("c-1", key?.fingerprint ?? "", {
      since: "2026-02-01T00:00:00.000Z",
      lastActiveAt: "2026-01-01T00:00:00.000Z",
    });
    const [started] = await sealing.readAll({ afterPosition: 0, limit: 1 });
    expect(withoutRetained(started as StoredEvent).payload).toEqual({
      state: { customerId: "c-1", email: null },
    });
  });

  it("checks the keys an append is given to seal under as those it seals under itself", async () => {
    const { storage, placed } = await setup();
    const appended: AppendArgs[] = [];
    const recording = withPersonalData({
      eventStore: {
        ...storage.eventStore,
        append: (args) => {
          appended.push(args);
          return storage.eventStore.append(args);
        },
      },
      aggregates: buildAggregates({ registry, ports: {} }),
      processes: { byName: {} },
      keys: keysOver(storage.personalKeys),
    });
    const given = { person: "c-9", fingerprint: "f-9" };
    await recording
      .append({
        aggregateType: "order",
        aggregateId: "o-1",
        expectedVersion: 0,
        events: [placed({ customerId: "c-2", total: 1 })].map((event) => ({
          ...event,
          payload: { customerId: "c-2", total: 1 },
        })),
        seals: [given],
      })
      .catch(() => undefined);
    expect(appended[0]?.seals).toEqual([given]);
  });

  it("keeps the key another writer added first", async () => {
    const { storage, store, registered } = await setup();
    const first = { key: "Zmlyc3Q=", fingerprint: "first", kid: null };
    await storage.personalKeys.add("c-1", DEFAULT_PERSONAL_CATEGORY, first);
    const concurrentKeys: PersonalKeyStore = { ...storage.personalKeys, get: async () => null };
    await expect(
      withPersonalData({
        eventStore: storage.eventStore,
        aggregates: buildAggregates({ registry, ports: {} }),
        processes: { byName: {} },
        keys: keysOver(concurrentKeys),
      }).append({
        aggregateType: "customer",
        aggregateId: "c-1",
        expectedVersion: 0,
        events: [registered(1, "ana@example.com")],
      }),
    ).rejects.toThrow();
    expect(await storage.personalKeys.get("c-1", DEFAULT_PERSONAL_CATEGORY)).toEqual(first);
    void store;
  });

  it("leaves events without personal fields or with a payload that is no record, and of aggregates it does not know, as they are", async () => {
    const { storage, store, calls } = await setup();
    const plain = [
      pendingEvent({
        aggregateType: "customer",
        aggregateId: "c-1",
        version: 1,
        type: "CustomerRenamed",
        payload: { name: "Ana" },
      }),
      pendingEvent({
        aggregateType: "customer",
        aggregateId: "c-1",
        version: 2,
        type: "CustomerRegistered",
        payload: null,
      }),
    ];
    await store.append({
      aggregateType: "customer",
      aggregateId: "c-1",
      expectedVersion: 0,
      events: plain,
    });
    await store.append({
      aggregateType: "process:x",
      aggregateId: "p-1",
      expectedVersion: 0,
      events: [
        pendingEvent({
          aggregateType: "process:x",
          aggregateId: "p-1",
          version: 1,
          type: "ProcessStarted",
          payload: "text",
        }),
      ],
    });
    expect(calls).toEqual([]);
    const all = await store.readAll({ afterPosition: 0, limit: 10 });
    expect(all.map((event) => [event.person, event.payload])).toEqual([
      [null, { name: "Ana" }],
      [null, null],
      [null, "text"],
    ]);
    expect(await storage.eventStore.readAll({ afterPosition: 0, limit: 10 })).toEqual(all);
    expect(await store.lastPosition()).toBe(3);
    // Written as given: whoever reseals has sealed the payload already.
    await store.reseal([{ position: 3, payload: { as: "given" }, person: "c-9" }]);
    expect(
      await storage.eventStore.readByPerson({ person: "c-9", afterPosition: 0, limit: 1 }),
    ).toMatchObject([{ payload: { as: "given" } }]);
    const marked = { aggregateType: "order", type: "OrderNoted", fingerprint: "f-1", marks: null };
    await store.recordMarks({ marks: [marked], at: "2026-01-01T00:00:00.000Z" });
    await store.recordSealed({ sets: [marked], through: 2 });
    expect(await storage.eventStore.marksOf()).toMatchObject([{ ...marked, sealedThrough: 2 }]);
    const lineage = {
      kind: "event",
      scope: "order",
      name: "OrderNoted",
      identity: "OrderNoted",
      role: "current",
    } as const;
    await store.recordLineage({ names: [lineage] });
    expect(await store.lineageNames()).toEqual([lineage]);
    expect(await storage.eventStore.lineageNames()).toEqual([lineage]);
  });

  it("hands out as the store gave it, with no copy, an event that holds nothing sealed", async () => {
    const { storage, store, registered } = await setup();
    const process = (version: number, type: string, payload: unknown) =>
      pendingEvent({ aggregateType: "process:x", aggregateId: "p-1", version, type, payload });
    await store.append({
      aggregateType: "customer",
      aggregateId: "c-1",
      expectedVersion: 0,
      events: [
        registered(1, "ana@example.com"),
        pendingEvent({
          aggregateType: "customer",
          aggregateId: "c-1",
          version: 2,
          type: "CustomerRenamed",
          payload: { name: "Ana" },
        }),
        pendingEvent({
          aggregateType: "customer",
          aggregateId: "c-1",
          version: 3,
          type: "CustomerRenamed",
          payload: null,
        }),
      ],
    });
    await store.append({
      aggregateType: "process:x",
      aggregateId: "p-1",
      expectedVersion: 0,
      events: [
        process(1, "ProcessStarted", { state: { email: "a@b.c" } }),
        process(2, "ProcessCompleted", { eventId: "e-1" }),
      ],
    });
    const given = await storage.eventStore.readAll({ afterPosition: 0, limit: 10 });
    const reading = withPersonalData({
      eventStore: { ...storage.eventStore, readAll: async () => given },
      aggregates: buildAggregates({ registry, ports: {} }),
      processes: { byName: {} },
      keys: keysOver(storage.personalKeys),
    });
    const read = await reading.readAll({ afterPosition: 0, limit: 10 });
    expect(read.map((event, index) => event === given[index])).toEqual([
      false,
      true,
      true,
      true,
      true,
    ]);
  });

  it("names the person on the event it seals, with every marked field absent too, and reads their events by person", async () => {
    const { storage, store, registered, placed } = await setup();
    const appended = await store.append({
      aggregateType: "customer",
      aggregateId: "c-1",
      expectedVersion: 0,
      events: [registered(1, "ana@example.com")],
    });
    expect(appended.events[0]?.person).toBe("c-1");
    await store.append({
      aggregateType: "order",
      aggregateId: "o-1",
      expectedVersion: 0,
      events: [placed({ customerId: "c-1", address: { street: "x" }, total: 1 })],
    });
    await store.append({
      aggregateType: "order",
      aggregateId: "o-2",
      expectedVersion: 0,
      events: [placed({ customerId: "c-2", total: 2 }, "o-2")],
    });
    await store.append({
      aggregateType: "customer",
      aggregateId: "c-1",
      expectedVersion: 1,
      events: [
        pendingEvent({
          aggregateType: "customer",
          aggregateId: "c-1",
          version: 2,
          type: "CustomerRenamed",
          payload: { name: "Ana" },
        }),
      ],
    });
    const stored = await storage.eventStore.readAll({ afterPosition: 0, limit: 10 });
    expect(stored.map((event) => event.person)).toEqual(["c-1", "c-1", "c-2", null]);

    const read = await store.readByPerson({ person: "c-1", afterPosition: 0, limit: 10 });
    expect(read.map((event) => [event.position, event.payload])).toEqual([
      [1, { email: "ana@example.com", plan: "pro" }],
      [2, { customerId: "c-1", address: { street: "x" }, total: 1 }],
    ]);
    expect(await store.firstPositions(["c-1", "c-2", "c-9"])).toEqual(
      new Map([
        ["c-1", 1],
        ["c-2", 3],
      ]),
    );
    // Many streams at once, opened as a load opens one.
    const loaded = async () =>
      new Map(
        await Promise.all(
          ["o-1", "o-2"].map(
            async (aggregateId) =>
              [
                aggregateId,
                (await store.load({ aggregateType: "order", aggregateId })).events,
              ] as const,
          ),
        ),
      );
    const opened = await store.loadMany({
      aggregateType: "order",
      aggregateIds: ["o-1", "o-2", "o-9"],
    });
    expect(opened).toEqual(await loaded());
    expect(opened.get("o-1")?.map((event) => event.payload)).toEqual([
      { customerId: "c-1", address: { street: "x" }, total: 1 },
    ]);
    await removeKeys(storage.personalKeys, "c-1");
    const after = await store.readByPerson({ person: "c-1", afterPosition: 1, limit: 10 });
    expect(after.map((event) => event.payload)).toEqual([
      { customerId: "c-1", address: null, total: 1 },
    ]);
    expect(
      (await store.loadMany({ aggregateType: "order", aggregateIds: ["o-1"] }))
        .get("o-1")
        ?.map((event) => event.payload),
    ).toEqual([{ customerId: "c-1", address: null, total: 1 }]);
  });

  it("refuses an event whose person field is empty", async () => {
    const { store, placed } = await setup();
    await expect(
      store.append({
        aggregateType: "order",
        aggregateId: "o-1",
        expectedVersion: 0,
        events: [placed({ customerId: "", address: { street: "x" }, total: 1 })],
      }),
    ).rejects.toThrow(
      new ValidationError('Event OrderPlaced of order:o-1 names no person in "customerId"', [
        { path: ["customerId"], message: "Expected a non-empty string" },
      ]),
    );
  });

  it("refuses an event whose person field is not a string or a number", async () => {
    const { store, placed } = await setup();
    await expect(
      store.append({
        aggregateType: "order",
        aggregateId: "o-1",
        expectedVersion: 0,
        events: [placed({ customerId: { id: "c-1" }, address: { street: "x" }, total: 1 })],
      }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it("refuses an event that carries an envelope, in a marked field or any other, at any depth", async () => {
    const { store, placed, registered } = await setup();
    const envelope = { $personal: { person: "c-9", key: "k", iv: "iv", data: "d" } };
    const refusal = (type: string, stream: string, ...path: (string | number)[]) =>
      new ValidationError(
        `Event ${type} of ${stream} carries a sealed value in "${path.join(".")}": personal fields are sealed by the runtime, never by a handler`,
        [{ path, message: "Expected a value, not an envelope" }],
      );
    await expect(
      store.append({
        aggregateType: "order",
        aggregateId: "o-1",
        expectedVersion: 0,
        events: [placed({ customerId: "c-1", address: envelope, total: 1 })],
      }),
    ).rejects.toThrow(refusal("OrderPlaced", "order:o-1", "address"));
    await expect(
      store.append({
        aggregateType: "order",
        aggregateId: "o-1",
        expectedVersion: 0,
        events: [placed({ customerId: "c-1", address: { street: "x" }, total: envelope })],
      }),
    ).rejects.toThrow(refusal("OrderPlaced", "order:o-1", "total"));
    const nested = store.append({
      aggregateType: "order",
      aggregateId: "o-1",
      expectedVersion: 0,
      events: [
        placed({
          customerId: "c-1",
          address: { street: "x" },
          total: { state: { notes: ["none", { by: envelope }] } },
        }),
      ],
    });
    await expect(nested).rejects.toThrow(
      refusal("OrderPlaced", "order:o-1", "total", "state", "notes", 1, "by"),
    );
    await expect(nested).rejects.toMatchObject({
      issues: [{ path: ["total", "state", "notes", 1, "by"] }],
    });
    await expect(
      store.append({
        aggregateType: "customer",
        aggregateId: "c-1",
        expectedVersion: 0,
        events: [
          {
            ...registered(1, "ana@example.com"),
            type: "CustomerRenamed",
            payload: { to: envelope },
          },
        ],
      }),
    ).rejects.toThrow(refusal("CustomerRenamed", "customer:c-1", "to"));
  });

  it("takes a number for a person's id", async () => {
    const { storage, store, placed } = await setup();
    await store.append({
      aggregateType: "order",
      aggregateId: "o-1",
      expectedVersion: 0,
      events: [placed({ customerId: 42, address: { street: "x" }, total: 1 })],
    });
    expect(
      (await storage.personalKeys.get("42", DEFAULT_PERSONAL_CATEGORY))?.fingerprint,
    ).toHaveLength(24);
  });

  it("seals the fields of each category under the person's key of that category, and forgets one category alone", async () => {
    const { storage, store } = await setup();
    const billed = { name: "Ana", iban: "ES00", email: "ana@example.com" };
    await store.append({
      aggregateType: "customer",
      aggregateId: "c-1",
      expectedVersion: 0,
      events: [
        pendingEvent({
          aggregateType: "customer",
          aggregateId: "c-1",
          version: 1,
          type: "CustomerBilled",
          payload: billed,
        }),
      ],
    });
    const [stored] = await storage.eventStore.readAll({ afterPosition: 0, limit: 10 });
    const sealed = stored?.payload as Record<string, SealedValue>;
    const keyOf = async (category: string) =>
      (await storage.personalKeys.get("c-1", category))?.fingerprint;
    const [profile, invoices, plain] = await Promise.all(
      ["profile", "invoices", DEFAULT_PERSONAL_CATEGORY].map(keyOf),
    );
    expect(new Set([profile, invoices, plain]).size).toBe(3);
    expect(sealed.name?.$personal).toMatchObject({ category: "profile", key: profile });
    expect(sealed.iban?.$personal).toMatchObject({ category: "invoices", key: invoices });
    expect(sealed.email?.$personal).toMatchObject({ key: plain });
    expect(sealed.email?.$personal).not.toHaveProperty("category");

    const loaded = await store.load({ aggregateType: "customer", aggregateId: "c-1" });
    expect(loaded.events[0]?.payload).toEqual(billed);
    expect(loaded.opened).toHaveLength(3);
    expect(openedUnder(loaded.events[0] as StoredEvent)).toEqual(
      expect.arrayContaining([{ person: "c-1", fingerprint: invoices }]),
    );

    await storage.personalKeys.remove("c-1", invoices ?? "");
    const after = await store.load({ aggregateType: "customer", aggregateId: "c-1" });
    expect(after.events[0]?.payload).toEqual({ ...billed, iban: null });
    expect(after.opened?.map(({ fingerprint }) => fingerprint)).not.toContain(invoices);
  });

  it("opens what a key kept past a forgetting sealed, naming it retained, which the store checks as such", async () => {
    const { storage, store, registered } = await setup();
    await store.append({
      aggregateType: "customer",
      aggregateId: "c-1",
      expectedVersion: 0,
      events: [registered(1, "ana@example.com")],
    });
    const fingerprint =
      (await storage.personalKeys.get("c-1", DEFAULT_PERSONAL_CATEGORY))?.fingerprint ?? "";
    await storage.personalKeys.retain("c-1", fingerprint, {
      since: "2026-01-01T00:00:00.000Z",
      lastActiveAt: "2025-12-01T00:00:00.000Z",
    });
    const loaded = await store.load({ aggregateType: "customer", aggregateId: "c-1" });
    expect(loaded.events[0]?.payload).toEqual({ email: "ana@example.com", plan: "pro" });
    expect(loaded.opened).toEqual([{ person: "c-1", fingerprint, retained: true }]);
    const append = (persons: readonly KeyedPerson[]) =>
      store.append({
        aggregateType: "customer",
        aggregateId: "c-1",
        expectedVersion: 1,
        events: [registered(2, "ana@again.example")],
        persons,
      });
    await expect(append([{ person: "c-1", fingerprint }])).rejects.toBeInstanceOf(
      ForgottenSinceLoadError,
    );
    // Refused before a key was created to seal under.
    expect(await storage.personalKeys.get("c-1", DEFAULT_PERSONAL_CATEGORY)).toBeNull();
    await append(loaded.opened ?? []);
    const again = await storage.personalKeys.get("c-1", DEFAULT_PERSONAL_CATEGORY);
    expect(again?.fingerprint).not.toBe(fingerprint);
    expect(
      (await store.load({ aggregateType: "customer", aggregateId: "c-1" })).events.map(
        (event) => (event.payload as { email: unknown }).email,
      ),
    ).toEqual(["ana@example.com", "ana@again.example"]);
  });
});

describe("withPersonalData on a process's lifecycle events", () => {
  const processes = {
    byName: {
      "signup.onboarding": {
        personal: {
          person: "customerId",
          fields: ["email"],
          categories: { email: DEFAULT_PERSONAL_CATEGORY },
        },
      },
      "signup.plain": { personal: null },
    },
  } as unknown as Pick<ProcessesRuntime, "byName">;
  const stream = { aggregateType: "process:signup.onboarding", aggregateId: "s-1" };

  const lifecycleSetup = async () => {
    const storage = await memory().createStorage();
    const appended: AppendArgs[] = [];
    const store = withPersonalData({
      eventStore: {
        ...storage.eventStore,
        append: (args) => {
          appended.push(args);
          return storage.eventStore.append(args);
        },
      },
      aggregates: buildAggregates({ registry, ports: {} }),
      processes,
      keys: keysOver(storage.personalKeys),
    });
    const lifecycle = (
      version: number,
      type: string,
      payload: object,
      aggregateType = stream.aggregateType,
    ) => pendingEvent({ aggregateType, aggregateId: "s-1", version, type, payload });
    const append = (events: ReturnType<typeof lifecycle>[], args: Partial<AppendArgs> = {}) =>
      store.append({
        aggregateType: events[0]?.aggregateType ?? stream.aggregateType,
        aggregateId: "s-1",
        expectedVersion: (events[0]?.version ?? 1) - 1,
        events,
        ...args,
      });
    return { storage, store, appended, lifecycle, append };
  };

  it("seals the state's personal fields under whom it names, and opens them on every read", async () => {
    const { storage, store, lifecycle, append } = await lifecycleSetup();
    const state = { customerId: "c-1", email: "ana@example.com", nudges: 1 };
    await append([lifecycle(1, "ProcessHandled", { state, eventId: "e-1" })]);

    const [stored] = await storage.eventStore.readAll({ afterPosition: 0, limit: 10 });
    const sealed = (stored?.payload as { state: Record<string, unknown> } | undefined)?.state ?? {};
    expect(isSealed(sealed.email)).toBe(true);
    expect(sealed.customerId).toBe("c-1");
    expect(stored?.person).toBe("c-1");
    expect(JSON.stringify(stored)).not.toContain("ana@example.com");

    const fingerprint = (await storage.personalKeys.get("c-1", DEFAULT_PERSONAL_CATEGORY))
      ?.fingerprint;
    const loaded = await store.load(stream);
    expect(loaded.events[0]?.payload).toEqual({ state, eventId: "e-1" });
    expect(loaded.opened).toEqual([{ person: "c-1", fingerprint }]);
    expect(openedUnder(loaded.events[0] as StoredEvent)).toEqual([{ person: "c-1", fingerprint }]);
    const [byPerson] = await store.readByPerson({ person: "c-1", afterPosition: 0, limit: 10 });
    expect(byPerson?.payload).toEqual({ state, eventId: "e-1" });

    await removeKeys(storage.personalKeys, "c-1");
    expect((await store.load(stream)).events[0]?.payload).toEqual({
      state: { ...state, email: null },
      eventId: "e-1",
    });
  });

  it("leaves alone what names nobody: no state, a state with no person yet, a process that marks nothing or is gone", async () => {
    const { storage, store, lifecycle, append } = await lifecycleSetup();
    await append([
      lifecycle(1, "ProcessStarted", { state: { customerId: null, email: null }, eventId: "e-1" }),
      lifecycle(2, "ProcessCompleted", { eventId: "e-2" }),
    ]);
    await append([
      lifecycle(1, "ProcessStarted", { state: { email: "a@b.c" } }, "process:signup.plain"),
    ]);
    await append([
      lifecycle(1, "ProcessStarted", { state: { email: "a@b.c" } }, "process:signup.gone"),
    ]);

    const stored = await storage.eventStore.readAll({ afterPosition: 0, limit: 10 });
    expect(stored.map((event) => [event.person, event.payload])).toEqual([
      [null, { state: { customerId: null, email: null }, eventId: "e-1" }],
      [null, { eventId: "e-2" }],
      [null, { state: { email: "a@b.c" } }],
      [null, { state: { email: "a@b.c" } }],
    ]);
    expect(await storage.personalKeys.get("c-1", DEFAULT_PERSONAL_CATEGORY)).toBeNull();
    expect(await store.readAll({ afterPosition: 0, limit: 10 })).toEqual(stored);
  });

  it("touches whom a lifecycle event's state names, and nobody for one that names nobody or carries no state", async () => {
    const { appended, lifecycle, append } = await lifecycleSetup();
    await append([
      lifecycle(1, "ProcessStarted", { state: { customerId: null, email: null } }),
      // Even one that carries a person.
      { ...lifecycle(2, "ProcessHandled", { eventId: "e-1" }), person: "c-9" },
    ]);
    await append([lifecycle(3, "ProcessHandled", { state: { customerId: "c-1", email: null } })]);
    expect(appended.map(({ touches }) => touches)).toEqual([[], ["c-1"]]);
  });

  it("refuses an envelope in a state, whatever its process marks", async () => {
    const { lifecycle, append } = await lifecycleSetup();
    const envelope = { $personal: { person: "c-1", key: "k", iv: "i", data: "d" } };
    for (const aggregateType of [stream.aggregateType, "process:signup.plain"]) {
      await expect(
        append([
          lifecycle(
            1,
            "ProcessHandled",
            { state: { customerId: "c-1", note: envelope } },
            aggregateType,
          ),
        ]),
      ).rejects.toThrow(
        `State of process ${aggregateType.slice("process:".length)} for s-1 carries a sealed value in "note": personal fields are sealed by the runtime, never by a handler`,
      );
    }
  });

  it("refuses a personal value with nobody named, and appends while its person is restricted never", async () => {
    const { storage, lifecycle, append } = await lifecycleSetup();
    await expect(
      append([lifecycle(1, "ProcessHandled", { state: { customerId: null, email: "a@b.c" } })]),
    ).rejects.toThrow(ValidationError);

    await storage.persons.restrict("c-1", {
      ground: "accuracy-contested",
      categories: null,
      since: new Date(0),
      by: "r-3",
    });
    await expect(
      append([lifecycle(1, "ProcessHandled", { state: { customerId: "c-1", email: null } })]),
    ).rejects.toThrow(ProcessingRestrictedError);
  });

  it("refuses to seal anew under a key other than the one the instance was loaded under", async () => {
    const { storage, lifecycle, append } = await lifecycleSetup();
    const state = { customerId: "c-1", email: "ana@example.com" };
    await append([lifecycle(1, "ProcessHandled", { state })]);
    const fingerprint =
      (await storage.personalKeys.get("c-1", DEFAULT_PERSONAL_CATEGORY))?.fingerprint ?? null;
    await removeKeys(storage.personalKeys, "c-1");

    await expect(
      append([lifecycle(2, "ProcessHandled", { state })], {
        persons: [{ person: "c-1", fingerprint }],
      }),
    ).rejects.toThrow(ForgottenSinceLoadError);
  });
});

describe("sealedCategoriesIn", () => {
  it("tells of a field every category what it reads as was sealed in, and none no key opened", () => {
    const from: StoredEvent = {
      ...pendingEvent({ aggregateId: "c-1", version: 1, id: "e-1" }),
      position: 1,
    };
    const of = (category: string, key?: string) => ({
      person: "c-1",
      category,
      ...(key === undefined ? {} : { key }),
    });
    const to = carryOpening({
      from,
      to: { ...from, id: "e-2" },
      envelopes: () => ({
        envelopes: { note: of("contact", "k-1"), gone: of("cards") },
        givers: { note: [of("contact", "k-1"), of("cards", "k-2")] },
        shared: { label: [of("invoices", "k-3")] },
        untold: [of("health", "k-4")],
      }),
    });
    const categories = sealedCategoriesIn(to);
    expect(["note", "label", "gone"].map(categories)).toEqual([
      ["contact", "cards", "health"],
      ["invoices", "health"],
      ["health"],
    ]);
    expect(sealedCategoriesIn(from)("note")).toEqual([]);
  });
});

describe("carryOpening", () => {
  const event = (id: string): StoredEvent => ({
    ...pendingEvent({ aggregateId: "c-1", version: 1, id }),
    position: 1,
  });

  it("tells a copy's envelopes once, when first asked for, and a copy of that copy by the same telling", () => {
    const from = event("e-1");
    const to = event("e-2");
    const hidden = event("e-3");
    const note = { person: "c-1", category: "invoices" };
    let told = 0;
    carryOpening({
      from,
      to,
      hidden,
      envelopes: () => {
        told += 1;
        return {
          envelopes: { note },
          givers: {},
          shared: {},
          untold: [],
        };
      },
    });
    const again = carryOpening({ from: to, to: event("e-4") });
    expect(told).toBe(0);

    expect([envelopesIn(to), envelopesIn(to), envelopesIn(hidden), envelopesIn(again)]).toEqual(
      Array(4).fill({ note }),
    );
    expect(told).toBe(1);
  });
});
