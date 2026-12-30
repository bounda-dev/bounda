import { describe, expect, it } from "vitest";
import type { Storage } from "../../adapter/adapter.ts";
import type {
  AcceptedCategory,
  AcceptedField,
} from "../../adapter/storage/accepted-declaration-store.ts";
import { pendingEvent, testDeadLetter, testMetadata } from "../../adapter/testing/fixtures.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { memory } from "../../memory/index.ts";
import { BOUNDA_AGGREGATE, PERSONAL_DATA_FORGOTTEN_EVENT } from "../../modules/bounda-events.ts";
import type { PersonalDataModule } from "../../modules/personal-data.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import { storedTypesOf } from "../aggregate/stored-types.ts";
import { withReadGuard } from "../aggregate/upcasting.ts";
import type { ProcessesRuntime } from "../process/build-processes.ts";
import { processAggregateType } from "../process/lifecycle.ts";
import {
  createTestSealer,
  NEVER_DUE,
  newStoredKey,
  openedKey,
  testWrapping,
} from "../test-support.ts";
import { BACKFILL_PREFIX } from "./backfill.ts";
import { buildPersonalCategories } from "./categories.ts";
import { commandPlaces, eventPlaces } from "./places.ts";
import { createValuePlacing } from "./placing.ts";

import { NO_STORED_MARKS } from "./stored-marks.ts";

const day = (count: number): string =>
  new Date(Date.parse("2026-06-01T00:00:00.000Z") + count * 86_400_000).toISOString();

const said = { purposes: ["Serve the person"], holds: ["identifiers"], sources: ["data-subject"] };
const EVENT = "event:customer.Ordered:address";
const STATE = "process:shipping:address";
const WARRANTY = "event:customer.Ordered:site";
const REMIND = "command:customer.Remind:address";

const categories = buildPersonalCategories({
  module: {
    laws: ["gdpr"],
    automatedDecisions: {},
    categories: {
      orders: { basis: "contract", retention: "1y", ...said },
      audits: { basis: "legal-obligation", retention: "6y", ...said },
      warranties: { basis: "contract", retention: "10y", ...said },
    },
  } as unknown as PersonalDataModule,
  retention: null,
  fields: new Map([
    [EVENT, { name: "customer.Ordered.address", category: "audits" }],
    [STATE, { name: "shipping.address", category: "audits" }],
    [WARRANTY, { name: "customer.Ordered.site", category: "warranties" }],
    [REMIND, { name: "customer.Remind.address", category: "audits" }],
  ]),
});

const personal = { person: null, fields: ["address"], categories: { address: "audits" } };

const commandOf = (type: string, marks: typeof personal | null) => ({
  aggregate: { name: "customer", identity: "customer" },
  command: { type, identity: type, personal: marks, schemaVersion: 2 },
});

const aggregatesOf = (ordered: object): AggregatesRuntime =>
  ({
    byName: {
      customer: {
        name: "customer",
        identity: "customer",
        snapshot: {},
        retired: new Set(),
        retiredProcesses: new Set(),
        lineage: new Map([["Ordered", { type: "Ordered", retired: false, identity: "Ordered" }]]),
        eventsByType: { Ordered: ordered },
      },
    },
    commandLineage: new Map([
      ["Remind", commandOf("Remind", personal)],
      ["Ping", commandOf("Ping", null)],
    ]),
    storedMarks: NO_STORED_MARKS,
    retiredAggregates: [],
    storedStream: (type: string) => type,
  }) as unknown as AggregatesRuntime;

const AGGREGATES = aggregatesOf({ personal, schemaVersion: 1 });

const processes = {
  byName: { shipping: { name: "shipping", identity: "shipping", personal } },
} as unknown as ProcessesRuntime;

// Accepted in `orders` the first day, and in `audits` since the tenth.
const MOVED: AcceptedField = {
  categories: ["audits"],
  acceptedAt: day(10),
  before: [{ categories: ["orders"], acceptedAt: day(0) }],
};

interface Enveloped {
  readonly $personal: { readonly key: string; readonly category: string };
}

// `guarded` as an app reads, which refuses what newer code wrote.
const opened = async (
  field: AcceptedField = MOVED,
  { guarded = false, aggregates = AGGREGATES, wrapping = testWrapping(createFixedClock()) } = {},
) => {
  const stored = await memory().createStorage();
  let keyReads = 0;
  const storage: Storage = {
    ...stored,
    transact: (work) =>
      stored.transact(({ personalKeys, eventStore, ...transaction }) =>
        work({
          ...transaction,
          personalKeys: {
            ...personalKeys,
            find: (...asked) => {
              keyReads += 1;
              return personalKeys.find(...asked);
            },
          },
          eventStore: guarded
            ? withReadGuard({ eventStore, aggregates, stored: storedTypesOf([]) })
            : eventStore,
        }),
      ),
  };
  await storage.transact((transaction) =>
    transaction.acceptedDeclaration.put({
      categories: {},
      fields: { [EVENT]: field, [STATE]: field },
    }),
  );
  const orders = await newStoredKey();
  await storage.personalKeys.add("c-1", "orders", orders);
  const told: string[] = [];
  const sealer = createTestSealer();
  const placing = createValuePlacing({
    storage,
    categories,
    aggregates,
    processes,
    wrapping,
    marks: "m1",
    batchSize: 2,
    clock: createFixedClock(new Date(day(20))),
    sealedForGood: () => told.push("sealed"),
    retentionDue: NEVER_DUE,
  });
  const sealedIn = async (category: string, key = orders, person = "c-1") => ({
    address: await sealer.seal({
      key: await openedKey(key),
      person,
      category,
      value: "1 Main St",
    }),
  });
  const versions = new Map<string, number>();
  const write = async (
    timestamp: string,
    payload: unknown,
    [aggregateType, type]: readonly [string, string] = ["customer", "Ordered"],
    schemaVersion = 1,
  ): Promise<void> => {
    const expectedVersion = versions.get(aggregateType) ?? 0;
    versions.set(aggregateType, expectedVersion + 1);
    const id = `${aggregateType}-${expectedVersion}`;
    const event = { id, aggregateType, aggregateId: "c-1", type, person: "c-1" };
    await storage.eventStore.append({
      aggregateType,
      aggregateId: "c-1",
      expectedVersion,
      events: [
        {
          ...pendingEvent({
            aggregateType,
            aggregateId: "c-1",
            version: expectedVersion + 1,
            type,
          }),
          metadata: { ...testMetadata, schemaVersion },
          id,
          payload: await sealer.keptIn(payload, eventPlaces(aggregates, event)),
          timestamp,
          person: "c-1",
        },
      ],
    });
  };
  const events = () => storage.eventStore.readAll({ afterPosition: 0, limit: 100 });
  // The category each event's address is in, `gone` under a key the person does not hold.
  const placed = async (): Promise<readonly string[]> => {
    const held = new Set(
      (await storage.personalKeys.list("c-1")).map((one) => one.key.fingerprint),
    );
    return (await events()).flatMap(({ payload }) => {
      const { address, state } = payload as {
        readonly address?: Enveloped;
        readonly state?: { readonly address: Enveloped };
      };
      const value = address ?? state?.address;
      if (value === undefined) return [];
      return [held.has(value.$personal.key) ? value.$personal.category : "gone"];
    });
  };
  return {
    storage,
    orders,
    placing,
    told,
    sealer,
    sealedIn,
    write,
    events,
    placed,
    keyReads: () => keyReads,
  };
};

const walked = async (storage: Storage, position: number): Promise<void> => {
  await storage.checkpointStore.set(`${BACKFILL_PREFIX}m1:started`, 1);
  await storage.checkpointStore.set(`${BACKFILL_PREFIX}m1:stores`, 1);
  await storage.checkpointStore.set(`${BACKFILL_PREFIX}m1:position`, position);
};

describe("before a forgetting asked for now", () => {
  it("puts every value of the person where its field is, a page at a time, a process's state too", async () => {
    const { placing, sealedIn, write, placed, events } = await opened();
    for (const at of [day(1), day(2), day(3)]) await write(at, await sealedIn("orders"));
    await write(day(4), { state: await sealedIn("orders"), kept: true }, [
      processAggregateType("shipping"),
      "ProcessStarted",
    ]);
    await placing.now("c-1", () => true);
    expect(await placed()).toEqual(["audits", "audits", "audits", "audits"]);
    expect((await events()).at(-1)?.payload).toMatchObject({ kept: true });
    expect((await events())[0]?.payload).toMatchObject({
      address: { $personal: { before: ["orders"] } },
    });
  });

  it("reads only what came after the walk", async () => {
    const { placing, sealedIn, write, placed, storage } = await opened();
    for (const at of [day(1), day(2), day(3)]) await write(at, await sealedIn("orders"));
    await walked(storage, 2);
    await placing.now("c-1", () => true);
    expect(await placed()).toEqual(["orders", "orders", "audits"]);
  });

  it.each([
    ["orders", ["audits", "letters"]],
    ["audits", ["audits", "letters"]],
    ["letters", ["orders", "letters"]],
    ["others", ["orders", "letters"]],
  ] as const)(
    "puts where its field is only what one of %s reaches, where it was or there",
    async (category, expected) => {
      const { placing, sealedIn, write, placed, storage } = await opened();
      const letters = await newStoredKey();
      await storage.personalKeys.add("c-1", "letters", letters);
      await write(day(1), await sealedIn("orders"));
      await write(day(2), { personId: "c-1", state: await sealedIn("letters", letters) }, [
        "customer",
        "Unmarked",
      ]);
      await placing.now("c-1", (key) => key.category === category);
      expect(await placed()).toEqual(expected);
    },
  );

  it("puts beside the key one of keys names what belongs in its category", async () => {
    const { placing, sealedIn, write, placed, storage } = await opened();
    const audits = await newStoredKey();
    await storage.personalKeys.add("c-1", "audits", audits);
    await write(day(1), await sealedIn("orders"));
    await placing.now("c-1", ({ key }) => key.fingerprint === audits.fingerprint);
    expect(await placed()).toEqual(["audits"]);
  });

  it("leaves alone a field that never moved", async () => {
    const { before: _, ...still } = MOVED;
    const { placing, sealedIn, write, placed } = await opened(still);
    await write(day(1), await sealedIn("orders"));
    await placing.now("c-1", () => true);
    expect(await placed()).toEqual(["orders"]);
  });

  it.each([
    ["none", 2, false],
    ["one", 1, true],
  ] as const)(
    "opens the keys of an app that only marked a field beside others where %s it wrote since the walk is in an older shape",
    async (_which, version, asks) => {
      const { before: _, ...still } = MOVED;
      const down = testWrapping(createFixedClock());
      const { placing, sealedIn, write, storage } = await opened(still, {
        aggregates: aggregatesOf({
          personal,
          schemaVersion: 2,
          upcasts: [({ address }: { address: unknown }) => ({ address, site: address })],
        }),
        wrapping: {
          ...down,
          over: (keys) => ({
            ...down.over(keys),
            heldAll: () => Promise.reject(new Error("the key service is down")),
          }),
        },
      });
      await storage.transact((transaction) =>
        transaction.acceptedDeclaration.put({
          categories: {},
          fields: {
            [EVENT]: still,
            [EVENT.replace("address", "site")]: { ...still, acceptedAt: day(12) },
          },
        }),
      );
      await write(day(1), await sealedIn("orders"), undefined, version);
      await walked(storage, 1);
      for (const at of [day(13), day(14), day(15)]) {
        await write(at, await sealedIn("orders"), undefined, at === day(15) ? version : 2);
      }
      const now = placing.now("c-1", () => true);
      await (asks ? expect(now).rejects.toThrow("down") : expect(now).resolves.toBeUndefined());
    },
  );

  it("leaves alone what is in the clear, another person's, or under no key left", async () => {
    const { placing, sealedIn, write, events, orders } = await opened();
    await write(day(1), { address: "in the clear" });
    await write(day(2), await sealedIn("orders", orders, "c-2"));
    await write(day(3), null);
    await write(day(4), await sealedIn("orders", await newStoredKey()));
    const before = await events();
    await placing.now("c-1", () => true);
    expect(await events()).toEqual(before);
  });

  it("leaves where it is what another field's move to the same category waits to take, as the walk does", async () => {
    const { placing, sealedIn, write, placed, storage } = await opened();
    const letters = await newStoredKey();
    await storage.personalKeys.add("c-1", "letters", letters);
    await write(day(1), await sealedIn("letters", letters));
    await storage.transact((transaction) =>
      transaction.acceptedDeclaration.put({
        categories: {
          letters: {
            retention: null,
            survivesRequest: true,
            survivesObjection: true,
            survivesTenant: true,
            acceptedAt: day(0),
          },
        },
        fields: { [EVENT]: MOVED, [STATE]: { ...MOVED, categories: ["letters", "audits"] } },
      }),
    );
    await placing.now("c-1", () => true);
    expect(await placed()).toEqual(["letters"]);
  });

  it.each([[["address", "site"]], [["site", "address"]]])(
    "puts what gives %s past a forgetting before for longer",
    async (fields) => {
      const { placing, sealedIn, write, storage, events } = await opened(MOVED, {
        aggregates: aggregatesOf({
          personal: { person: null, fields, categories: { address: "audits", site: "warranties" } },
          schemaVersion: 2,
          upcasts: [({ address }: { address: unknown }) => ({ address, site: address })],
        }),
      });
      const keptFor = (years: number, survives: boolean): AcceptedCategory => ({
        retention: { months: years * 12, ms: 0 },
        survivesRequest: survives,
        survivesObjection: survives,
        survivesTenant: survives,
        acceptedAt: day(0),
      });
      await storage.transact((transaction) =>
        transaction.acceptedDeclaration.put({
          categories: { audits: keptFor(6, true), warranties: keptFor(10, false) },
          fields: { [EVENT]: MOVED, [WARRANTY]: { ...MOVED, categories: ["warranties"] } },
        }),
      );
      await write(day(1), await sealedIn("orders"));
      await placing.now("c-1", () => true);
      expect((await events())[0]?.payload).toMatchObject({
        address: { $personal: { category: "audits" } },
      });
    },
  );

  it("has what else the value gives wait where it goes, when its own move waits", async () => {
    const { placing, sealedIn, write, storage, events } = await opened(MOVED, {
      aggregates: aggregatesOf({
        personal: {
          person: null,
          fields: ["address", "site"],
          categories: { address: "audits", site: "orders" },
        },
        schemaVersion: 2,
        upcasts: [({ address }: { address: unknown }) => ({ address, site: address })],
      }),
    });
    const keptFor = (years: number, survives: boolean): AcceptedCategory => ({
      retention: { months: years * 12, ms: 0 },
      survivesRequest: survives,
      survivesObjection: survives,
      survivesTenant: survives,
      acceptedAt: day(0),
    });
    const letters = await newStoredKey();
    await storage.personalKeys.add("c-1", "letters", letters);
    const before = { categories: ["letters"], acceptedAt: day(0) };
    await storage.transact((transaction) =>
      transaction.acceptedDeclaration.put({
        categories: {
          audits: keptFor(6, true),
          warranties: keptFor(10, false),
          orders: keptFor(1, false),
        },
        fields: {
          [EVENT]: { ...MOVED, before: [before] },
          [WARRANTY]: {
            categories: ["warranties", "orders"],
            acceptedAt: day(12),
            before: [
              before,
              { categories: ["warranties"], acceptedAt: day(10), renamed: day(10), walked: 9 },
            ],
          },
        },
      }),
    );
    await write(day(1), await sealedIn("letters", letters));
    await placing.now("c-1", ({ category }) => category === "letters");
    expect((await events())[0]?.payload).toMatchObject({
      address: { $personal: { category: "audits" } },
    });
    const declaration = await storage.acceptedDeclaration.get();
    expect(declaration?.fields?.[WARRANTY]?.categories).toEqual(["audits", "warranties", "orders"]);
  });

  it.each([
    [
      "holds something in the clear beside it",
      ({ address }: { address: unknown }) => ({ address }),
    ],
    [
      "its upcast throws on, by the name it is stored under",
      () => {
        throw new Error("the upcast reads no such value");
      },
    ],
  ])("puts the value of one in an older shape that %s", async (_, upcast) => {
    const { placing, sealedIn, write, events } = await opened(MOVED, {
      aggregates: aggregatesOf({ personal, schemaVersion: 2, upcasts: [upcast] }),
    });
    await write(day(1), { ...(await sealedIn("orders")), floor: 3 });
    await placing.now("c-1", () => true);
    expect((await events())[0]?.payload).toMatchObject({
      address: { $personal: { category: "audits" } },
      floor: 3,
    });
  });

  it.each([
    ["another person holds", true],
    ["nobody holds a key of any more", false],
  ])("puts what its upcast gives only beside a value %s", async (_, theirs) => {
    const { placing, sealedIn, write, storage, events } = await opened(MOVED, {
      aggregates: aggregatesOf({
        personal,
        schemaVersion: 2,
        upcasts: [
          ({ address, partner }: { address: unknown; partner: unknown }) => ({
            partner,
            address: partner ? address : null,
          }),
        ],
      }),
    });
    const other = await newStoredKey();
    if (theirs) await storage.personalKeys.add("c-2", "orders", other);
    const { address: partner } = await sealedIn("orders", other, "c-2");
    await write(day(1), { ...(await sealedIn("orders")), partner });
    await placing.now("c-1", () => true);
    expect((await events())[0]?.payload).toMatchObject({
      address: { $personal: { category: "audits" } },
      partner: { $personal: { person: "c-2", key: other.fingerprint, category: "orders" } },
    });
  });

  it("reads the person's keys no more often for more events in an older shape", async () => {
    const readsFor = async (events: number): Promise<number> => {
      const { placing, sealedIn, write, placed, keyReads } = await opened(MOVED, {
        aggregates: aggregatesOf({
          personal,
          schemaVersion: 2,
          upcasts: [({ address }: { address: unknown }) => ({ address })],
        }),
      });
      for (let at = 1; at <= events; at += 1) await write(day(at), await sealedIn("orders"));
      const before = keyReads();
      await placing.now("c-1", () => true);
      expect(await placed()).toEqual(Array.from({ length: events }, () => "audits"));
      return keyReads() - before;
    };
    expect(await readsFor(2)).toBe(await readsFor(1));
  });

  it("notes that its marks walk once it put something, so the walk of any others begins again", async () => {
    const { placing, sealedIn, write, storage } = await opened();
    const startedOf = (marks: string) =>
      storage.checkpointStore.get(`${BACKFILL_PREFIX}${marks}:started`);
    await placing.now("c-1", () => true);
    expect(await startedOf("m1")).toBe(0);
    await write(day(1), await sealedIn("orders"));
    await placing.now("c-1", () => true);
    expect(await startedOf("m1")).toBe(Date.parse(day(20)));
  });

  it("leaves alone what newer code wrote, and puts the rest", async () => {
    const { placing, sealedIn, write, placed } = await opened(MOVED, { guarded: true });
    await write(day(1), await sealedIn("orders"));
    await write(day(2), await sealedIn("orders"), ["customer", "Ordered"], 2);
    await write(day(3), await sealedIn("orders"));
    await placing.now("c-1", () => true);
    expect(await placed()).toEqual(["audits", "orders", "audits"]);
  });

  it("drops the snapshot of what it seals anew", async () => {
    const { placing, sealedIn, write, storage } = await opened();
    await write(day(1), await sealedIn("orders"));
    const stream = { aggregateType: "customer", aggregateId: "c-1" };
    await storage.snapshotStore.put({
      ...stream,
      version: 1,
      state: "{}",
      fingerprint: "f",
      persons: [],
    });
    expect(await storage.snapshotStore.get(stream)).not.toBeNull();
    await placing.now("c-1", () => true);
    expect(await storage.snapshotStore.get(stream)).toBeNull();
  });

  it("seals for good what its new category was forgotten of since the move, and tells it", async () => {
    const { placing, sealedIn, write, placed, told } = await opened({
      ...MOVED,
      acceptedAt: day(2),
    });
    await write(day(1), await sealedIn("orders"));
    await write(
      day(3),
      {
        personId: "c-1",
        reason: "requested",
        whole: false,
        categories: ["audits"],
        retained: [],
        expired: [],
        fingerprints: [],
      },
      [BOUNDA_AGGREGATE, PERSONAL_DATA_FORGOTTEN_EVENT],
    );
    await placing.now("c-1", () => true);
    expect(await placed()).toEqual(["gone"]);
    expect(told).toEqual(["sealed"]);
  });
});

// One of the day, which covers everything and names the keys given, any when left out.
const again = (asked: number, fingerprints?: readonly string[]) => ({
  personId: "c-1",
  asked: day(asked),
  fingerprints,
  requested: true,
  covers: () => true,
  reached: () => true,
  kept: () => false,
});

describe("a forgetting applied again", () => {
  it("finds what was written by then where its field was, names its keys, and has the walk come back to it", async () => {
    const { placing, sealedIn, write, placed, storage, orders } = await opened();
    const audits = await newStoredKey();
    await storage.personalKeys.add("c-1", "audits", audits);
    for (const at of [day(1), day(2), day(11)]) await write(at, await sealedIn("audits", audits));
    await walked(storage, 3);
    const { keys } = await storage.transact((transaction) => placing.asOf(transaction, again(5)));
    expect(await placed()).toEqual(["orders", "orders", "audits"]);
    expect([...new Set(keys)]).toEqual([orders.fingerprint]);
    expect(await storage.checkpointStore.get(`${BACKFILL_PREFIX}m1:position`)).toBe(0);
    expect(await storage.checkpointStore.get(`${BACKFILL_PREFIX}m1:stores`)).toBe(0);
  });

  it("names the keys of what is there already, as another applied before left it, and of nothing written since", async () => {
    const { placing, sealedIn, write, storage } = await opened();
    const audits = await newStoredKey();
    await storage.personalKeys.add("c-1", "audits", audits);
    await write(day(1), await sealedIn("audits", audits));
    await write(day(13), await sealedIn("audits", await newStoredKey()));
    await walked(storage, 2);
    const { keys } = await storage.transact((transaction) => placing.asOf(transaction, again(12)));
    expect(keys).toEqual([audits.fingerprint]);
    expect(await storage.checkpointStore.get(`${BACKFILL_PREFIX}m1:position`)).toBe(2);
  });

  it("puts under a key of its own what would go with one given to the person since", async () => {
    const { placing, sealedIn, write, events, storage, orders, told } = await opened({
      ...MOVED,
      acceptedAt: day(2),
    });
    const audits = await newStoredKey();
    await storage.personalKeys.add("c-1", "audits", audits);
    await write(day(1), await sealedIn("orders"));
    await write(day(3), await sealedIn("audits", audits));
    await write(day(13), await sealedIn("audits", audits));
    const { keys, own, committed } = await storage.transact((transaction) =>
      placing.asOf(transaction, again(12, [orders.fingerprint])),
    );
    const under = (await events()).map(
      ({ payload }) => (payload as { readonly address: Enveloped }).address.$personal.key,
    );
    const [made] = own;
    expect(own).toHaveLength(1);
    expect(new Set(keys)).toEqual(new Set(own));
    expect(under).toEqual([made, made, audits.fingerprint]);
    const held = await storage.personalKeys.find("c-1", made as string);
    // Where it came from is noted on that one, and not on the one given since.
    const origins = [{ category: "audits", field: EVENT, from: [orders.fingerprint] }];
    expect(held).toMatchObject({ category: "audits", retainedSince: day(20), origins });
    const since = await storage.personalKeys.find("c-1", audits.fingerprint);
    expect(since?.origins ?? null).toBeNull();
    expect(told).toEqual([]);
    committed();
    expect(told).toEqual(["sealed"]);
  });

  it("names the key one applied before it made, which holds nothing written since", async () => {
    const { placing, sealedIn, write, storage, orders } = await opened();
    const audits = await newStoredKey();
    await storage.personalKeys.add("c-1", "audits", audits);
    await write(day(1), await sealedIn("audits", audits));
    await write(day(2), await sealedIn("orders"));
    const { keys, own } = await storage.transact((transaction) =>
      placing.asOf(transaction, again(12, [orders.fingerprint])),
    );
    expect([...new Set(keys)]).toEqual([audits.fingerprint]);
    expect(own).toEqual([]);
  });

  it("takes a value whose field was in a category the code no longer declares to where it is now", async () => {
    const { placing, sealedIn, write, placed, storage } = await opened({
      ...MOVED,
      before: [{ categories: ["removed"], acceptedAt: day(0) }],
    });
    await write(day(1), await sealedIn("orders"));
    await storage.transact((transaction) => placing.asOf(transaction, again(5)));
    expect(await placed()).toEqual(["audits"]);
  });

  it.each([
    [undefined, ["audits"]],
    [{ orders: ["orders"] }, ["orders", "audits"]],
  ])(
    "tells where the walk of a move since took what it puts back, beside what is told: %j",
    async (brought, told) => {
      const { placing, sealedIn, write, placed, storage } = await opened({
        categories: ["audits", "orders"],
        acceptedAt: day(12),
        before: [
          { categories: ["orders"], acceptedAt: day(0) },
          { categories: ["audits"], acceptedAt: day(10), walked: 9 },
        ],
        ...(brought === undefined ? {} : { brought }),
      });
      const audits = await newStoredKey();
      await storage.personalKeys.add("c-1", "audits", audits);
      await write(day(1), await sealedIn("audits", audits));
      await storage.transact((transaction) => placing.asOf(transaction, again(5)));
      expect(await placed()).toEqual(["orders"]);
      const declaration = await storage.acceptedDeclaration.get();
      expect(declaration?.fields?.[EVENT]?.brought).toEqual({ orders: told });
    },
  );

  it("takes what was written since where the walk of a move had brought it, though its field is asked back", async () => {
    const { placing, sealedIn, write, placed, storage } = await opened({
      categories: ["audits", "orders"],
      acceptedAt: day(12),
      before: [
        { categories: ["orders"], acceptedAt: day(0) },
        { categories: ["audits"], acceptedAt: day(10), walked: 9 },
      ],
      brought: { orders: ["audits"] },
    });
    await write(day(6), await sealedIn("orders"));
    await storage.transact((transaction) => placing.asOf(transaction, again(5)));
    expect(await placed()).toEqual(["audits"]);
  });

  it("tells nothing brought of what no walk took on since, its field back where it was then", async () => {
    const { placing, sealedIn, write, placed, storage } = await opened({
      categories: ["orders", "warranties", "audits"],
      acceptedAt: day(12),
      before: [
        { categories: ["orders"], acceptedAt: day(0) },
        { categories: ["warranties"], acceptedAt: day(2), walked: 9 },
        { categories: ["orders"], acceptedAt: day(4) },
      ],
    });
    const warranties = await newStoredKey();
    await storage.personalKeys.add("c-1", "warranties", warranties);
    await write(day(1), await sealedIn("warranties", warranties));
    await storage.transact((transaction) => placing.asOf(transaction, again(5)));
    expect(await placed()).toEqual(["orders"]);
    const declaration = await storage.acceptedDeclaration.get();
    expect(declaration?.fields?.[EVENT]?.brought).toBeUndefined();
  });

  it("reached what was written by then in a category it covers, under a key still held", async () => {
    const { placing, sealedIn, write, storage } = await opened();
    const reaches = (asked: string, category: string): Promise<boolean> =>
      placing.reaches(storage, "c-1", asked, (key) => key.category === category);
    await write(day(1), { address: "in the clear" });
    await write(day(2), await sealedIn("orders", await newStoredKey()));
    await write(day(3), null);
    await write(day(4), await sealedIn("orders"));
    expect(await reaches(day(5), "orders")).toBe(true);
    expect(await reaches(day(5), "audits")).toBe(false);
    expect(await reaches(day(12), "audits")).toBe(true);
    expect(await reaches(day(3), "orders")).toBe(false);
    await write(day(13), await sealedIn("orders"));
    expect(await reaches(day(3), "orders")).toBe(false);
  });

  describe("to what waits in the stores of commands", () => {
    const stores = async () => {
      const { storage, placing, sealer, sealedIn } = await opened();
      const reaches = (asked: string): Promise<boolean> =>
        placing.reaches(storage, "c-1", asked, ({ category }) => category === "orders");
      const declare = (field: AcceptedField): Promise<void> =>
        storage.transact((transaction) =>
          transaction.acceptedDeclaration.put({
            categories: {},
            fields: { [EVENT]: MOVED, [REMIND]: field },
          }),
        );
      await declare(MOVED);
      const persons = async (payload: unknown) => {
        const { $personal } = (payload as { readonly address: Enveloped }).address;
        return [{ person: "c-1", fingerprint: $personal.key }];
      };
      const schedule = async (type: string, payload: object, schemaVersion = 2): Promise<void> => {
        const dedupeKey = `${type}:${schemaVersion}`;
        const places = commandPlaces({ dedupeKey, type, aggregateId: "c-1" });
        await storage.scheduler.schedule({
          dedupeKey,
          command: { type, aggregateId: "c-1", payload: await sealer.keptIn(payload, places) },
          executeAt: new Date(day(90)),
          scheduledAt: new Date(day(1)),
          schemaVersion,
          persons: await persons(payload),
          context: { correlationId: "c", causationId: "c", depth: 0 },
        });
      };
      const file = async (kind: "policy" | "scheduled", payload: object): Promise<void> => {
        const letter = testDeadLetter(kind);
        const places = commandPlaces({
          dedupeKey: letter.eventId,
          type: "Remind",
          aggregateId: "c-1",
        });
        await storage.deadLetterStore.add({
          ...letter,
          kind,
          eventType: "Remind",
          aggregateType: "customer",
          aggregateId: "c-1",
          person: "c-1",
          schemaVersion: 2,
          firstFailedAt: day(1),
          payload: await sealer.keptIn(payload, places),
          persons: await persons(payload),
        });
      };
      const categoryOf = (payload: unknown): string =>
        (payload as { readonly address: Enveloped }).address.$personal.category;
      const placed = async () => ({
        scheduled: Object.fromEntries(
          (await storage.scheduler.list()).map(({ dedupeKey, command }) => [
            dedupeKey,
            categoryOf(command.payload),
          ]),
        ),
        letters: Object.fromEntries(
          (await storage.deadLetterStore.list()).map(({ id, payload }) => [
            id,
            categoryOf(payload),
          ]),
        ),
      });
      return { placing, sealedIn, reaches, declare, schedule, file, placed };
    };

    it("reached a command scheduled by then, and the dead letter of one", async () => {
      const scheduled = await stores();
      expect(await scheduled.reaches(day(5))).toBe(false);
      await scheduled.schedule("Remind", await scheduled.sealedIn("orders"));
      expect(await scheduled.reaches(day(5))).toBe(true);
      expect(await scheduled.reaches(day(0))).toBe(false);

      const filed = await stores();
      await filed.file("scheduled", await filed.sealedIn("orders"));
      expect(await filed.reaches(day(5))).toBe(true);
      const { before: _, ...still } = MOVED;
      await filed.declare(still);
      expect(await filed.reaches(day(5))).toBe(false);
    });

    it("takes no account of one that marks nothing, that the code removed or that newer code stored, nor of a policy's letter", async () => {
      const { placing, sealedIn, reaches, schedule, file, placed } = await stores();
      await schedule("Ping", await sealedIn("orders"));
      await schedule("Removed", await sealedIn("orders"));
      await schedule("Remind", await sealedIn("orders"), 3);
      await file("policy", await sealedIn("orders"));
      expect(await reaches(day(5))).toBe(false);
      await schedule("Remind", await sealedIn("orders"));
      await file("scheduled", await sealedIn("orders"));
      await placing.now("c-1", () => true);
      expect(await placed()).toEqual({
        scheduled: {
          "Ping:2": "orders",
          "Removed:2": "orders",
          "Remind:3": "orders",
          "Remind:2": "audits",
        },
        letters: { policy: "orders", scheduled: "audits" },
      });
    });
  });

  it("reached nothing of a person who holds no key", async () => {
    const { placing, sealedIn, write, storage, orders } = await opened();
    await write(day(1), await sealedIn("orders"));
    await storage.personalKeys.remove("c-1", orders.fingerprint);
    expect(await placing.reaches(storage, "c-1", day(12), () => true)).toBe(false);
  });

  it("reached nothing of a field that never moved", async () => {
    const { before: _, ...still } = MOVED;
    const { placing, sealedIn, write, storage } = await opened(still);
    await write(day(1), await sealedIn("orders"));
    expect(await placing.reaches(storage, "c-1", day(12), () => true)).toBe(false);
  });
});
