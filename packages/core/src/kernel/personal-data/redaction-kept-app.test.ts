import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import type { ForgetLedgerEntry } from "../../adapter/storage/forget-ledger.ts";
import type { Config, RuntimeConfig } from "../../config/types.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import type { StoredDispatch } from "../../contracts/command.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { type Logger, silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import { BOUNDA_AGGREGATE, type PersonalDataRedactedPayload } from "../../modules/bounda-events.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import { createTestKeys } from "../../testing/index.ts";
import { stamped } from "../../testing/stamped.ts";
import { type BoundaApp, createApp } from "../app.ts";
import { checkedString, createRecordingLogger } from "../test-support.ts";
import { BACKFILL_PREFIX } from "./backfill.ts";
import { isSealed } from "./crypto.ts";
import { pruneTenantForgetLedger } from "./ledger-prune.ts";
import { waitsRowOf } from "./redaction-waits.ts";
import { refusalRowOf, withdrawalOf } from "./redaction-withdrawal.ts";
import { DEFAULT_TENANT } from "./tenant-keys.ts";

const START = new Date("2026-06-01T00:00:00.000Z");
// A day past `keepFor`, as the ledger the prune runs on keeps it.
const KEEP_FOR = "30d";
const PAST_KEEP_FOR_MS = 31 * 24 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const KEEP_FOR_MS = 30 * DAY_MS;
const HALF_KEEP_FOR_MS = KEEP_FOR_MS / 2;

interface HandlerArgs {
  readonly state: object;
  readonly command: { readonly payload: Record<string, string> };
  readonly events: Record<string, (payload?: unknown) => unknown>;
}

const same = ({ state }: HandlerArgs) => state;

const command = (
  event: string,
  fields: readonly string[],
  payload: (p: Record<string, string>) => object,
) => ({
  module: {
    payload: ({ z, notPersonal }: CommandPayloadArgs) =>
      z.object(Object.fromEntries(fields.map((field) => [field, notPersonal(z.string())]))),
    handler: ({ command: { payload: given }, events }: HandlerArgs) => [
      events[event]?.(payload(given)),
    ],
  },
});

const valued = {
  payload: ({ z, personal }: EventPayloadArgs) => z.object({ value: personal(z.string()) }),
  evolve: same,
};

const registryOf = (customer: object, account?: object) =>
  stamped({
    aggregates: { customer, ...(account === undefined ? {} : { account }) },
    readModels: {},
  } as unknown as Registry);

// An address and a phone, each its own event.
const contactBefore = registryOf({
  state: { initialState: {} },
  events: { addressSet: valued, phoneSet: valued },
  commands: {
    setAddress: command("addressSet", ["customerId", "value"], ({ value }) => ({ value })),
    setPhone: command("phoneSet", ["customerId", "value"], ({ value }) => ({ value })),
  },
  policies: {},
  processes: {},
});

// An email too, of a type code before has no module for.
const emailedSince = registryOf({
  state: { initialState: {} },
  events: { addressSet: valued, phoneSet: valued, emailSet: valued },
  commands: {
    setAddress: command("addressSet", ["customerId", "value"], ({ value }) => ({ value })),
    setPhone: command("phoneSet", ["customerId", "value"], ({ value }) => ({ value })),
    setEmail: command("emailSet", ["customerId", "value"], ({ value }) => ({ value })),
  },
  policies: {},
  processes: {},
});

// The address renamed and upcast since; the phone as it was.
const contactAfter = registryOf({
  state: { initialState: {} },
  events: {
    contactSet: {
      payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
        z.object({
          address: personal(z.string()).optional(),
          floors: notPersonal(z.number()).optional(),
        }),
      evolve: same,
    },
    phoneSet: valued,
  },
  upcasts: {
    contactSet: {
      formerly: ["AddressSet"],
      upcasts: [({ value }: { value: string | null }) => ({ address: value, floors: 2 })],
    },
  },
  commands: {},
  policies: {},
  processes: {},
});

const namedBefore = registryOf({
  state: { initialState: {} },
  events: {
    customerNamed: {
      payload: ({ z, personal }: EventPayloadArgs) =>
        z.object({ firstName: personal(z.string()), lastName: personal(z.string()) }),
      evolve: same,
    },
  },
  commands: {
    nameCustomer: command(
      "customerNamed",
      ["customerId", "firstName", "lastName"],
      ({ firstName, lastName }) => ({ firstName, lastName }),
    ),
  },
  policies: {},
  processes: {},
});

// The name joined since, trimmed by an upcast that cannot read `null`, which checks what it reads.
const joinedAfter = registryOf({
  state: { initialState: {} },
  events: {
    customerNamed: {
      payload: ({ z, personal }: EventPayloadArgs) => z.object({ fullName: personal(z.string()) }),
      evolve: same,
    },
  },
  upcasts: {
    customerNamed: {
      upcasts: [
        ({ firstName, lastName }: { firstName: string; lastName: string }) => ({
          fullName: `${checkedString(firstName).trim()} ${checkedString(lastName).trim()}`,
        }),
      ],
    },
  },
  commands: {},
  policies: {},
  processes: {},
});

const account = {
  state: { initialState: {} },
  events: { emailSet: valued },
  commands: { setEmail: command("emailSet", ["accountId", "value"], ({ value }) => ({ value })) },
  policies: {},
  processes: {},
};

const emailedBefore = registryOf(
  {
    state: { initialState: {} },
    events: {
      emailGiven: {
        payload: ({ z, personal }: EventPayloadArgs) => z.object({ email: personal(z.string()) }),
        evolve: same,
      },
    },
    commands: {
      giveEmail: command("emailGiven", ["customerId", "email"], ({ email }) => ({ email })),
    },
    policies: {},
    processes: {},
  },
  account,
);

// The email normalised since, by an upcast that cannot read `null`, which checks what it reads,
// field for field.
const emailedAfter = registryOf(
  {
    state: { initialState: {} },
    events: {
      emailGiven: {
        payload: ({ z, personal }: EventPayloadArgs) => z.object({ email: personal(z.string()) }),
        evolve: same,
      },
    },
    upcasts: {
      emailGiven: {
        upcasts: [
          ({ email }: { email: string }) => ({ email: checkedString(email).toLowerCase() }),
        ],
      },
    },
    commands: {},
    policies: {},
    processes: {},
  },
  account,
);

interface Store {
  readonly open: () => Adapter;
  readonly ledger: Adapter;
  readonly personalData: NonNullable<RuntimeConfig["personalData"]>;
}

const databases: DatabaseSync[] = [];
const directories: string[] = [];
const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  for (const database of databases.splice(0)) if (database.isOpen) database.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

const kept = (ledger: Adapter): NonNullable<RuntimeConfig["personalData"]> => ({
  ...createTestKeys(),
  forgetLedger: { store: ledger, keepFor: KEEP_FOR },
});

const inMemory = (): Store => {
  const adapter = memory();
  const ledger = memory();
  return { open: () => adapter, ledger, personalData: kept(ledger) };
};

// Every start opens the file anew; keys and the forget ledger outlive them, as a deployment's do.
const onFile = (): Store => {
  const directory = mkdtempSync(join(tmpdir(), "bounda-redaction-kept-"));
  directories.push(directory);
  const ledger = memory();
  return {
    open: () => {
      const sqlite = createNodeSqliteAdapter(join(directory, "store.db"));
      databases.push(sqlite.db);
      return sqlite.adapter;
    },
    ledger,
    personalData: kept(ledger),
  };
};

interface StartOptions {
  // An instance still running, which this one starts at the same time as, as a rolling deploy
  // starts it.
  readonly beside?: { readonly startedAt: Date };
  readonly logger?: Logger;
}

let starts = 0;

// An instance of the app, with ids of its own. Each start later than the one before, past the
// lease of the backfill's walk it left, unless it starts `beside` one.
const start = async (store: Store, registry: Registry, options: StartOptions = {}) => {
  starts += 1;
  const startedAt = options.beside?.startedAt ?? new Date(START.getTime() + starts * 10 * 60_000);
  const adapter = store.open();
  const clock = createFixedClock(startedAt);
  const app = await createApp<Registry>({
    registry,
    config: {
      storage: adapter,
      runtime: {
        policies: { retry: { strategy: "none" } },
        personalData: store.personalData,
      },
    },
    ids: createSequentialIdGenerator({ prefix: `app-${starts}` }),
    clock,
    logger: options.logger ?? silentLogger,
  });
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await app.stop();
  };
  stops.push(stop);
  return { app, adapter, stop, startedAt, clock };
};

const send = (app: BoundaApp<Registry>, type: string, payload: object): Promise<StoredDispatch> =>
  (app.commands as Record<string, (payload: object) => Promise<StoredDispatch>>)[type]?.(
    payload,
  ) as Promise<StoredDispatch>;

const eventsOf = async (adapter: Adapter, aggregateType = "customer") =>
  (
    await (await adapter.createStorage()).eventStore.readAll({ afterPosition: 0, limit: 100 })
  ).filter((event) => event.aggregateType === aggregateType);

const redactedOf = async (adapter: Adapter) =>
  (await eventsOf(adapter, BOUNDA_AGGREGATE))
    .filter(({ type }) => type === "PersonalDataRedacted")
    .map(({ payload }) =>
      (payload as PersonalDataRedactedPayload).events.map(({ type, fields }) => ({ type, fields })),
    );

const dataOf = async (app: BoundaApp<Registry>) =>
  (await app.exportPersonalData("c-1")).events
    .filter(({ type }) => type !== "PersonalDataRedacted")
    .map(({ type, data }) => ({ type, data }));

const ledgerOf = async (store: Store): Promise<readonly ForgetLedgerEntry[]> =>
  (await store.ledger.createForgetLedger({ tenant: DEFAULT_TENANT })).read({ limit: 100 });

const redactedIn = (event: StoredEvent | undefined, field: string): boolean => {
  const value = (event?.payload as Record<string, unknown> | undefined)?.[field];
  return isSealed(value) && value.$personal.redacted === true;
};

// A redaction as a ledger keeps one code recorded, lost to a copy restored or to an instance
// stopped mid-request, so its own transaction never applied it.
const intended = (events: readonly object[]): ForgetLedgerEntry =>
  ({
    personId: "c-1",
    categories: null,
    eventId: "by-hand",
    forgottenAt: START.toISOString(),
    reason: "requested",
    committed: false,
    redaction: { events },
  }) as ForgetLedgerEntry;

const targetOf = (
  event: StoredEvent | undefined,
  type: string,
  fields: readonly string[],
  schemaVersion?: number,
  aggregateType = "customer",
) => ({
  aggregateType,
  aggregateId: "c-1",
  type,
  id: event?.id,
  fields,
  ...(schemaVersion === undefined ? {} : { schemaVersion }),
});

// A forgetting of nobody, which lands after the redaction.
const later: ForgetLedgerEntry = {
  personId: "c-2",
  categories: null,
  eventId: "later",
  forgottenAt: START.toISOString(),
  reason: "requested",
};

const BLOCKED =
  "a redaction the forget ledger holds names a target this code can never apply, as the error says, and applies every other one; it is read again on every reconciliation, and the prune keeps it while that target's event holds the person's data";

const appendToLedger = async (store: Store, entries: readonly ForgetLedgerEntry[]) => {
  const ledger = await store.ledger.createForgetLedger({ tenant: DEFAULT_TENANT });
  for (const entry of entries) await ledger.append([entry]);
};

describe.each([
  ["memory", inMemory],
  ["SQLite file", onFile],
])("a redaction the forget ledger holds, on %s", (_name, storeOf) => {
  describe("one of whose targets this code can never apply", () => {
    // The address and the phone, redacted as code before named them, read once the walk wrote the
    // address in its current shape: the phone's type did not change.
    const recorded = async (store: Store) => {
      const first = await start(store, contactBefore);
      await send(first.app, "setAddress", { customerId: "c-1", value: "Bilbao" });
      await send(first.app, "setPhone", { customerId: "c-1", value: "600" });
      await first.app.runUntilIdle();
      await first.stop();
      const [addressSet, phoneSet] = await eventsOf(first.adapter);
      const walking = await start(store, contactAfter);
      await walking.app.runUntilIdle();
      expect(
        (await eventsOf(walking.adapter)).map(({ metadata }) => metadata.schemaVersion),
      ).toEqual([2, 1]);
      await walking.stop();
      await appendToLedger(store, [
        intended([
          targetOf(addressSet, "AddressSet", ["value"], 1),
          targetOf(phoneSet, "PhoneSet", ["value"], 1),
        ]),
        later,
      ]);
      return { addressSet };
    };

    it("applies the others, keeps it for that one through every round and prune, and applies nothing of it twice", async () => {
      const store = storeOf();
      const { addressSet } = await recorded(store);
      const recording = createRecordingLogger();
      const { app, adapter, clock } = await start(store, contactAfter, {
        logger: recording.logger,
      });

      expect(await dataOf(app)).toEqual([
        { type: "ContactSet", data: { address: "Bilbao" } },
        { type: "PhoneSet", data: { value: null } },
      ]);
      expect(await redactedOf(adapter)).toEqual([[{ type: "PhoneSet", fields: ["value"] }]]);
      expect((await app.status()).forgetLedger).toMatchObject({ waiting: 0, blocked: 1 });
      expect(
        recording.entries.find(({ level, message }) => level === "warn" && message === BLOCKED)
          ?.fields,
      ).toMatchObject({
        eventId: "by-hand",
        errorMessage: `redact cannot reach the event ${addressSet?.id}: it names its fields as schema version 1 held them, and is stored in version 2 since, which no upcaster reads back`,
      });
      clock.advance(PAST_KEEP_FOR_MS);
      await app.runUntilIdle();
      // Carried under a later time too, which names it.
      expect(
        (await ledgerOf(store)).map(
          ({ eventId, appliedAgain }) => appliedAgain?.eventId ?? eventId,
        ),
      ).toEqual(["by-hand", "later", "by-hand"]);
      expect(await redactedOf(adapter)).toEqual([[{ type: "PhoneSet", fields: ["value"] }]]);
      await app.stop();
      const config: Config = {
        storage: store.open(),
        runtime: { personalData: store.personalData },
      };
      const at = new Date(clock.now().getTime() + PAST_KEEP_FOR_MS);
      expect(
        await pruneTenantForgetLedger({
          logger: silentLogger,
          registry: contactAfter,
          config,
          now: at,
        }),
      ).toMatchObject({ unapplied: true });
      expect((await ledgerOf(store)).map(({ eventId }) => eventId)).toContain("by-hand");
    });

    it("keeps it, carried under a later time, past keepFor of a store that erases entries on its own", async () => {
      const store = storeOf();
      await recorded(store);
      const { app, adapter, clock } = await start(store, contactAfter);
      clock.advance(HALF_KEEP_FOR_MS);
      await app.runUntilIdle();
      clock.advance(HALF_KEEP_FOR_MS);
      await app.runUntilIdle();
      // As a keeper's alarm erases them, whatever the app's prune keeps.
      const ledger = await store.ledger.createForgetLedger({ tenant: DEFAULT_TENANT });
      await ledger.prune?.({ before: new Date(clock.now().getTime() - KEEP_FOR_MS).toISOString() });
      clock.advance(DAY_MS);
      await app.runUntilIdle();

      expect(
        (await ledgerOf(store)).map(({ appliedAgain, committed }) => [
          appliedAgain?.eventId,
          committed,
        ]),
      ).toEqual([
        ["by-hand", false],
        ["by-hand", false],
      ]);
      expect((await app.status()).forgetLedger).toMatchObject({ waiting: 0, blocked: 1 });
      expect(await redactedOf(adapter)).toEqual([[{ type: "PhoneSet", fields: ["value"] }]]);
    });

    it("lets it go once that target's event holds nothing of the person's", async () => {
      const store = storeOf();
      const { addressSet } = await recorded(store);
      const { app, clock } = await start(store, contactAfter);

      await app.redact("c-1", {
        events: [targetOf(addressSet, "ContactSet", ["address"])],
      } as never);
      clock.advance(PAST_KEEP_FOR_MS);
      await app.runUntilIdle();

      expect((await app.status()).forgetLedger).toMatchObject({ waiting: 0, blocked: 0 });
      expect((await ledgerOf(store)).map(({ eventId }) => eventId)).not.toContain("by-hand");
    });
  });

  describe("that code before recorded in its shape, which code of now cannot map onto the current one", () => {
    const recorded = async (store: Store) => {
      const first = await start(store, namedBefore);
      await send(first.app, "nameCustomer", {
        customerId: "c-1",
        firstName: "Ann",
        lastName: "Lee",
      });
      await first.app.runUntilIdle();
      await first.stop();
      const [stored] = await eventsOf(first.adapter);
      const older = await start(store, namedBefore);
      await appendToLedger(store, [
        intended([targetOf(stored, "CustomerNamed", ["firstName"], 1)]),
        later,
      ]);
      return { older };
    };

    it("is applied by code before alone", async () => {
      const store = storeOf();
      const { older } = await recorded(store);
      const olderAgain = await start(store, namedBefore, { beside: older });

      expect(await redactedOf(olderAgain.adapter)).toEqual([
        [{ type: "CustomerNamed", fields: ["firstName"] }],
      ]);
    });

    it("waits beside code before, rather than reading past it, so code before applies it", async () => {
      const store = storeOf();
      const { older } = await recorded(store);
      const beside = await start(store, joinedAfter, { beside: older });
      expect((await beside.app.status()).forgetLedger).toMatchObject({ waiting: 1, blocked: 0 });

      // Code before's periodic round, or a start of it beside.
      const olderAgain = await start(store, namedBefore, { beside: older });

      expect(await redactedOf(olderAgain.adapter)).toEqual([
        [{ type: "CustomerNamed", fields: ["firstName"] }],
      ]);
      expect(await dataOf(olderAgain.app)).toEqual([
        { type: "CustomerNamed", data: { firstName: null, lastName: "Lee" } },
      ]);
    });
  });

  describe("that waits beside code before for longer than half of keepFor", () => {
    it("is carried under a later time, so code before applies it once a store that erases entries on its own erased it", async () => {
      const store = storeOf();
      const first = await start(store, namedBefore);
      await send(first.app, "nameCustomer", {
        customerId: "c-1",
        firstName: "Ann",
        lastName: "Lee",
      });
      await first.app.runUntilIdle();
      await first.stop();
      const [stored] = await eventsOf(first.adapter);
      const older = await start(store, namedBefore);
      const { checkpointStore } = await older.adapter.createStorage();
      const leases = (await checkpointStore.list()).filter(
        ({ subscriber }) => subscriber.startsWith(BACKFILL_PREFIX) && subscriber.endsWith(":lease"),
      );
      await appendToLedger(store, [
        intended([targetOf(stored, "CustomerNamed", ["firstName"], 1)]),
      ]);
      const beside = await start(store, joinedAfter, { beside: older });
      // Code before runs on all the while, as a deploy that rolls out over weeks keeps it.
      for (const { subscriber } of leases) {
        await checkpointStore.set(subscriber, older.startedAt.getTime() + KEEP_FOR_MS);
      }
      beside.clock.advance(HALF_KEEP_FOR_MS + DAY_MS);
      await beside.app.runUntilIdle();
      expect((await beside.app.status()).forgetLedger).toMatchObject({ waiting: 1 });
      // As a keeper's alarm erases it, whatever the app's prune keeps.
      const ledger = await store.ledger.createForgetLedger({ tenant: DEFAULT_TENANT });
      await ledger.prune?.({ before: new Date(START.getTime() + 1).toISOString() });
      await beside.stop();

      older.clock.advance(HALF_KEEP_FOR_MS + 2 * DAY_MS);
      await older.app.runUntilIdle();
      expect(await redactedOf(older.adapter)).toEqual([
        [{ type: "CustomerNamed", fields: ["firstName"] }],
      ]);
    });
  });

  describe("that names an event of a type only newer code has, while code before runs on", () => {
    it("is carried by the rounds that fail on it, so newer code applies it once a store that erases entries on its own erased it", async () => {
      const store = storeOf();
      const older = await start(store, contactBefore);
      const newer = await start(store, emailedSince, { beside: older });
      await send(newer.app, "setEmail", { customerId: "c-1", value: "ann@example.com" });
      await newer.app.runUntilIdle();
      await newer.stop();
      const [emailSet] = await eventsOf(newer.adapter);
      await appendToLedger(store, [intended([targetOf(emailSet, "EmailSet", ["value"], 1)])]);

      older.clock.advance(HALF_KEEP_FOR_MS);
      await older.app.runUntilIdle();
      expect((await older.app.status()).forgetLedger).toMatchObject({ reconciled: false });
      // As a keeper's alarm erases it, whatever the app's prune keeps.
      const ledger = await store.ledger.createForgetLedger({ tenant: DEFAULT_TENANT });
      await ledger.prune?.({ before: new Date(START.getTime() + 1).toISOString() });
      await older.stop();

      const again = await start(store, emailedSince);
      again.clock.advance(HALF_KEEP_FOR_MS + DAY_MS);
      await again.app.runUntilIdle();
      expect(await redactedOf(again.adapter)).toEqual([[{ type: "EmailSet", fields: ["value"] }]]);
    });
  });

  describe("that an application which waited left holding the walk off its event", () => {
    // What code before wrote, and the redaction of it as code before named it, with the row by
    // which an application of it that waited held the walk off the event.
    const leftWaiting = async (store: Store, ledgered: boolean) => {
      const first = await start(store, contactBefore);
      await send(first.app, "setAddress", { customerId: "c-1", value: "Bilbao" });
      await first.app.runUntilIdle();
      await first.stop();
      const [stored] = await eventsOf(first.adapter);
      const entry = intended([targetOf(stored, "AddressSet", ["value"], 1)]);
      if (ledgered) await appendToLedger(store, [entry]);
      const storage = await store.open().createStorage();
      await storage.checkpointStore.set(
        waitsRowOf({ eventId: entry.eventId, forgottenAt: entry.forgottenAt }, stored?.id ?? ""),
        stored?.position ?? 0,
      );
      return { entry, storage };
    };
    const caughtUp = async (app: BoundaApp<Registry>) => (await app.getLag()).personalDataBackfill;

    it("holds it no more once the reconciliation finds it refused when it was asked, its withdrawal in the ledger or not", async () => {
      for (const withdrawal of [true, false]) {
        const store = storeOf();
        const { entry, storage } = await leftWaiting(store, true);
        if (withdrawal) await appendToLedger(store, [withdrawalOf(entry)]);
        else await storage.checkpointStore.set(refusalRowOf(entry.eventId), START.getTime());
        const { app, adapter } = await start(store, contactAfter);

        await app.runUntilIdle();

        expect(await caughtUp(app)).toMatchObject({ caughtUp: true });
        expect((await eventsOf(adapter)).map(({ metadata }) => metadata.schemaVersion)).toEqual([
          2,
        ]);
      }
    });

    it("holds it no more once applied again by hand when nothing of it applies any more", async () => {
      const store = storeOf();
      const { entry } = await leftWaiting(store, false);
      const { app } = await start(store, contactAfter);
      await app.forget("c-1");

      expect(await app.applyAgain([entry])).toEqual([
        expect.objectContaining({ kind: "redaction", outcome: "inapplicable" }),
      ]);
      await app.runUntilIdle();

      expect(await caughtUp(app)).toMatchObject({ caughtUp: true });
    });
  });

  describe("that waits, named in the stored shape, once code before stops", () => {
    it("never lets the walk write its event past the shape it names, and seals the field once that code stops", async () => {
      const store = storeOf();
      const first = await start(store, emailedBefore);
      await send(first.app, "giveEmail", { customerId: "c-1", email: "Ann@Example.com" });
      await first.app.runUntilIdle();
      await first.stop();
      const [stored] = await eventsOf(first.adapter);
      const older = await start(store, emailedBefore);
      await appendToLedger(store, [intended([targetOf(stored, "EmailGiven", ["email"], 1)])]);
      const recording = createRecordingLogger();
      const now = await start(store, emailedAfter, { beside: older, logger: recording.logger });
      expect((await now.app.status()).forgetLedger).toMatchObject({ waiting: 1, blocked: 0 });

      // Code before stops, as a rolling deploy ends; code of now runs on, its walk first.
      await older.stop();
      now.clock.advance(2 * 60_000);
      await now.app.runUntilIdle();
      const [walked] = await eventsOf(now.adapter);
      expect(walked?.metadata.schemaVersion === 1 || redactedIn(walked, "email")).toBe(true);
      now.clock.advance(4 * 60_000);
      await now.app.runUntilIdle();

      const [sealed] = await eventsOf(now.adapter);
      expect(sealed?.metadata.schemaVersion).toBe(2);
      expect(redactedIn(sealed, "email")).toBe(true);
      expect(await dataOf(now.app)).toEqual([{ type: "EmailGiven", data: { email: null } }]);
      expect((await now.app.status()).forgetLedger).toMatchObject({ waiting: 0, blocked: 0 });
      expect(recording.entries.some(({ message }) => message === BLOCKED)).toBe(false);
    });
  });

  describe("that waits for code before to stop, once it has", () => {
    it("is applied by a reconciliation the walk runs first, before it rewrites anything, at the pass that may rewrite", async () => {
      const store = storeOf();
      const first = await start(store, emailedBefore);
      await send(first.app, "giveEmail", { customerId: "c-1", email: "Ann@Example.com" });
      await first.app.runUntilIdle();
      await first.stop();
      const [stored] = await eventsOf(first.adapter);
      const older = await start(store, emailedBefore);
      await appendToLedger(store, [intended([targetOf(stored, "EmailGiven", ["email"], 1)])]);
      const now = await start(store, emailedAfter, { beside: older });
      expect((await now.app.status()).forgetLedger).toMatchObject({ waiting: 1 });

      await older.stop();
      // Past the walk's wait for code before, short of the periodic reconciliation.
      now.clock.advance(2 * 60_000);
      await now.app.runUntilIdle();

      const [sealed] = await eventsOf(now.adapter);
      expect(sealed?.metadata.schemaVersion).toBe(2);
      expect(redactedIn(sealed, "email")).toBe(true);
      expect((await now.app.status()).forgetLedger).toMatchObject({ waiting: 0, blocked: 0 });
    });

    it("is read before the walk writes its event, though code before recorded it too late for the reconciliation the walk runs to take it", async () => {
      const store = storeOf();
      const first = await start(store, emailedBefore);
      await send(first.app, "giveEmail", { customerId: "c-1", email: "Ann@Example.com" });
      await first.app.runUntilIdle();
      await first.stop();
      const [stored] = await eventsOf(first.adapter);
      const older = await start(store, emailedBefore);
      const now = await start(store, emailedAfter, { beside: older });
      await now.app.runUntilIdle();
      await older.stop();
      now.clock.advance(2 * 60_000);
      // Code before recorded it moments before it stopped, and its transaction never ran.
      const recordedAt = new Date(now.clock.now().getTime() - 10_000).toISOString();
      await appendToLedger(store, [
        { ...intended([targetOf(stored, "EmailGiven", ["email"], 1)]), forgottenAt: recordedAt },
      ]);

      await now.app.runUntilIdle();

      const [left] = await eventsOf(now.adapter);
      expect(left?.metadata.schemaVersion).toBe(1);
      now.clock.advance(2 * 60_000);
      await now.app.runUntilIdle();
      const [sealed] = await eventsOf(now.adapter);
      expect(sealed?.metadata.schemaVersion).toBe(2);
      expect(redactedIn(sealed, "email")).toBe(true);
      expect((await now.app.status()).forgetLedger).toMatchObject({ waiting: 0, blocked: 0 });
    });
  });

  describe("that the settling of a redaction records, of what code before wrote after it", () => {
    const settled = async (store: Store, writes: readonly [string, object][]) => {
      const older = await start(store, emailedBefore);
      const now = await start(store, emailedAfter, { beside: older });
      await send(now.app, "setEmail", { accountId: "c-1", value: "Ann@Example.com" });
      const [set] = await eventsOf(now.adapter, "account");
      await now.app.redact("c-1", {
        events: [targetOf(set, "EmailSet", ["value"], undefined, "account")],
      } as never);
      // Code before, beside it, writes the same email after the redaction.
      for (const [type, payload] of writes) await send(older.app, type, payload);
      await now.app.runUntilIdle();
      await older.stop();
      now.clock.advance(2 * 60_000);
      await now.app.runUntilIdle();
      now.clock.advance(4 * 60_000);
      await now.app.runUntilIdle();
      return now;
    };

    it("names a field the upcast normalises both as stored and as the current shape names it, which seals it once the walk wrote it so", async () => {
      const store = storeOf();
      const now = await settled(store, [
        ["giveEmail", { customerId: "c-1", email: "Ann@Example.com" }],
      ]);

      expect((await ledgerOf(store)).at(-1)?.redaction?.events).toEqual([
        expect.objectContaining({
          type: "EmailGiven",
          fields: ["email"],
          schemaVersion: 1,
          current: { schemaVersion: 2, fields: ["email"] },
        }),
      ]);
      expect(await dataOf(now.app)).toEqual([
        { type: "EmailSet", data: { value: null } },
        { type: "EmailGiven", data: { email: null } },
      ]);
    });

    it("seals the other target too, whose type no release changed", async () => {
      const store = storeOf();
      const now = await settled(store, [
        ["giveEmail", { customerId: "c-1", email: "Ann@Example.com" }],
        ["setEmail", { accountId: "c-1", value: "Ann@Example.com" }],
      ]);

      expect(await dataOf(now.app)).toEqual([
        { type: "EmailSet", data: { value: null } },
        { type: "EmailGiven", data: { email: null } },
        { type: "EmailSet", data: { value: null } },
      ]);
    });
  });
});
