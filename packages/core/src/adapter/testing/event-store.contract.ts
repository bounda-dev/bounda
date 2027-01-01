import { beforeEach, describe, expect, it } from "vitest";
import { ConcurrencyError, ProcessingRestrictedError } from "../../contracts/errors.ts";
import type { Storage } from "../adapter.ts";
import { ForgottenSinceLoadError } from "../storage/append-checks.ts";
import type {
  AppendArgs,
  EventStore,
  EventTypeMarks,
  LineageName,
  LineageRole,
  PendingEvent,
  StoredEventType,
} from "../storage/event-store.ts";
import { DEFAULT_PERSONAL_CATEGORY as D } from "../storage/personal-key-store.ts";
import { pendingEvent, testMetadata, testPersonalKey } from "./fixtures.ts";

export interface EventStoreContractArgs {
  /**
   * Fresh, empty storage: the contract appends through its event store, and checks what an
   * append names against its keys and persons.
   */
  readonly create: () => Promise<Storage>;
  /**
   * `false` skips the cases where an append waits on a transaction the test holds open, for a
   * storage whose calls cannot wait on one another, as a Durable Object's called from outside.
   */
  readonly concurrent?: boolean;
}

export interface EventStoreContractFunction {
  (args: EventStoreContractArgs): void;
}

const now = new Date("2026-01-01T00:00:00.000Z");

/**
 * The behaviour every event store must exhibit. Call it inside a `describe` of the adapter's
 * test file with a factory that returns fresh, empty storage.
 */
export const eventStoreContract: EventStoreContractFunction = ({ create, concurrent = true }) => {
  describe("event store contract", () => {
    let storage: Storage;
    let store: EventStore;

    beforeEach(async () => {
      storage = await create();
      store = storage.eventStore;
    });

    const naming = (
      version: number,
      names: Pick<AppendArgs, "persons" | "touches" | "seals">,
      target: EventStore = store,
    ) =>
      target.append({
        aggregateType: "order",
        aggregateId: "1",
        expectedVersion: version - 1,
        events: [pendingEvent({ aggregateId: "1", version })],
        ...names,
      });

    const holding = () => {
      let release = (): void => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      return { held, release };
    };

    it("appends only while each person it names with a key still holds that key", async () => {
      await storage.personalKeys.add("c-1", D, testPersonalKey("one"));
      const first = { person: "c-1", fingerprint: testPersonalKey("one").fingerprint };
      await naming(1, { persons: [first, { person: "c-2", fingerprint: null }] });
      await storage.personalKeys.remove("c-1", "f-one");
      const refused = await naming(2, { persons: [first] }).catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(ForgottenSinceLoadError);
      expect(refused).toBeInstanceOf(ConcurrencyError);
      expect(refused).toMatchObject({
        code: "CONCURRENCY_CONFLICT",
        personId: "c-1",
        streamId: "order:1",
        expectedVersion: 1,
        actualVersion: 1,
      });
      await storage.personalKeys.add("c-1", D, testPersonalKey("two"));
      await expect(naming(2, { persons: [first] })).rejects.toBeInstanceOf(ForgottenSinceLoadError);
      await expect(
        storage.transact((tx) => naming(2, { persons: [first] }, tx.eventStore)),
      ).rejects.toBeInstanceOf(ForgottenSinceLoadError);
      expect(await store.lastPosition()).toBe(1);
      await naming(2, {
        persons: [{ person: "c-1", fingerprint: testPersonalKey("two").fingerprint }],
      });
      expect((await store.load({ aggregateType: "order", aggregateId: "1" })).version).toBe(2);
    });

    it("appends on a key kept past a forgetting only for what was read from it once kept", async () => {
      await storage.personalKeys.add("c-1", "invoices", testPersonalKey("one"));
      const read = { person: "c-1", fingerprint: testPersonalKey("one").fingerprint };
      await naming(1, { persons: [read] });
      await storage.personalKeys.retain("c-1", "f-one", {
        since: "2026-02-01T00:00:00.000Z",
        lastActiveAt: "2026-01-01T00:00:00.000Z",
      });
      await expect(naming(2, { persons: [read] })).rejects.toBeInstanceOf(ForgottenSinceLoadError);
      await naming(2, { persons: [{ ...read, retained: true }] });
      await storage.personalKeys.remove("c-1", "f-one");
      await expect(naming(3, { persons: [{ ...read, retained: true }] })).rejects.toBeInstanceOf(
        ForgottenSinceLoadError,
      );
      expect((await store.load({ aggregateType: "order", aggregateId: "1" })).version).toBe(2);
    });

    it("refuses to seal under a key whose category is restricted, or whose person is as a whole, and lets reads of it through", async () => {
      await storage.personalKeys.add("c-1", "marketing", testPersonalKey("one"));
      await storage.personalKeys.add("c-1", "profile", testPersonalKey("two"));
      const marketing = { person: "c-1", fingerprint: testPersonalKey("one").fingerprint };
      const profile = { person: "c-1", fingerprint: testPersonalKey("two").fingerprint };
      await storage.persons.restrict("c-1", {
        ground: "objection-pending",
        categories: ["marketing"],
        since: now,
        by: "r-1",
      });
      await expect(naming(1, { seals: [marketing] })).rejects.toMatchObject({
        code: "PROCESSING_RESTRICTED",
        personId: "c-1",
      });
      await naming(1, { seals: [profile], persons: [marketing], touches: ["c-1"] });
      await storage.persons.restrict("c-1", {
        ground: "legal-claims",
        categories: null,
        since: now,
        by: "r-2",
      });
      await expect(naming(2, { seals: [profile] })).rejects.toBeInstanceOf(
        ProcessingRestrictedError,
      );
      await storage.persons.unrestrict("c-1", await storage.persons.restrictions("c-1"));
      await naming(2, { seals: [marketing, profile], touches: ["c-1"] });
      await storage.personalKeys.remove("c-1", marketing.fingerprint);
      await expect(naming(3, { seals: [marketing] })).rejects.toBeInstanceOf(
        ForgottenSinceLoadError,
      );
      expect(await store.lastPosition()).toBe(2);
    });

    it("refuses to append while a person it touches is restricted, before any key it names", async () => {
      await storage.persons.restrict("c-1", {
        ground: "accuracy-contested",
        categories: null,
        since: now,
        by: "r-3",
      });
      const refused = await naming(1, {
        touches: ["c-2", "c-1"],
        persons: [{ person: "c-1", fingerprint: "a key never held" }],
      }).catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(ProcessingRestrictedError);
      expect(refused).toMatchObject({ code: "PROCESSING_RESTRICTED", personId: "c-1" });
      await expect(
        storage.transact((tx) => naming(1, { touches: ["c-1"] }, tx.eventStore)),
      ).rejects.toBeInstanceOf(ProcessingRestrictedError);
      expect(await store.lastPosition()).toBe(0);
      await naming(1, { touches: ["c-2"] });
      await storage.persons.unrestrict("c-1", await storage.persons.restrictions("c-1"));
      await naming(2, { touches: ["c-1", "c-2"] });
      expect(await store.lastPosition()).toBe(2);
    });

    it.skipIf(!concurrent)(
      "refuses an append that a transaction restricting its person held up",
      async () => {
        const { held, release } = holding();
        let restricted = (): void => {};
        const restricting = new Promise<void>((resolve) => {
          restricted = resolve;
        });
        const restriction = storage.transact(async (tx) => {
          await tx.persons.restrict("c-1", {
            ground: "accuracy-contested",
            categories: null,
            since: now,
            by: "r-4",
          });
          restricted();
          await held;
        });
        await restricting;
        const append = naming(1, { touches: ["c-1"] });
        release();
        await restriction;
        await expect(append).rejects.toBeInstanceOf(ProcessingRestrictedError);
        expect(await store.lastPosition()).toBe(0);
      },
    );

    it.skipIf(!concurrent)(
      "refuses an append that a transaction forgetting its person held up",
      async () => {
        await storage.personalKeys.add("c-1", D, testPersonalKey("one"));
        const { held, release } = holding();
        let removed = (): void => {};
        const removing = new Promise<void>((resolve) => {
          removed = resolve;
        });
        const forget = storage.transact(async (tx) => {
          await tx.personalKeys.remove("c-1", "f-one");
          removed();
          await held;
        });
        await removing;
        const append = naming(1, {
          persons: [{ person: "c-1", fingerprint: testPersonalKey("one").fingerprint }],
        });
        release();
        await forget;
        await expect(append).rejects.toBeInstanceOf(ForgottenSinceLoadError);
        expect(await store.lastPosition()).toBe(0);
      },
    );

    it("appends to a new stream and assigns increasing positions", async () => {
      const result = await store.append({
        aggregateType: "order",
        aggregateId: "1",
        expectedVersion: 0,
        events: [
          pendingEvent({ aggregateId: "1", version: 1 }),
          pendingEvent({ aggregateId: "1", version: 2, type: "OrderPaid" }),
        ],
      });
      expect(result.version).toBe(2);
      expect(result.events.map((event) => event.position)).toEqual([1, 2]);
      expect(result.events[1]?.type).toBe("OrderPaid");
      expect(await store.lastPosition()).toBe(2);
    });

    it("appends more events than one statement carries, each at its position, in order", async () => {
      const events = Array.from({ length: 30 }, (_, index) =>
        pendingEvent({
          aggregateId: "1",
          version: index + 1,
          payload: { index },
          person: index % 3 === 0 ? `c-${index}` : null,
        }),
      );
      const result = await store.append({
        aggregateType: "order",
        aggregateId: "1",
        expectedVersion: 0,
        events,
      });
      expect(result.version).toBe(30);
      expect(result.events.map((event) => event.position)).toEqual(
        events.map((_, index) => index + 1),
      );
      expect(result.events.map((event) => event.payload)).toEqual(events.map((e) => e.payload));
      const loaded = await store.load({ aggregateType: "order", aggregateId: "1" });
      expect(loaded.version).toBe(30);
      expect(loaded.events.map((event) => [event.version, event.position])).toEqual(
        events.map((_, index) => [index + 1, index + 1]),
      );
      expect(loaded.events.map((event) => event.person)).toEqual(events.map((e) => e.person));
    });

    it("loads a stream with its version and preserves every field, in the global stream too", async () => {
      await store.append({
        aggregateType: "order",
        aggregateId: "1",
        expectedVersion: 0,
        events: [pendingEvent({ aggregateId: "1", version: 1, payload: { total: 42 } })],
      });
      const loaded = await store.load({ aggregateType: "order", aggregateId: "1" });
      expect(loaded.version).toBe(1);
      expect(loaded.events).toHaveLength(1);
      expect(loaded.events[0]).toMatchObject({
        id: "order-1-1",
        aggregateType: "order",
        aggregateId: "1",
        version: 1,
        position: 1,
        type: "OrderPlaced",
        payload: { total: 42 },
        timestamp: "2026-01-01T00:00:00.000Z",
        metadata: {
          correlationId: "corr-1",
          causationId: "evt-0",
          commandId: "cmd-1",
          actor: "user-1",
          depth: 0,
          schemaVersion: 1,
          system: false,
        },
      });
      expect(await store.readAll({ afterPosition: 0, limit: 10 })).toEqual(loaded.events);
    });

    it("returns an empty stream at version 0 for an unknown aggregate", async () => {
      const loaded = await store.load({ aggregateType: "order", aggregateId: "missing" });
      expect(loaded).toEqual({ events: [], version: 0 });
    });

    it("loads from a version onwards", async () => {
      await store.append({
        aggregateType: "order",
        aggregateId: "1",
        expectedVersion: 0,
        events: [1, 2, 3].map((version) => pendingEvent({ aggregateId: "1", version })),
      });
      const loaded = await store.load({ aggregateType: "order", aggregateId: "1", fromVersion: 3 });
      expect(loaded.events.map((event) => event.version)).toEqual([3]);
      expect(loaded.version).toBe(3);
    });

    it("loads a window of versions, still reporting the stream's head", async () => {
      await store.append({
        aggregateType: "order",
        aggregateId: "1",
        expectedVersion: 0,
        events: [1, 2, 3, 4].map((version) => pendingEvent({ aggregateId: "1", version })),
      });
      const window = async (fromVersion: number | undefined, toVersion: number) => {
        const loaded = await store.load({
          aggregateType: "order",
          aggregateId: "1",
          ...(fromVersion === undefined ? {} : { fromVersion }),
          toVersion,
        });
        return [loaded.events.map((event) => event.version), loaded.version];
      };
      expect(await window(2, 3)).toEqual([[2, 3], 4]);
      expect(await window(undefined, 2)).toEqual([[1, 2], 4]);
      expect(await window(1, 1)).toEqual([[1], 4]);
      expect(await window(3, 9)).toEqual([[3, 4], 4]);
      expect(await window(3, 2)).toEqual([[], 4]);
      expect(await window(5, 9)).toEqual([[], 4]);
    });

    it("reads one event of a stream by its id, and null for an id the stream does not hold", async () => {
      await store.append({
        aggregateType: "order",
        aggregateId: "1",
        expectedVersion: 0,
        events: [1, 2, 3].map((version) => pendingEvent({ aggregateId: "1", version })),
      });
      await store.append({
        aggregateType: "customer",
        aggregateId: "1",
        expectedVersion: 0,
        events: [pendingEvent({ aggregateType: "customer", aggregateId: "1", version: 1 })],
      });
      const { events } = await store.load({ aggregateType: "order", aggregateId: "1" });
      expect(
        await store.readOne({ aggregateType: "order", aggregateId: "1", eventId: "order-1-2" }),
      ).toEqual(events[1]);
      for (const missing of [
        { aggregateType: "order", aggregateId: "1", eventId: "order-1-4" },
        { aggregateType: "order", aggregateId: "1", eventId: "customer-1-1" },
        { aggregateType: "order", aggregateId: "2", eventId: "order-1-2" },
        { aggregateType: "customer", aggregateId: "1", eventId: "order-1-2" },
      ]) {
        expect(await store.readOne(missing)).toBeNull();
      }
    });

    it("stores any JSON payload, a top-level boolean or array of booleans included", async () => {
      const payloads: readonly unknown[] = [true, [true, false], "plain", 0];
      await store.append({
        aggregateType: "order",
        aggregateId: "1",
        expectedVersion: 0,
        events: payloads.map((payload, index) =>
          pendingEvent({ aggregateId: "1", version: index + 1, payload }),
        ),
      });
      const { events } = await store.load({ aggregateType: "order", aggregateId: "1" });
      expect(events.map((event) => event.payload)).toEqual(payloads);
    });

    it("hands out events that changing does not change the store, their payload as JSON", async () => {
      const at = new Date("2026-01-01T00:00:00.000Z");
      const appended = await store.append({
        aggregateType: "order",
        aggregateId: "1",
        expectedVersion: 0,
        events: [
          pendingEvent({
            aggregateId: "1",
            version: 1,
            payload: { at, lines: ["a"] },
          }),
        ],
      });
      expect(appended.events[0]?.payload).toEqual({ at, lines: ["a"] });
      const [first] = (await store.load({ aggregateType: "order", aggregateId: "1" })).events;
      if (first === undefined) throw new Error("the event was not stored");
      expect(first.payload).toEqual({ at: "2026-01-01T00:00:00.000Z", lines: ["a"] });
      (first.payload as { lines: string[] }).lines.push("b");
      const [again] = await store.readAll({ afterPosition: 0, limit: 10 });
      expect(again?.payload).toEqual({ at: "2026-01-01T00:00:00.000Z", lines: ["a"] });
    });

    it("refuses a payload with no JSON, and appends nothing", async () => {
      await expect(
        store.append({
          aggregateType: "order",
          aggregateId: "1",
          expectedVersion: 0,
          events: [{ ...pendingEvent({ aggregateId: "1", version: 1 }), payload: undefined }],
        }),
      ).rejects.toThrow();
      expect(await store.lastPosition()).toBe(0);
    });

    it("reports only the version when loading from past any head, however far", async () => {
      await store.append({
        aggregateType: "order",
        aggregateId: "1",
        expectedVersion: 0,
        events: [1, 2].map((version) => pendingEvent({ aggregateId: "1", version })),
      });
      for (const fromVersion of [3, Number.MAX_SAFE_INTEGER]) {
        expect(await store.load({ aggregateType: "order", aggregateId: "1", fromVersion })).toEqual(
          {
            events: [],
            version: 2,
          },
        );
      }
    });

    it("keeps streams apart even when ids repeat across aggregate types", async () => {
      await store.append({
        aggregateType: "order",
        aggregateId: "1",
        expectedVersion: 0,
        events: [pendingEvent({ aggregateId: "1", version: 1 })],
      });
      await store.append({
        aggregateType: "customer",
        aggregateId: "1",
        expectedVersion: 0,
        events: [
          pendingEvent({
            aggregateType: "customer",
            aggregateId: "1",
            version: 1,
            type: "CustomerRegistered",
          }),
        ],
      });
      const order = await store.load({ aggregateType: "order", aggregateId: "1" });
      const customer = await store.load({ aggregateType: "customer", aggregateId: "1" });
      expect(order.events.map((event) => event.type)).toEqual(["OrderPlaced"]);
      expect(customer.events.map((event) => event.type)).toEqual(["CustomerRegistered"]);
    });

    it("rejects an append whose expected version is stale", async () => {
      await store.append({
        aggregateType: "order",
        aggregateId: "1",
        expectedVersion: 0,
        events: [pendingEvent({ aggregateId: "1", version: 1 })],
      });
      let error: unknown;
      try {
        await store.append({
          aggregateType: "order",
          aggregateId: "1",
          expectedVersion: 0,
          events: [pendingEvent({ aggregateId: "1", version: 1, id: "dup" })],
        });
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(ConcurrencyError);
      expect(error).toMatchObject({ streamId: "order:1", expectedVersion: 0, actualVersion: 1 });
      const loaded = await store.load({ aggregateType: "order", aggregateId: "1" });
      expect(loaded.version).toBe(1);
      expect(await store.lastPosition()).toBe(1);
    });

    it("refuses an append holding an event that is not the stream's next, and appends nothing", async () => {
      await store.append({
        aggregateType: "order",
        aggregateId: "1",
        expectedVersion: 0,
        events: [pendingEvent({ aggregateId: "1", version: 1 })],
      });
      const next = pendingEvent({ aggregateId: "1", version: 2 });
      const batches = [
        [pendingEvent({ aggregateType: "purchase", aggregateId: "1", version: 2 })],
        [pendingEvent({ aggregateId: "2", version: 2 })],
        [pendingEvent({ aggregateId: "1", version: 3 })],
        [next, pendingEvent({ aggregateId: "1", version: 2, id: "again" })],
      ];
      for (const events of batches) {
        await expect(
          store.append({ aggregateType: "order", aggregateId: "1", expectedVersion: 1, events }),
        ).rejects.toThrow(/is the stream's next/);
      }
      const loaded = await store.load({ aggregateType: "order", aggregateId: "1" });
      expect(loaded.version).toBe(1);
      expect(await store.load({ aggregateType: "purchase", aggregateId: "1" })).toMatchObject({
        version: 0,
      });
      expect(await store.lastPosition()).toBe(1);
    });

    it("lets exactly one of two concurrent writers win", async () => {
      const results = await Promise.allSettled([
        store.append({
          aggregateType: "order",
          aggregateId: "1",
          expectedVersion: 0,
          events: [pendingEvent({ aggregateId: "1", version: 1, id: "a" })],
        }),
        store.append({
          aggregateType: "order",
          aggregateId: "1",
          expectedVersion: 0,
          events: [pendingEvent({ aggregateId: "1", version: 1, id: "b" })],
        }),
      ]);
      const fulfilled = results.filter((result) => result.status === "fulfilled");
      const rejected = results.filter((result) => result.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(ConcurrencyError);
      const loaded = await store.load({ aggregateType: "order", aggregateId: "1" });
      expect(loaded.events).toHaveLength(1);
    });

    it("reads the global stream in position order across aggregates, honouring limit", async () => {
      await store.append({
        aggregateType: "order",
        aggregateId: "1",
        expectedVersion: 0,
        events: [pendingEvent({ aggregateId: "1", version: 1 })],
      });
      await store.append({
        aggregateType: "order",
        aggregateId: "2",
        expectedVersion: 0,
        events: [
          pendingEvent({ aggregateId: "2", version: 1 }),
          pendingEvent({ aggregateId: "2", version: 2 }),
        ],
      });
      await store.append({
        aggregateType: "order",
        aggregateId: "1",
        expectedVersion: 1,
        events: [pendingEvent({ aggregateId: "1", version: 2 })],
      });
      const all = await store.readAll({ afterPosition: 0, limit: 10 });
      expect(all.map((event) => [event.aggregateId, event.version, event.position])).toEqual([
        ["1", 1, 1],
        ["2", 1, 2],
        ["2", 2, 3],
        ["1", 2, 4],
      ]);
      const page = await store.readAll({ afterPosition: 1, limit: 2 });
      expect(page.map((event) => event.position)).toEqual([2, 3]);
      expect(await store.readAll({ afterPosition: 4, limit: 10 })).toEqual([]);
      expect(await store.lastPosition()).toBe(4);
    });

    it("leaves out of a page of the global stream nothing but what the reader passes by", async () => {
      const kinds = [
        ["order", "OrderPlaced"],
        ["order", "OrderPaid"],
        ["invoice", "OrderPaid"],
        ["order", "OrderPaid"],
        ["order", "OrderPlaced"],
      ] as const;
      for (const [index, [aggregateType, type]] of kinds.entries()) {
        const aggregateId = `${index}`;
        await store.append({
          aggregateType,
          aggregateId,
          expectedVersion: 0,
          events: [pendingEvent({ aggregateType, aggregateId, version: 1, type })],
        });
      }
      const skip = {
        kinds: [
          { aggregateType: "order", type: "OrderPaid" },
          { aggregateType: "invoice", type: "OrderPlaced" },
        ],
        through: 4,
      };
      // A store may read as if it were not told what to skip.
      const needed = async (afterPosition: number, limit: number) =>
        (await store.readAll({ afterPosition, limit, skip }))
          .filter(({ aggregateType, type }) => aggregateType !== "order" || type !== "OrderPaid")
          .map(({ position }) => position)
          .filter((position) => position <= skip.through);
      expect(await needed(0, 10)).toEqual([1, 3]);
      expect(await needed(0, 1)).toEqual([1]);
      expect(await needed(3, 10)).toEqual([]);
    });

    // A subscriber rests on a page shorter than `limit` with nothing for it, so a short page must
    // mean the head was reached, whatever holes a failed append left in the positions.
    it("fills a page of the global stream to its limit while events follow, across a failed append", async () => {
      const append = (aggregateId: string, expectedVersion: number, count: number) =>
        store.append({
          aggregateType: "order",
          aggregateId,
          expectedVersion,
          events: Array.from({ length: count }, (_, index) =>
            pendingEvent({ aggregateId, version: expectedVersion + index + 1 }),
          ),
        });
      await append("1", 0, 2);
      await expect(append("1", 0, 2)).rejects.toThrow();
      await append("2", 0, 2);
      expect(await store.readAll({ afterPosition: 0, limit: 3 })).toHaveLength(3);
      const [, second] = await store.readAll({ afterPosition: 0, limit: 4 });
      expect(await store.readAll({ afterPosition: second?.position ?? 0, limit: 2 })).toHaveLength(
        2,
      );
      expect(await store.readAll({ afterPosition: second?.position ?? 0, limit: 3 })).toHaveLength(
        2,
      );
    });

    it("keeps the person an event names, and reads a person's events in position order, committed only", async () => {
      await store.append({
        aggregateType: "customer",
        aggregateId: "c-1",
        expectedVersion: 0,
        events: [
          pendingEvent({
            aggregateType: "customer",
            aggregateId: "c-1",
            version: 1,
            type: "CustomerRegistered",
            person: "c-1",
          }),
        ],
      });
      await store.append({
        aggregateType: "order",
        aggregateId: "1",
        expectedVersion: 0,
        events: [
          pendingEvent({ aggregateId: "1", version: 1, person: "c-2" }),
          pendingEvent({ aggregateId: "1", version: 2, type: "OrderNoted", person: "c-1" }),
          pendingEvent({ aggregateId: "1", version: 3, type: "OrderPaid" }),
        ],
      });
      const appended = await store.append({
        aggregateType: "customer",
        aggregateId: "c-1",
        expectedVersion: 1,
        events: [
          pendingEvent({
            aggregateType: "customer",
            aggregateId: "c-1",
            version: 2,
            type: "CustomerMoved",
            person: "c-1",
          }),
        ],
      });
      expect(appended.events[0]?.person).toBe("c-1");
      const loaded = await store.load({ aggregateType: "order", aggregateId: "1" });
      expect(loaded.events.map((event) => event.person)).toEqual(["c-2", "c-1", null]);
      expect((await store.readAll({ afterPosition: 0, limit: 10 })).map((e) => e.person)).toEqual([
        "c-1",
        "c-2",
        "c-1",
        null,
        "c-1",
      ]);

      const theirs = await store.readByPerson({ person: "c-1", afterPosition: 0, limit: 10 });
      expect(theirs.map((event) => [event.type, event.position])).toEqual([
        ["CustomerRegistered", 1],
        ["OrderNoted", 3],
        ["CustomerMoved", 5],
      ]);
      expect(theirs[1]).toEqual(loaded.events[1]);
      const page = await store.readByPerson({ person: "c-1", afterPosition: 1, limit: 1 });
      expect(page.map((event) => event.position)).toEqual([3]);
      expect(await store.readByPerson({ person: "c-1", afterPosition: 5, limit: 10 })).toEqual([]);
      expect(await store.readByPerson({ person: "c-3", afterPosition: 0, limit: 10 })).toEqual([]);
    });

    it("reads the first position of many persons at once, more than one statement carries, leaving out those with none", async () => {
      const persons = Array.from(
        { length: 205 },
        (_, index) => `p-${String(index).padStart(3, "0")}`,
      );
      for (const [index, person] of persons.entries()) {
        await store.append({
          aggregateType: "customer",
          aggregateId: person,
          expectedVersion: 0,
          events: [
            pendingEvent({ aggregateType: "customer", aggregateId: person, version: 1, person }),
            pendingEvent({
              aggregateType: "customer",
              aggregateId: person,
              version: 2,
              type: "CustomerMoved",
              person: index % 2 === 0 ? person : (persons[0] ?? null),
            }),
          ],
        });
      }
      const first = await store.firstPositions([...persons, "p-000", "nobody"]);
      expect(first.size).toBe(persons.length);
      expect(first.has("nobody")).toBe(false);
      for (const [index, person] of persons.entries()) {
        expect(first.get(person)).toBe(index * 2 + 1);
      }
      expect(await store.firstPositions([])).toEqual(new Map());
      await store.reseal([{ position: 1, payload: {}, person: null }]);
      expect(await store.firstPositions(["p-000", "p-001"])).toEqual(
        new Map([
          ["p-000", 2],
          ["p-001", 3],
        ]),
      );
      // Resealed to an earlier event than any it had: that one comes first.
      await store.reseal([{ position: 1, payload: {}, person: "p-002" }]);
      expect(await store.firstPositions(["p-002"])).toEqual(new Map([["p-002", 1]]));
    });

    it("loads many streams of one type at once, more than one statement carries, each as load reads it", async () => {
      const ids = Array.from({ length: 205 }, (_, index) => `s-${String(index).padStart(3, "0")}`);
      for (const id of ids) {
        await store.append({
          aggregateType: "customer",
          aggregateId: id,
          expectedVersion: 0,
          events: [
            pendingEvent({ aggregateType: "customer", aggregateId: id, version: 1 }),
            pendingEvent({
              aggregateType: "customer",
              aggregateId: id,
              version: 2,
              type: "CustomerMoved",
            }),
          ],
        });
      }
      await store.append({
        aggregateType: "order",
        aggregateId: "s-000",
        expectedVersion: 0,
        events: [pendingEvent({ aggregateId: "s-000", version: 1 })],
      });
      const loaded = await store.loadMany({
        aggregateType: "customer",
        aggregateIds: [...ids, "s-000", "unknown"],
      });
      expect([...loaded.keys()].sort()).toEqual(ids);
      for (const id of ids) {
        expect(loaded.get(id)).toEqual(
          (await store.load({ aggregateType: "customer", aggregateId: id })).events,
        );
      }
      expect(
        await store.loadMany({ aggregateType: "order", aggregateIds: ["s-000", "s-001"] }),
      ).toEqual(
        new Map([
          ["s-000", (await store.load({ aggregateType: "order", aggregateId: "s-000" })).events],
        ]),
      );
      expect(await store.loadMany({ aggregateType: "customer", aggregateIds: [] })).toEqual(
        new Map(),
      );
    });

    it("reseals events in place, their position and the rest kept, and finds them by their new person", async () => {
      await store.append({
        aggregateType: "customer",
        aggregateId: "c-1",
        expectedVersion: 0,
        events: [
          pendingEvent({
            aggregateType: "customer",
            aggregateId: "c-1",
            version: 1,
            type: "CustomerRegistered",
            payload: { email: "ada@example.com" },
          }),
          pendingEvent({
            aggregateType: "customer",
            aggregateId: "c-1",
            version: 2,
            type: "CustomerMoved",
            payload: { city: "Bilbao" },
            person: "c-2",
          }),
          pendingEvent({
            aggregateType: "customer",
            aggregateId: "c-1",
            version: 3,
            type: "CustomerNoted",
            payload: {},
            person: "c-2",
          }),
        ],
      });
      await store.append({
        aggregateType: "order",
        aggregateId: "1",
        expectedVersion: 0,
        events: [pendingEvent({ aggregateId: "1", version: 1 })],
      });
      const [registered, moved, noted, placed] = await store.readAll({
        afterPosition: 0,
        limit: 10,
      });
      const sealed = { $personal: { person: "c-1", key: "k", iv: "iv", data: "data" } };
      expect(
        await store.reseal([
          { position: 1, payload: { email: sealed }, person: "c-1" },
          { position: 2, payload: { city: "Bilbao" }, person: null },
          { position: 99, payload: { lost: true }, person: "c-1" },
        ]),
      ).toEqual([99]);

      const written = await store.readAll({ afterPosition: 0, limit: 10 });
      expect(written).toEqual([
        { ...registered, payload: { email: sealed }, person: "c-1" },
        { ...moved, person: null },
        noted,
        placed,
      ]);
      expect(await store.load({ aggregateType: "customer", aggregateId: "c-1" })).toEqual({
        events: written.slice(0, 3),
        version: 3,
      });
      expect(
        await store.readOne({
          aggregateType: "customer",
          aggregateId: "c-1",
          eventId: String(registered?.id),
        }),
      ).toEqual(written[0]);
      expect(await store.readByPerson({ person: "c-1", afterPosition: 0, limit: 10 })).toEqual([
        written[0],
      ]);
      expect(await store.readByPerson({ person: "c-2", afterPosition: 0, limit: 10 })).toEqual([
        noted,
      ]);
      await store.reseal([{ position: 4, payload: placed?.payload, person: "c-1" }]);
      expect(
        (await store.readByPerson({ person: "c-1", afterPosition: 0, limit: 10 })).map(
          (event) => event.position,
        ),
      ).toEqual([1, 4]);
      expect(await store.lastPosition()).toBe(4);
    });

    it("rewrites an event's schema version with its payload when given, and keeps the rest of its metadata", async () => {
      await store.append({
        aggregateType: "customer",
        aggregateId: "c-1",
        expectedVersion: 0,
        events: [
          pendingEvent({
            aggregateType: "customer",
            aggregateId: "c-1",
            version: 1,
            type: "CustomerRegistered",
            payload: { mail: "ada@example.com" },
          }),
          pendingEvent({
            aggregateType: "customer",
            aggregateId: "c-1",
            version: 2,
            type: "CustomerNoted",
            payload: { note: 1 },
          }),
        ],
      });
      const [registered, noted] = await store.readAll({ afterPosition: 0, limit: 10 });
      const sealed = { $personal: { person: "c-1", key: "k", iv: "iv", data: "data" } };
      await store.reseal([
        { position: 1, payload: { email: sealed }, person: "c-1", schemaVersion: 3 },
        { position: 2, payload: { note: 2 }, person: null },
      ]);
      expect(await store.readAll({ afterPosition: 0, limit: 10 })).toEqual([
        {
          ...registered,
          payload: { email: sealed },
          person: "c-1",
          metadata: { ...registered?.metadata, schemaVersion: 3 },
        },
        { ...noted, payload: { note: 2 } },
      ]);
    });

    it("reseals a payload into any JSON, a top-level boolean or array of booleans included", async () => {
      const payloads: readonly unknown[] = [true, [true, false], "plain", 0];
      await store.append({
        aggregateType: "order",
        aggregateId: "1",
        expectedVersion: 0,
        events: payloads.map((_, index) =>
          pendingEvent({ aggregateId: "1", version: index + 1, payload: {} }),
        ),
      });
      await store.reseal(
        payloads.map((payload, index) => ({ position: index + 1, payload, person: null })),
      );
      const { events } = await store.load({ aggregateType: "order", aggregateId: "1" });
      expect(events.map((event) => event.payload)).toEqual(payloads);
    });

    it("reseals nothing for an empty list", async () => {
      await naming(1, {});
      const before = await store.readAll({ afterPosition: 0, limit: 10 });
      expect(await store.reseal([])).toEqual([]);
      expect(await store.readAll({ afterPosition: 0, limit: 10 })).toEqual(before);
    });

    it("writes an event given what it was read as only while it still holds that, in that schema version, and answers the positions it left", async () => {
      await store.append({
        aggregateType: "order",
        aggregateId: "1",
        expectedVersion: 0,
        events: [
          pendingEvent({ aggregateId: "1", version: 1, payload: { a: 1, b: { c: [1, 2] } } }),
          pendingEvent({ aggregateId: "1", version: 2, payload: { note: "x" } }),
        ],
      });
      const [first, second] = await store.readAll({ afterPosition: 0, limit: 10 });
      expect(
        await store.reseal([
          {
            position: 1,
            payload: { a: "sealed" },
            person: "c-1",
            from: { payload: { b: { c: [1, 2] }, a: 1 }, schemaVersion: 1 },
          },
          {
            position: 2,
            payload: { note: "y" },
            person: null,
            from: { payload: { note: "other" }, schemaVersion: 1 },
          },
          { position: 3, payload: {}, person: null, from: { payload: {}, schemaVersion: 1 } },
        ]),
      ).toEqual([2, 3]);
      expect(
        await store.reseal([
          {
            position: 1,
            payload: { a: "again" },
            person: null,
            from: { payload: first?.payload, schemaVersion: 1 },
          },
          {
            position: 2,
            payload: { note: "y" },
            person: "c-2",
            schemaVersion: 2,
            from: { payload: second?.payload, schemaVersion: 2 },
          },
        ]),
      ).toEqual([1, 2]);
      expect(await store.readAll({ afterPosition: 0, limit: 10 })).toEqual([
        { ...first, payload: { a: "sealed" }, person: "c-1" },
        second,
      ]);
      expect((await store.types()).map(({ schemaVersion }) => schemaVersion)).toEqual([1]);
    });

    it("leaves, inside a transaction, an event written again since it was read", async () => {
      await naming(1, {});
      const [read] = await store.readAll({ afterPosition: 0, limit: 10 });
      const from = { payload: read?.payload, schemaVersion: 1 };
      await store.reseal([{ position: 1, payload: { other: true }, person: null }]);
      expect(
        await storage.transact((transaction) =>
          transaction.eventStore.reseal([
            { position: 1, payload: { mine: true }, person: null, from },
          ]),
        ),
      ).toEqual([1]);
      const [written] = await store.readAll({ afterPosition: 0, limit: 10 });
      expect(written?.payload).toEqual({ other: true });
    });

    it.skipIf(!concurrent)(
      "leaves an event a transaction holds written again from what both read, once it commits",
      async () => {
        await naming(1, {});
        const [read] = await store.readAll({ afterPosition: 0, limit: 10 });
        const from = { payload: read?.payload, schemaVersion: 1 };
        const { held, release } = holding();
        let resealed = (): void => {};
        const resealing = new Promise<void>((resolve) => {
          resealed = resolve;
        });
        const first = storage.transact(async (transaction) => {
          const left = await transaction.eventStore.reseal([
            { position: 1, payload: { by: "first" }, person: null, from },
          ]);
          resealed();
          await held;
          return left;
        });
        await resealing;
        const second = store.reseal([
          { position: 1, payload: { by: "second" }, person: null, from },
          { position: 9, payload: {}, person: null },
        ]);
        release();
        expect(await first).toEqual([]);
        expect(await second).toEqual([1, 9]);
        const [written] = await store.readAll({ afterPosition: 0, limit: 10 });
        expect(written?.payload).toEqual({ by: "first" });
      },
    );

    it("starts the global stream at position 0", async () => {
      expect(await store.lastPosition()).toBe(0);
      expect(await store.readAll({ afterPosition: 0, limit: 10 })).toEqual([]);
    });

    const sorted = (kinds: readonly StoredEventType[]) =>
      [...kinds].sort(
        (a, b) =>
          a.aggregateType.localeCompare(b.aggregateType) ||
          a.type.localeCompare(b.type) ||
          a.schemaVersion - b.schemaVersion,
      );
    const kindsIn = async () => sorted(await store.types());

    const inVersion = (event: PendingEvent, schemaVersion: number): PendingEvent => ({
      ...event,
      metadata: { ...event.metadata, schemaVersion },
    });

    it("holds no kind of event in a new store", async () => {
      expect(await store.types()).toEqual([]);
    });

    it("records each kind of event an append writes once, by aggregate type, type and schema version", async () => {
      await store.append({
        aggregateType: "order",
        aggregateId: "1",
        expectedVersion: 0,
        events: [
          pendingEvent({ aggregateId: "1", version: 1 }),
          pendingEvent({ aggregateId: "1", version: 2 }),
          inVersion(pendingEvent({ aggregateId: "1", version: 3 }), 2),
          pendingEvent({ aggregateId: "1", version: 4, type: "OrderPaid" }),
        ],
      });
      await store.append({
        aggregateType: "order",
        aggregateId: "2",
        expectedVersion: 0,
        events: [pendingEvent({ aggregateId: "2", version: 1 })],
      });
      await store.append({
        aggregateType: "customer",
        aggregateId: "1",
        expectedVersion: 0,
        events: [pendingEvent({ aggregateType: "customer", aggregateId: "1", version: 1 })],
      });
      expect(await kindsIn()).toEqual([
        { aggregateType: "customer", type: "OrderPlaced", schemaVersion: 1, opened: true },
        { aggregateType: "order", type: "OrderPaid", schemaVersion: 1, opened: false },
        { aggregateType: "order", type: "OrderPlaced", schemaVersion: 1, opened: true },
        { aggregateType: "order", type: "OrderPlaced", schemaVersion: 2, opened: false },
      ]);
    });

    it("marks opened a kind recorded past version 1 once an event of it opens a stream, and never takes the mark back", async () => {
      await store.append({
        aggregateType: "order",
        aggregateId: "1",
        expectedVersion: 0,
        events: [
          pendingEvent({ aggregateId: "1", version: 1 }),
          pendingEvent({ aggregateId: "1", version: 2, type: "OrderPaid" }),
        ],
      });
      await store.append({
        aggregateType: "order",
        aggregateId: "2",
        expectedVersion: 0,
        events: [pendingEvent({ aggregateId: "2", version: 1, type: "OrderPaid" })],
      });
      await store.append({
        aggregateType: "order",
        aggregateId: "2",
        expectedVersion: 1,
        events: [
          pendingEvent({ aggregateId: "2", version: 2 }),
          pendingEvent({ aggregateId: "2", version: 3, type: "OrderPaid" }),
        ],
      });
      expect(await kindsIn()).toEqual([
        { aggregateType: "order", type: "OrderPaid", schemaVersion: 1, opened: true },
        { aggregateType: "order", type: "OrderPlaced", schemaVersion: 1, opened: true },
      ]);
    });

    it("marks opened the first event of a stream the runtime did not write, after the runtime's own at its head, in the same append or a later one", async () => {
      const failed = (aggregateId: string, version: number): PendingEvent => ({
        ...pendingEvent({ aggregateId, version, type: "ScheduledCommandFailed" }),
        metadata: { ...testMetadata, system: true },
      });
      await store.append({
        aggregateType: "order",
        aggregateId: "1",
        expectedVersion: 0,
        events: [failed("1", 1)],
      });
      await store.append({
        aggregateType: "order",
        aggregateId: "1",
        expectedVersion: 1,
        events: [
          pendingEvent({ aggregateId: "1", version: 2, type: "OrderPaid" }),
          pendingEvent({ aggregateId: "1", version: 3 }),
        ],
      });
      await store.append({
        aggregateType: "order",
        aggregateId: "2",
        expectedVersion: 0,
        events: [
          failed("2", 1),
          failed("2", 2),
          pendingEvent({ aggregateId: "2", version: 3, type: "OrderShipped" }),
          pendingEvent({ aggregateId: "2", version: 4, type: "OrderNoted" }),
        ],
      });
      await store.append({
        aggregateType: "order",
        aggregateId: "1",
        expectedVersion: 3,
        events: [
          failed("1", 4),
          pendingEvent({ aggregateId: "1", version: 5, type: "OrderRefunded" }),
        ],
      });
      expect(await kindsIn()).toEqual([
        { aggregateType: "order", type: "OrderNoted", schemaVersion: 1, opened: false },
        { aggregateType: "order", type: "OrderPaid", schemaVersion: 1, opened: true },
        { aggregateType: "order", type: "OrderPlaced", schemaVersion: 1, opened: false },
        { aggregateType: "order", type: "OrderRefunded", schemaVersion: 1, opened: false },
        { aggregateType: "order", type: "OrderShipped", schemaVersion: 1, opened: true },
        { aggregateType: "order", type: "ScheduledCommandFailed", schemaVersion: 1, opened: true },
      ]);
    });

    it("shows a transaction, and records once it commits, the first event of a stream the runtime did not write as opening it", async () => {
      const failed = (aggregateId: string): PendingEvent => ({
        ...pendingEvent({ aggregateId, version: 1, type: "ScheduledCommandFailed" }),
        metadata: { ...testMetadata, system: true },
      });
      await store.append({
        aggregateType: "order",
        aggregateId: "1",
        expectedVersion: 0,
        events: [failed("1")],
      });
      for (const [aggregateId, type] of [
        ["2", "OrderNoted"],
        ["3", "OrderShipped"],
      ] as const) {
        await store.append({
          aggregateType: "order",
          aggregateId,
          expectedVersion: 0,
          events: [failed(aggregateId), pendingEvent({ aggregateId, version: 2, type })],
        });
      }
      const written = [
        { aggregateType: "order", type: "OrderNoted", schemaVersion: 1, opened: true },
        { aggregateType: "order", type: "OrderPaid", schemaVersion: 1, opened: true },
        { aggregateType: "order", type: "OrderPlaced", schemaVersion: 1, opened: false },
        { aggregateType: "order", type: "OrderRefunded", schemaVersion: 1, opened: false },
        { aggregateType: "order", type: "OrderShipped", schemaVersion: 1, opened: true },
        { aggregateType: "order", type: "OrderShipped", schemaVersion: 2, opened: true },
        { aggregateType: "order", type: "ScheduledCommandFailed", schemaVersion: 1, opened: true },
      ];
      await storage.transact(async (transaction) => {
        await transaction.eventStore.append({
          aggregateType: "order",
          aggregateId: "1",
          expectedVersion: 1,
          events: [
            pendingEvent({ aggregateId: "1", version: 2, type: "OrderPaid" }),
            pendingEvent({ aggregateId: "1", version: 3 }),
          ],
        });
        await transaction.eventStore.append({
          aggregateType: "order",
          aggregateId: "2",
          expectedVersion: 2,
          events: [pendingEvent({ aggregateId: "2", version: 3, type: "OrderRefunded" })],
        });
        const [shipped] = (
          await transaction.eventStore.load({ aggregateType: "order", aggregateId: "3" })
        ).events.filter(({ type }) => type === "OrderShipped");
        await transaction.eventStore.reseal([
          { position: shipped?.position ?? 0, payload: {}, person: null, schemaVersion: 2 },
        ]);
        expect(sorted(await transaction.eventStore.types())).toEqual(written);
      });
      expect(await kindsIn()).toEqual(written);
    });

    it("records more kinds in one append than one statement carries", async () => {
      const count = 120;
      await store.append({
        aggregateType: "order",
        aggregateId: "1",
        expectedVersion: 0,
        events: Array.from({ length: count }, (_, index) =>
          pendingEvent({ aggregateId: "1", version: index + 1, type: `Happened${index}` }),
        ),
      });
      expect(await store.types()).toHaveLength(count);
    });

    it("records no kind for an append that fails", async () => {
      await store.append({
        aggregateType: "order",
        aggregateId: "1",
        expectedVersion: 0,
        events: [pendingEvent({ aggregateId: "1", version: 1 })],
      });
      await expect(
        store.append({
          aggregateType: "order",
          aggregateId: "1",
          expectedVersion: 0,
          events: [pendingEvent({ aggregateId: "1", version: 1, type: "OrderPaid" })],
        }),
      ).rejects.toBeInstanceOf(ConcurrencyError);
      expect(await kindsIn()).toEqual([
        { aggregateType: "order", type: "OrderPlaced", schemaVersion: 1, opened: true },
      ]);
    });

    it("marks no kind opened for an append that fails or rolls back", async () => {
      await store.append({
        aggregateType: "order",
        aggregateId: "1",
        expectedVersion: 0,
        events: [
          pendingEvent({ aggregateId: "1", version: 1 }),
          pendingEvent({ aggregateId: "1", version: 2, type: "OrderPaid" }),
        ],
      });
      const opening = {
        aggregateType: "order",
        aggregateId: "2",
        events: [pendingEvent({ aggregateId: "2", version: 1, type: "OrderPaid" })],
      };
      await expect(
        store.append({
          ...opening,
          expectedVersion: 1,
          events: [pendingEvent({ aggregateId: "2", version: 2, type: "OrderPaid" })],
        }),
      ).rejects.toBeInstanceOf(ConcurrencyError);
      await expect(
        storage.transact(async (transaction) => {
          await transaction.eventStore.append({ ...opening, expectedVersion: 0 });
          throw new Error("undone");
        }),
      ).rejects.toThrow("undone");
      expect(await kindsIn()).toEqual([
        { aggregateType: "order", type: "OrderPaid", schemaVersion: 1, opened: false },
        { aggregateType: "order", type: "OrderPlaced", schemaVersion: 1, opened: true },
      ]);
    });

    it("records the kinds a transaction appends when it commits, and none when it rolls back", async () => {
      await expect(
        storage.transact(async (transaction) => {
          await transaction.eventStore.append({
            aggregateType: "order",
            aggregateId: "1",
            expectedVersion: 0,
            events: [pendingEvent({ aggregateId: "1", version: 1, type: "OrderPaid" })],
          });
          throw new Error("undone");
        }),
      ).rejects.toThrow("undone");
      expect(await store.types()).toEqual([]);
      await storage.transact((transaction) =>
        transaction.eventStore.append({
          aggregateType: "order",
          aggregateId: "1",
          expectedVersion: 0,
          events: [pendingEvent({ aggregateId: "1", version: 1 })],
        }),
      );
      expect(await kindsIn()).toEqual([
        { aggregateType: "order", type: "OrderPlaced", schemaVersion: 1, opened: true },
      ]);
    });

    it("shows a transaction the kinds its appends and reseals write before it commits, and nobody once it rolls back", async () => {
      await store.append({
        aggregateType: "order",
        aggregateId: "1",
        expectedVersion: 0,
        events: [pendingEvent({ aggregateId: "1", version: 1 })],
      });
      // The event resealed is at version 1 of its stream: the kind it is written in opened it too.
      const written = [
        { aggregateType: "order", type: "OrderPlaced", schemaVersion: 1, opened: true },
        { aggregateType: "order", type: "OrderPlaced", schemaVersion: 3, opened: true },
        { aggregateType: "payment", type: "PaymentRequested", schemaVersion: 1, opened: true },
      ];
      const writing = (fail: boolean) =>
        storage.transact(async (transaction) => {
          await transaction.eventStore.append({
            aggregateType: "payment",
            aggregateId: "9",
            expectedVersion: 0,
            events: [
              pendingEvent({
                aggregateType: "payment",
                aggregateId: "9",
                version: 1,
                type: "PaymentRequested",
              }),
            ],
          });
          await transaction.eventStore.reseal([
            { position: 1, payload: {}, person: null, schemaVersion: 3 },
          ]);
          expect(sorted(await transaction.eventStore.types())).toEqual(written);
          if (fail) throw new Error("undone");
        });
      await expect(writing(true)).rejects.toThrow("undone");
      expect(await kindsIn()).toEqual([written[0]]);
      await writing(false);
      expect(await kindsIn()).toEqual(written);
    });

    it("commits two transactions that first write the same new kinds in opposite orders, recording each once", async () => {
      const writing = (aggregateId: string, types: readonly string[]) =>
        storage.transact(async (transaction) => {
          for (const [index, type] of types.entries()) {
            await transaction.eventStore.append({
              aggregateType: "order",
              aggregateId,
              expectedVersion: index,
              events: [pendingEvent({ aggregateId, version: index + 1, type })],
            });
          }
        });
      await Promise.all([
        writing("1", ["OrderPaid", "OrderPlaced"]),
        writing("2", ["OrderPlaced", "OrderPaid"]),
      ]);
      expect(await store.lastPosition()).toBe(4);
      expect(await kindsIn()).toEqual([
        { aggregateType: "order", type: "OrderPaid", schemaVersion: 1, opened: true },
        { aggregateType: "order", type: "OrderPlaced", schemaVersion: 1, opened: true },
      ]);
    });

    it("lets two writers of the same new kind both append, recording it once", async () => {
      const appended = await Promise.all(
        ["1", "2"].map((aggregateId) =>
          store.append({
            aggregateType: "order",
            aggregateId,
            expectedVersion: 0,
            events: [
              inVersion(pendingEvent({ aggregateId, version: 1 }), 2),
              pendingEvent({ aggregateId, version: 2, type: "OrderPaid" }),
            ],
          }),
        ),
      );
      expect(appended.map(({ version }) => version)).toEqual([2, 2]);
      expect(await kindsIn()).toEqual([
        { aggregateType: "order", type: "OrderPaid", schemaVersion: 1, opened: false },
        { aggregateType: "order", type: "OrderPlaced", schemaVersion: 2, opened: true },
      ]);
    });

    it("records the kind a reseal gives an event by rewriting its schema version, and keeps the one it had", async () => {
      await store.append({
        aggregateType: "order",
        aggregateId: "1",
        expectedVersion: 0,
        events: [
          pendingEvent({ aggregateId: "1", version: 1 }),
          pendingEvent({ aggregateId: "1", version: 2, type: "OrderPaid" }),
        ],
      });
      await store.reseal([
        { position: 1, payload: {}, person: null, schemaVersion: 3 },
        { position: 2, payload: {}, person: null },
      ]);
      expect(await kindsIn()).toEqual([
        { aggregateType: "order", type: "OrderPaid", schemaVersion: 1, opened: false },
        { aggregateType: "order", type: "OrderPlaced", schemaVersion: 1, opened: true },
        { aggregateType: "order", type: "OrderPlaced", schemaVersion: 3, opened: true },
      ]);
    });

    it("marks opened the kind a reseal writes an event at version 1 of its stream in, one already recorded included, and not the kind of a later event", async () => {
      await store.append({
        aggregateType: "order",
        aggregateId: "1",
        expectedVersion: 0,
        events: [
          pendingEvent({ aggregateId: "1", version: 1 }),
          inVersion(pendingEvent({ aggregateId: "1", version: 2 }), 2),
          pendingEvent({ aggregateId: "1", version: 3, type: "OrderPaid" }),
        ],
      });
      await store.reseal([
        { position: 3, payload: {}, person: null, schemaVersion: 2 },
        { position: 1, payload: {}, person: null, schemaVersion: 2 },
      ]);
      expect(await kindsIn()).toEqual([
        { aggregateType: "order", type: "OrderPaid", schemaVersion: 1, opened: false },
        { aggregateType: "order", type: "OrderPaid", schemaVersion: 2, opened: false },
        { aggregateType: "order", type: "OrderPlaced", schemaVersion: 1, opened: true },
        { aggregateType: "order", type: "OrderPlaced", schemaVersion: 2, opened: true },
      ]);
    });

    it("marks opened the kind a reseal writes the first event of a stream the runtime did not write in, after the runtime's own at its head", async () => {
      await store.append({
        aggregateType: "order",
        aggregateId: "1",
        expectedVersion: 0,
        events: [
          {
            ...pendingEvent({ aggregateId: "1", version: 1, type: "ScheduledCommandFailed" }),
            metadata: { ...testMetadata, system: true },
          },
          pendingEvent({ aggregateId: "1", version: 2 }),
          pendingEvent({ aggregateId: "1", version: 3, type: "OrderPaid" }),
        ],
      });
      await store.reseal([
        { position: 3, payload: {}, person: null, schemaVersion: 2 },
        { position: 2, payload: {}, person: null, schemaVersion: 2 },
        { position: 1, payload: {}, person: null, schemaVersion: 2 },
      ]);
      expect(await kindsIn()).toEqual([
        { aggregateType: "order", type: "OrderPaid", schemaVersion: 1, opened: false },
        { aggregateType: "order", type: "OrderPaid", schemaVersion: 2, opened: false },
        { aggregateType: "order", type: "OrderPlaced", schemaVersion: 1, opened: true },
        { aggregateType: "order", type: "OrderPlaced", schemaVersion: 2, opened: true },
        { aggregateType: "order", type: "ScheduledCommandFailed", schemaVersion: 1, opened: true },
        { aggregateType: "order", type: "ScheduledCommandFailed", schemaVersion: 2, opened: true },
      ]);
    });

    it("records no kind for a reseal that keeps the event's schema version, in a transaction or not", async () => {
      await store.append({
        aggregateType: "order",
        aggregateId: "1",
        expectedVersion: 0,
        events: [
          pendingEvent({ aggregateId: "1", version: 1 }),
          pendingEvent({ aggregateId: "1", version: 2, type: "OrderPaid" }),
        ],
      });
      const kinds = await kindsIn();
      await store.reseal([{ position: 1, payload: {}, person: null }]);
      await storage.transact(async (transaction) => {
        await transaction.eventStore.reseal([{ position: 2, payload: {}, person: null }]);
        expect(sorted(await transaction.eventStore.types())).toEqual(kinds);
      });
      expect(await kindsIn()).toEqual(kinds);
    });

    const MARKS = {
      person: "customerId",
      fields: ["email", "name"],
      categories: { email: "contact", name: "default" },
      holds: ["customerId", "email", "name"],
    };
    const OTHER_MARKS = { person: null, fields: ["note"], categories: { note: "default" } };
    const T1 = "2026-01-01T00:00:00.000Z";
    const T2 = "2026-01-02T00:00:00.000Z";
    const T3 = "2026-01-03T00:00:00.000Z";
    const marksOf = (
      type: string,
      fingerprint: string,
      marks: EventTypeMarks["marks"] = MARKS,
    ) => ({
      aggregateType: "order",
      type,
      fingerprint,
      marks,
    });
    const fingerprintsOf = async (type: string) =>
      (await store.marksOf({ aggregateType: "order", type })).map(({ fingerprint }) => fingerprint);

    it("holds no marks in a new store", async () => {
      expect(await store.marksOf({ aggregateType: "order", type: "OrderPlaced" })).toEqual([]);
    });

    it("records each set of marks with when it was first seen, and reads those of one type alone, in the order recorded", async () => {
      await store.recordMarks({ marks: [marksOf("OrderPlaced", "b")], at: T1 });
      await store.recordMarks({
        marks: [marksOf("OrderPlaced", "a", OTHER_MARKS), marksOf("OrderPaid", "x", null)],
        at: T2,
      });
      await store.recordMarks({
        marks: [{ ...marksOf("OrderPlaced", "c"), aggregateType: "customer" }],
        at: T3,
      });
      expect(await store.marksOf({ aggregateType: "order", type: "OrderPlaced" })).toEqual([
        { ...marksOf("OrderPlaced", "b"), begins: false, firstSeenAt: T1, sealedThrough: null },
        {
          ...marksOf("OrderPlaced", "a", OTHER_MARKS),
          begins: false,
          firstSeenAt: T2,
          sealedThrough: null,
        },
      ]);
      expect(await store.marksOf({ aggregateType: "order", type: "OrderPaid" })).toEqual([
        { ...marksOf("OrderPaid", "x", null), begins: false, firstSeenAt: T2, sealedThrough: null },
      ]);
      expect(await fingerprintsOf("OrderShipped")).toEqual([]);
    });

    it("raises begins on a set recorded again with it, never lowers it, and keeps all else the set holds", async () => {
      await store.recordMarks({ marks: [marksOf("OrderPlaced", "a")], at: T1 });
      await store.recordMarks({
        marks: [{ ...marksOf("OrderPlaced", "a", OTHER_MARKS), begins: true }],
        at: T2,
      });
      await store.recordMarks({
        marks: [{ ...marksOf("OrderPlaced", "a"), begins: false }],
        at: T3,
      });
      await store.recordMarks({ marks: [{ ...marksOf("OrderPaid", "x"), begins: true }], at: T3 });
      expect(await store.marksOf()).toEqual([
        { ...marksOf("OrderPlaced", "a"), begins: true, firstSeenAt: T1, sealedThrough: null },
        { ...marksOf("OrderPaid", "x"), begins: true, firstSeenAt: T3, sealedThrough: null },
      ]);
    });

    it("widens what a set holds by the fields of the same set recorded again with more, in code-point order, two at once included, never narrows it, and leaves a set recorded without them without", async () => {
      const holding = (holds: readonly string[]) => ({ ...MARKS, holds });
      await store.recordMarks({ marks: [marksOf("OrderPlaced", "a")], at: T1 });
      await store.recordMarks({
        marks: [{ ...marksOf("OrderPlaced", "a", holding(["total", "email"])), begins: true }],
        at: T2,
      });
      await Promise.all([
        store.recordMarks({ marks: [marksOf("OrderPlaced", "a", holding(["Total"]))], at: T2 }),
        store.recordMarks({ marks: [marksOf("OrderPlaced", "a", holding(["note"]))], at: T2 }),
      ]);
      await store.recordMarks({ marks: [marksOf("OrderPlaced", "a", holding(["email"]))], at: T3 });
      await store.recordMarks({ marks: [marksOf("OrderPaid", "x", OTHER_MARKS)], at: T1 });
      await store.recordMarks({
        marks: [marksOf("OrderPaid", "x", { ...OTHER_MARKS, holds: ["note"] })],
        at: T2,
      });
      expect(await store.marksOf()).toEqual([
        {
          ...marksOf(
            "OrderPlaced",
            "a",
            holding(["Total", "customerId", "email", "name", "note", "total"]),
          ),
          begins: true,
          firstSeenAt: T1,
          sealedThrough: null,
        },
        {
          ...marksOf("OrderPaid", "x", OTHER_MARKS),
          begins: false,
          firstSeenAt: T1,
          sealedThrough: null,
        },
      ]);
    });

    it("keeps a set as first recorded: its fingerprint recorded again changes nothing it holds and leaves it in its place", async () => {
      await store.recordMarks({ marks: [marksOf("OrderPlaced", "a")], at: T1 });
      await store.recordMarks({ marks: [marksOf("OrderPlaced", "b", OTHER_MARKS)], at: T2 });
      await store.recordMarks({ marks: [marksOf("OrderPlaced", "a", null)], at: T3 });
      expect(await store.marksOf({ aggregateType: "order", type: "OrderPlaced" })).toEqual([
        { ...marksOf("OrderPlaced", "a"), begins: false, firstSeenAt: T1, sealedThrough: null },
        {
          ...marksOf("OrderPlaced", "b", OTHER_MARKS),
          begins: false,
          firstSeenAt: T2,
          sealedThrough: null,
        },
      ]);
    });

    it("orders the sets one call records by fingerprint in code points, the first given of two that share one", async () => {
      await store.recordMarks({
        marks: [
          marksOf("OrderPlaced", "b"),
          marksOf("OrderPlaced", "B"),
          marksOf("OrderPlaced", "a"),
          marksOf("OrderPlaced", "b", null),
        ],
        at: T1,
      });
      expect(await store.marksOf({ aggregateType: "order", type: "OrderPlaced" })).toEqual([
        { ...marksOf("OrderPlaced", "B"), begins: false, firstSeenAt: T1, sealedThrough: null },
        { ...marksOf("OrderPlaced", "a"), begins: false, firstSeenAt: T1, sealedThrough: null },
        { ...marksOf("OrderPlaced", "b"), begins: false, firstSeenAt: T1, sealedThrough: null },
      ]);
    });

    it("records more sets in one call than one statement carries", async () => {
      const fingerprints = Array.from(
        { length: 45 },
        (_, index) => `f${String(index).padStart(2, "0")}`,
      );
      await store.recordMarks({
        marks: fingerprints.map((fingerprint) => marksOf("OrderPlaced", fingerprint)),
        at: T1,
      });
      expect(await fingerprintsOf("OrderPlaced")).toEqual(fingerprints);
    });

    it("lets two callers record the same sets at once, given in any order, keeping each once", async () => {
      const sets = ["a", "b", "c"].flatMap((fingerprint) => [
        marksOf("OrderPlaced", fingerprint),
        marksOf("OrderPaid", fingerprint),
      ]);
      await Promise.all([
        store.recordMarks({ marks: sets, at: T1 }),
        store.recordMarks({ marks: [...sets].reverse(), at: T2 }),
      ]);
      expect(await fingerprintsOf("OrderPlaced")).toEqual(["a", "b", "c"]);
      expect(await fingerprintsOf("OrderPaid")).toEqual(["a", "b", "c"]);
    });

    it("records the marks a transaction records when it commits, and none when it rolls back", async () => {
      await expect(
        storage.transact(async (transaction) => {
          await transaction.eventStore.recordMarks({
            marks: [marksOf("OrderPlaced", "a")],
            at: T1,
          });
          throw new Error("undone");
        }),
      ).rejects.toThrow("undone");
      expect(await fingerprintsOf("OrderPlaced")).toEqual([]);
      await storage.transact((transaction) =>
        transaction.eventStore.recordMarks({ marks: [marksOf("OrderPlaced", "b")], at: T2 }),
      );
      expect(await store.marksOf({ aggregateType: "order", type: "OrderPlaced" })).toEqual([
        { ...marksOf("OrderPlaced", "b"), begins: false, firstSeenAt: T2, sealedThrough: null },
      ]);
    });

    it("records nothing for no sets", async () => {
      await store.recordMarks({ marks: [], at: T1 });
      expect(await fingerprintsOf("OrderPlaced")).toEqual([]);
    });

    it("reads every type's sets in the order recorded when no type is given", async () => {
      expect(await store.marksOf()).toEqual([]);
      await store.recordMarks({ marks: [marksOf("OrderPlaced", "b")], at: T1 });
      await store.recordMarks({
        marks: [
          { ...marksOf("OrderPlaced", "c"), aggregateType: "customer" },
          marksOf("OrderPaid", "x", null),
          marksOf("OrderPlaced", "b", OTHER_MARKS),
        ],
        at: T2,
      });
      await store.recordMarks({ marks: [marksOf("OrderPlaced", "a", OTHER_MARKS)], at: T3 });
      expect(await store.marksOf()).toEqual([
        { ...marksOf("OrderPlaced", "b"), begins: false, firstSeenAt: T1, sealedThrough: null },
        {
          ...marksOf("OrderPlaced", "c"),
          aggregateType: "customer",
          begins: false,
          firstSeenAt: T2,
          sealedThrough: null,
        },
        { ...marksOf("OrderPaid", "x", null), begins: false, firstSeenAt: T2, sealedThrough: null },
        {
          ...marksOf("OrderPlaced", "a", OTHER_MARKS),
          begins: false,
          firstSeenAt: T3,
          sealedThrough: null,
        },
      ]);
    });

    it("reads in a transaction the sets it recorded, after the stored ones, before it commits", async () => {
      await store.recordMarks({ marks: [marksOf("OrderPlaced", "b")], at: T1 });
      await storage.transact(async (transaction) => {
        await transaction.eventStore.recordMarks({
          marks: [marksOf("OrderPlaced", "c"), marksOf("OrderPlaced", "b", null)],
          at: T2,
        });
        await transaction.eventStore.recordMarks({
          marks: [marksOf("OrderPlaced", "a", OTHER_MARKS), marksOf("OrderPaid", "x", null)],
          at: T3,
        });
        expect(
          await transaction.eventStore.marksOf({ aggregateType: "order", type: "OrderPlaced" }),
        ).toEqual([
          { ...marksOf("OrderPlaced", "b"), begins: false, firstSeenAt: T1, sealedThrough: null },
          { ...marksOf("OrderPlaced", "c"), begins: false, firstSeenAt: T2, sealedThrough: null },
          {
            ...marksOf("OrderPlaced", "a", OTHER_MARKS),
            begins: false,
            firstSeenAt: T3,
            sealedThrough: null,
          },
        ]);
        expect(
          (await transaction.eventStore.marksOf()).map(({ fingerprint }) => fingerprint),
        ).toEqual(["b", "c", "x", "a"]);
      });
      expect(await fingerprintsOf("OrderPlaced")).toEqual(["b", "c", "a"]);
    });

    const keyOf = (type: string, fingerprint: string) => ({
      aggregateType: "order",
      type,
      fingerprint,
    });
    const sealedOf = async (target: EventStore = store) =>
      (await target.marksOf()).map(
        ({ type, fingerprint, sealedThrough }) => `${type}:${fingerprint}:${sealedThrough}`,
      );

    it("raises a set's sealedThrough, from none to position 0 too, never lowers it, and leaves a set not recorded as it is", async () => {
      await store.recordMarks({
        marks: [marksOf("OrderPlaced", "a"), marksOf("OrderPaid", "x", null)],
        at: T1,
      });
      expect(await sealedOf()).toEqual(["OrderPaid:x:null", "OrderPlaced:a:null"]);
      await store.recordSealed({ sets: [keyOf("OrderPlaced", "a")], through: 0 });
      expect(await sealedOf()).toEqual(["OrderPaid:x:null", "OrderPlaced:a:0"]);
      await store.recordSealed({
        sets: [keyOf("OrderPlaced", "a"), keyOf("OrderPlaced", "gone")],
        through: 5,
      });
      expect(await sealedOf()).toEqual(["OrderPaid:x:null", "OrderPlaced:a:5"]);
      await store.recordSealed({ sets: [keyOf("OrderPlaced", "a")], through: 3 });
      expect(await sealedOf()).toEqual(["OrderPaid:x:null", "OrderPlaced:a:5"]);
      await store.recordSealed({ sets: [keyOf("OrderPlaced", "a")], through: 8 });
      await store.recordSealed({ sets: [], through: 9 });
      expect(await store.marksOf({ aggregateType: "order", type: "OrderPlaced" })).toEqual([
        { ...marksOf("OrderPlaced", "a"), begins: false, firstSeenAt: T1, sealedThrough: 8 },
      ]);
    });

    it("clears it on the type's other sets sealed no further, so the set sealed last holds the highest", async () => {
      await store.recordMarks({
        marks: [
          marksOf("OrderPlaced", "a"),
          marksOf("OrderPlaced", "b", OTHER_MARKS),
          marksOf("OrderPaid", "x", null),
        ],
        at: T1,
      });
      await store.recordSealed({ sets: [keyOf("OrderPlaced", "a")], through: 5 });
      await store.recordSealed({ sets: [keyOf("OrderPaid", "x")], through: 5 });
      await store.recordSealed({ sets: [keyOf("OrderPlaced", "b")], through: 5 });
      expect(await sealedOf()).toEqual(["OrderPaid:x:5", "OrderPlaced:a:null", "OrderPlaced:b:5"]);
      // Recorded late, by a walk that read the store before the other sealed.
      await store.recordSealed({ sets: [keyOf("OrderPlaced", "a")], through: 4 });
      expect(await sealedOf()).toEqual(["OrderPaid:x:5", "OrderPlaced:a:4", "OrderPlaced:b:5"]);
      // Sets of one type given together each hold it, and clear none of the others given.
      await store.recordSealed({
        sets: [keyOf("OrderPlaced", "a"), keyOf("OrderPlaced", "b")],
        through: 6,
      });
      expect(await sealedOf()).toEqual(["OrderPaid:x:5", "OrderPlaced:a:6", "OrderPlaced:b:6"]);
    });

    it("clears nothing when no set given is recorded, nor the sets of another aggregate type's type of the same name", async () => {
      await store.recordMarks({
        marks: [
          marksOf("OrderPlaced", "a"),
          marksOf("OrderPaid", "x", null),
          { ...marksOf("OrderPlaced", "c"), aggregateType: "customer" },
        ],
        at: T1,
      });
      await store.recordSealed({ sets: [keyOf("OrderPlaced", "a")], through: 5 });
      await store.recordSealed({
        sets: [{ ...keyOf("OrderPlaced", "c"), aggregateType: "customer" }],
        through: 5,
      });
      // Recorded, but as another type's set.
      await store.recordSealed({ sets: [keyOf("OrderPlaced", "x")], through: 6 });
      expect(
        (await store.marksOf()).map(
          ({ aggregateType, type, fingerprint, sealedThrough }) =>
            `${aggregateType}.${type}:${fingerprint}:${sealedThrough}`,
        ),
      ).toEqual(["customer.OrderPlaced:c:5", "order.OrderPaid:x:null", "order.OrderPlaced:a:5"]);
    });

    it("records sealed what a transaction records when it commits, shown to it before, and nothing when it rolls back", async () => {
      await store.recordMarks({
        marks: [marksOf("OrderPlaced", "a"), marksOf("OrderPlaced", "b", OTHER_MARKS)],
        at: T1,
      });
      await store.recordSealed({ sets: [keyOf("OrderPlaced", "a")], through: 5 });
      await storage.transact(async (transaction) => {
        await transaction.eventStore.recordSealed({
          sets: [keyOf("OrderPlaced", "b")],
          through: 7,
        });
        expect(await sealedOf(transaction.eventStore)).toEqual([
          "OrderPlaced:a:null",
          "OrderPlaced:b:7",
        ]);
      });
      expect(await sealedOf()).toEqual(["OrderPlaced:a:null", "OrderPlaced:b:7"]);
      await expect(
        storage.transact(async (transaction) => {
          await transaction.eventStore.recordSealed({
            sets: [keyOf("OrderPlaced", "a")],
            through: 9,
          });
          throw new Error("undone");
        }),
      ).rejects.toThrow("undone");
      expect(await sealedOf()).toEqual(["OrderPlaced:a:null", "OrderPlaced:b:7"]);
    });

    const named = (
      name: string,
      identity: string,
      role: LineageRole,
      scope = "order",
      kind = "event",
    ): LineageName => ({ kind, scope, name, identity, role });
    const lineageIn = async (target: EventStore = store) =>
      (await target.lineageNames())
        .map(
          ({ kind, scope, name, identity, role }) => `${kind}:${scope}.${name} ${identity} ${role}`,
        )
        .sort();

    it("holds no names of lineages in a new store", async () => {
      expect(await store.lineageNames()).toEqual([]);
    });

    it("records each name of a lineage with its identity and role, and reads every one back as given", async () => {
      const names = [
        named("OrderPlaced", "OrderCreated", "current"),
        named("OrderCreated", "OrderCreated", "former"),
        named("OrderNoted", "OrderCreated", "merged"),
        named("OrderVoided", "OrderVoided", "retired"),
      ];
      await store.recordLineage({ names });
      const read = await store.lineageNames();
      expect(read).toHaveLength(names.length);
      expect(read).toEqual(expect.arrayContaining(names));
    });

    it("keeps the lineages of aggregates, under no scope, and of processes, under their aggregate's identity, apart from those of events of the same names", async () => {
      await store.recordLineage({
        names: [
          named("order", "order", "former", "", "aggregate"),
          named("purchase", "order", "current", "", "aggregate"),
          named("orderPayment", "orderPayment", "former", "order", "process"),
          named("payment", "orderPayment", "current", "order", "process"),
          named("payment", "payment", "retired", "order", "event"),
        ],
      });
      expect(await lineageIn()).toEqual([
        "aggregate:.order order former",
        "aggregate:.purchase order current",
        "event:order.payment payment retired",
        "process:order.orderPayment orderPayment former",
        "process:order.payment orderPayment current",
      ]);
    });

    it("gives a name recorded again the identity and role given, adds the names not recorded yet, and removes none", async () => {
      await store.recordLineage({
        names: [
          named("OrderCreated", "OrderCreated", "current"),
          named("OrderNoted", "OrderNoted", "current"),
        ],
      });
      await store.recordLineage({
        names: [
          named("OrderPlaced", "OrderCreated", "current"),
          named("OrderCreated", "OrderCreated", "former"),
        ],
      });
      await store.recordLineage({
        names: [
          named("OrderNoted", "OrderCreated", "merged"),
          named("OrderPlaced", "OrderCreated", "retired"),
        ],
      });
      expect(await lineageIn()).toEqual([
        "event:order.OrderCreated OrderCreated former",
        "event:order.OrderNoted OrderCreated merged",
        "event:order.OrderPlaced OrderCreated retired",
      ]);
    });

    it("tells names apart by kind and scope as well, a name of the same text in another kept as it is", async () => {
      await store.recordLineage({
        names: [
          named("Placed", "Placed", "current"),
          named("Placed", "Placed", "retired", "customer"),
          named("Placed", "Started", "former", "order", "process"),
        ],
      });
      await store.recordLineage({ names: [named("Placed", "Ordered", "former")] });
      expect(await lineageIn()).toEqual([
        "event:customer.Placed Placed retired",
        "event:order.Placed Ordered former",
        "process:order.Placed Started former",
      ]);
    });

    it("records a name given twice in one call as given last", async () => {
      await store.recordLineage({
        names: [
          named("OrderPlaced", "OrderPlaced", "current"),
          named("OrderPaid", "OrderPaid", "current"),
          named("OrderPlaced", "OrderCreated", "former"),
        ],
      });
      expect(await lineageIn()).toEqual([
        "event:order.OrderPaid OrderPaid current",
        "event:order.OrderPlaced OrderCreated former",
      ]);
    });

    it("changes nothing when the same names are recorded again, alone or by two callers at once in any order", async () => {
      const names = ["a", "b", "c"].flatMap((name) => [
        named(name, "a", "former"),
        named(name, "a", "former", "customer"),
      ]);
      await Promise.all([
        store.recordLineage({ names }),
        store.recordLineage({ names: [...names].reverse() }),
      ]);
      const recorded = await lineageIn();
      expect(recorded).toHaveLength(names.length);
      await store.recordLineage({ names });
      expect(await lineageIn()).toEqual(recorded);
    });

    it("records more names in one call than one statement carries", async () => {
      const names = Array.from({ length: 45 }, (_, index) =>
        named(`OrderPlaced${String(index).padStart(2, "0")}`, "OrderPlaced00", "former"),
      );
      await store.recordLineage({ names });
      expect(await lineageIn()).toEqual(
        names.map(({ name }) => `event:order.${name} OrderPlaced00 former`),
      );
    });

    it("records nothing for no names", async () => {
      await store.recordLineage({ names: [] });
      expect(await store.lineageNames()).toEqual([]);
    });

    it("keeps each name as given when recorded, and hands out names that changing does not change the store", async () => {
      const given = named("OrderPlaced", "OrderPlaced", "current");
      await store.recordLineage({ names: [given] });
      Object.assign(given, { identity: "OrderCreated" });
      const [read] = await store.lineageNames();
      if (read === undefined) throw new Error("the name was not recorded");
      Object.assign(read, { role: "former" });
      expect(await lineageIn()).toEqual(["event:order.OrderPlaced OrderPlaced current"]);
    });

    it("records the names a transaction records when it commits, shown to it before over the stored ones, and none when it rolls back", async () => {
      await store.recordLineage({
        names: [
          named("OrderCreated", "OrderCreated", "current"),
          named("OrderPaid", "OrderPaid", "current"),
        ],
      });
      await storage.transact(async (transaction) => {
        await transaction.eventStore.recordLineage({
          names: [named("OrderPlaced", "OrderCreated", "current")],
        });
        await transaction.eventStore.recordLineage({
          names: [named("OrderCreated", "OrderCreated", "former")],
        });
        expect(await lineageIn(transaction.eventStore)).toEqual([
          "event:order.OrderCreated OrderCreated former",
          "event:order.OrderPaid OrderPaid current",
          "event:order.OrderPlaced OrderCreated current",
        ]);
      });
      const committed = [
        "event:order.OrderCreated OrderCreated former",
        "event:order.OrderPaid OrderPaid current",
        "event:order.OrderPlaced OrderCreated current",
      ];
      expect(await lineageIn()).toEqual(committed);
      await expect(
        storage.transact(async (transaction) => {
          await transaction.eventStore.recordLineage({
            names: [
              named("OrderPaid", "OrderPaid", "retired"),
              named("OrderShipped", "OrderShipped", "current"),
            ],
          });
          throw new Error("undone");
        }),
      ).rejects.toThrow("undone");
      expect(await lineageIn()).toEqual(committed);
    });

    it("refuses to record names behind the tenant's fence, keeping those recorded, and reads them on", async () => {
      await store.recordLineage({ names: [named("OrderPlaced", "OrderPlaced", "current")] });
      await storage.fence.set({ state: "frozen", tenant: "acme", since: T1 });
      for (const recording of [
        () => store.recordLineage({ names: [named("OrderPlaced", "OrderCreated", "former")] }),
        () =>
          storage.transact((transaction) =>
            transaction.eventStore.recordLineage({
              names: [named("OrderPaid", "OrderPaid", "current")],
            }),
          ),
      ]) {
        await expect(recording()).rejects.toMatchObject({ code: "TENANT_FROZEN", tenant: "acme" });
      }
      expect(await lineageIn()).toEqual(["event:order.OrderPlaced OrderPlaced current"]);
    });
  });
};
