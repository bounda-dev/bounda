import { beforeEach, describe, expect, it } from "vitest";
import type { StoredEvent } from "../../contracts/event.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { applyToRestrictedPersons } from "../../kernel/personal-data/restricted-persons.ts";
import { type FieldsRecord, fieldBuilder as f } from "../../modules/view.ts";
import type { Adapter, ReadModelStorage } from "../adapter.ts";
import type { RestrictedPersonsStore } from "../storage/restricted-persons.ts";
import { RETAINED_KEY_PREFIX, storedFields } from "../storage/sealed-fields.ts";
import type { AdapterContractArgs } from "./read-model-transaction.contract.ts";

/**
 * A row of the read model the contract restricts: an order, its customer the person it is about,
 * and a note of theirs in the `profile` category.
 */
export interface RestrictedRow {
  readonly orderId: string;
  readonly customerId: string;
  readonly note?: string;
  /**
   * The key the runtime wrote `note` under, as stored beside it.
   */
  readonly note__key?: string;
  readonly total: number;
}

/**
 * Field definitions matching `RestrictedRow`, as the runtime hands them to the adapter: `note`
 * stored sealed, with its key field beside it.
 */
export const restrictedFields: FieldsRecord = storedFields({
  readModel: "orders",
  fields: {
    orderId: f.string().primaryKey(),
    customerId: f.string().index().person(),
    note: f.string().optional().personal({ category: "profile" }),
    total: f.number(),
  },
});

const KEPT = `${RETAINED_KEY_PREFIX}f-kept`;

export interface RestrictedReadsContractFunction {
  (args: AdapterContractArgs): void;
}

const SUBSCRIBER = "restrictions:orders";

/**
 * What every adapter's read models must do with the copy of who is restricted kept beside them:
 * leave out of the reads a query makes the rows of the persons it names, in the statement, so a
 * page and a count leave them out first, as each view says. Call it inside a `describe` of the
 * adapter's test file with a factory that returns a fresh adapter.
 */
export const restrictedReadsContract: RestrictedReadsContractFunction = ({
  create,
  concurrent = true,
}) => {
  describe("restricted reads contract", () => {
    let adapter: Adapter;
    let orders: ReadModelStorage<RestrictedRow>;
    let ids: ReadModelStorage<{ readonly customerId: string; readonly total: number }>;
    let plain: ReadModelStorage<{ readonly sku: string; readonly customerId: string }>;

    const write = (work: (store: RestrictedPersonsStore) => Promise<void>) =>
      orders.transact({
        subscriber: SUBSCRIBER,
        wait: true,
        work: ({ restrictedPersons }) => work(restrictedPersons),
      });

    beforeEach(async () => {
      adapter = await create();
      orders = await adapter.createReadModel<RestrictedRow>({
        name: "orders",
        fields: restrictedFields,
        logger: silentLogger,
      });
      ids = await adapter.createReadModel({
        name: "customerIds",
        fields: { customerId: f.string().primaryKey().person(), total: f.number() },
        logger: silentLogger,
      });
      plain = await adapter.createReadModel({
        name: "skus",
        fields: { sku: f.string().primaryKey(), customerId: f.string() },
        logger: silentLogger,
      });
      await plain.table.upsert({ sku: "s-1", customerId: "ana" });
      for (const [orderId, customerId] of [
        ["o-1", "ana"],
        ["o-2", "bo"],
        ["o-3", "cy"],
        ["o-4", "dan"],
        ["o-5", "ana"],
      ] as const) {
        await orders.table.upsert({
          orderId,
          customerId,
          note: `${customerId} note`,
          note__key: "f-1",
          total: 1,
        });
      }
      for (const customerId of ["ana", "bo", "cy", "dan"]) {
        await ids.table.upsert({ customerId, total: 1 });
      }
    });

    const found = async (table: ReadModelStorage<RestrictedRow>["table"]) =>
      (await table.findMany({ orderBy: { field: "orderId", direction: "asc" } })).map(
        (row) => row.orderId,
      );

    it("reads every row while nobody is restricted", async () => {
      expect(await found(orders.restricted.unrestricted)).toEqual([
        "o-1",
        "o-2",
        "o-3",
        "o-4",
        "o-5",
      ]);
      expect(await orders.restricted.among(["ana", "bo"], "unrestricted")).toEqual(new Set());
    });

    it("leaves out a person restricted as a whole, or in a category of the read model, and a row a forgetting kept unless the view reads it", async () => {
      await write(async (store) => {
        await store.request("ana", [{ ground: "legal-claims", categories: null }]);
        await store.request("bo", [{ ground: "objection-pending", categories: ["marketing"] }]);
        await store.request("cy", [{ ground: "accuracy-contested", categories: ["profile"] }]);
      });
      await orders.table.update({ orderId: "o-4" }, { note__key: KEPT });
      const { unrestricted, retained } = orders.restricted;
      expect(await found(unrestricted)).toEqual(["o-2"]);
      expect(await unrestricted.count()).toBe(1);
      expect(await unrestricted.count({ customerId: "ana" })).toBe(0);
      expect(await unrestricted.findOne({ orderId: "o-1" })).toBeNull();
      expect(await unrestricted.findOne({ orderId: "o-2" })).toMatchObject({ customerId: "bo" });
      expect(
        (
          await unrestricted.findMany({
            orderBy: { field: "orderId", direction: "desc" },
            limit: 1,
          })
        ).map((row) => row.orderId),
      ).toEqual(["o-2"]);
      expect(await found(retained)).toEqual(["o-2", "o-4"]);
      expect(await retained.count()).toBe(2);
      expect(await found(orders.table)).toEqual(["o-1", "o-2", "o-3", "o-4", "o-5"]);
      expect(
        await orders.restricted.among(["ana", "bo", "cy", "dan", "eve"], "unrestricted"),
      ).toEqual(new Set(["ana", "cy"]));
      expect(await orders.restricted.among(["dan", "cy", "ana"], "retained")).toEqual(
        new Set(["ana", "cy"]),
      );
      expect(await orders.restricted.among(["ana"], "all")).toEqual(new Set());
      expect(await orders.restricted.among([], "unrestricted")).toEqual(new Set());
    });

    it("leaves out only the rows whose key field names a key a forgetting kept, not those of the person written under a key given after, nor those without a value", async () => {
      await orders.table.upsert({ orderId: "o-6", customerId: "dan", total: 1 });
      await orders.table.update({ orderId: "o-4" }, { note__key: KEPT });
      const { unrestricted, retained } = orders.restricted;
      expect(await found(unrestricted)).toEqual(["o-1", "o-2", "o-3", "o-5", "o-6"]);
      expect(await unrestricted.count({ customerId: "dan" })).toBe(1);
      expect(await found(retained)).toEqual(["o-1", "o-2", "o-3", "o-4", "o-5", "o-6"]);
      expect(await orders.restricted.among(["dan"], "unrestricted")).toEqual(new Set());
    });

    it("takes the index of a kept value for none of several, as `ne` asks while a reseal moves the table", async () => {
      const people = await adapter.createReadModel<Record<string, unknown>>({
        name: "people",
        fields: storedFields({
          readModel: "people",
          fields: {
            personId: f.string().primaryKey().person(),
            email: f.string().optional().index().personal({ category: "profile" }),
            phone: f.string().optional().personal({ category: "marketing" }),
          },
        }),
        logger: silentLogger,
      });
      const inForce = { phone: "sealed", phone__key: "f-1" };
      await people.table.upsert({
        ...inForce,
        personId: "ana",
        email: "sealed",
        email__key: KEPT,
        email__index: "i-1",
      });
      await people.table.upsert({
        ...inForce,
        personId: "bo",
        email: "sealed",
        email__key: "f-1",
        email__index: "i-1",
      });
      await people.table.upsert({ ...inForce, personId: "cy" });
      const other = async (table: typeof people.table) =>
        (
          await table.findMany({
            where: { email__index: { nin: ["i-1", "i-2"] } } as never,
            orderBy: { field: "personId", direction: "asc" },
          })
        ).map((row) => row.personId);
      expect(await other(people.restricted.unrestricted)).toEqual(["ana", "cy"]);
      expect(await other(people.restricted.retained)).toEqual(["cy"]);
    });

    it("leaves out of a read model without personal fields only the persons restricted as a whole", async () => {
      await write(async (store) => {
        await store.request("ana", [{ ground: "legal-claims", categories: null }]);
        await store.request("bo", [{ ground: "objection-pending", categories: ["profile"] }]);
      });
      const rows = await ids.restricted.unrestricted.findMany({
        orderBy: { field: "customerId", direction: "asc" },
      });
      expect(rows.map((row) => row.customerId)).toEqual(["bo", "cy", "dan"]);
      expect(await ids.restricted.among(["ana", "bo", "cy"], "unrestricted")).toEqual(
        new Set(["ana"]),
      );
    });

    it("replaces what a person asked to restrict, and leaves writes to the table", async () => {
      await write(async (store) => {
        await store.request("ana", [
          { ground: "legal-claims", categories: null },
          { ground: "objection-pending", categories: ["profile"] },
        ]);
      });
      expect(await orders.restricted.among(["ana"], "retained")).toEqual(new Set(["ana"]));
      await write((store) => store.request("ana", []));
      expect(await orders.restricted.among(["ana"], "unrestricted")).toEqual(new Set());
      await write((store) => store.request("ana", [{ ground: "legal-claims", categories: null }]));
      await orders.restricted.unrestricted.upsert({ orderId: "o-6", customerId: "ana", total: 2 });
      await orders.restricted.unrestricted.update({ orderId: "o-6" }, { total: 3 });
      expect(await orders.table.findOne({ orderId: "o-6" })).toMatchObject({ total: 3 });
      await orders.restricted.unrestricted.delete({ orderId: "o-6" });
      expect(await orders.table.findOne({ orderId: "o-6" })).toBeNull();
    });

    it("replaces only that person's requests", async () => {
      await write(async (store) => {
        await store.request("bo", [{ ground: "legal-claims", categories: ["profile"] }]);
        await store.request("cy", [{ ground: "legal-claims", categories: ["profile"] }]);
      });
      await write((store) => store.request("bo", []));
      expect(await orders.restricted.among(["ana", "bo", "cy", "dan"], "unrestricted")).toEqual(
        new Set(["cy"]),
      );
    });

    it("leaves nobody out of a read model whose rows are no one's", async () => {
      await write((store) => store.request("ana", [{ ground: "legal-claims", categories: null }]));
      expect(await plain.restricted.among(["ana"], "unrestricted")).toEqual(new Set());
      expect(await plain.restricted.unrestricted.count()).toBe(1);
    });

    it("forgets every person and position once cleared, and rolls the clearing back with its transaction", async () => {
      await write(async (store) => {
        await store.request("ana", [{ ground: "legal-claims", categories: null }]);
        await store.request("bo", [{ ground: "legal-claims", categories: ["profile"] }]);
        await store.advance("ana", 9);
      });
      await expect(
        write(async (store) => {
          await store.clear();
          throw new Error("boom");
        }),
      ).rejects.toThrow("boom");
      expect(await orders.restricted.among(["ana", "bo"], "unrestricted")).toEqual(
        new Set(["ana", "bo"]),
      );
      await write((store) => store.clear());
      expect(await orders.restricted.among(["ana", "bo", "cy"], "unrestricted")).toEqual(new Set());
      expect(
        (await adapter.inspect())
          .filter(({ store }) => store === "restrictedPersons" || store === "restrictedPositions")
          .flatMap(({ rows }) => rows),
      ).toEqual([]);
      expect(await found(orders.restricted.unrestricted)).toEqual([
        "o-1",
        "o-2",
        "o-3",
        "o-4",
        "o-5",
      ]);
      // A stream read again from the start moves the person from its first event.
      const moved: boolean[] = [];
      await write(async (store) => {
        moved.push(await store.advance("ana", 1));
      });
      expect(moved).toEqual([true]);
    });

    it("moves each person only forward, and rolls the move back with its transaction", async () => {
      const moved: boolean[] = [];
      const advance = (person: string, position: number) =>
        write(async (store) => {
          moved.push(await store.advance(person, position));
        });
      await advance("ana", 3);
      await advance("ana", 2);
      await advance("ana", 3);
      await advance("bo", 1);
      await advance("ana", 4);
      expect(moved).toEqual([true, false, true, true, true]);
      await expect(
        write(async (store) => {
          await store.advance("ana", 9);
          throw new Error("boom");
        }),
      ).rejects.toThrow("boom");
      await advance("ana", 5);
      expect(moved.at(-1)).toBe(true);
    });

    it.skipIf(!concurrent)(
      "leaves an older event out when a transaction beside it moved the person to a newer one",
      async () => {
        let release = (): void => {};
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        let entered = (): void => {};
        const newer = new Promise<void>((resolve) => {
          entered = resolve;
        });
        const moved: string[] = [];
        const first = orders.transact({
          subscriber: "restrictions:first",
          wait: true,
          work: async ({ restrictedPersons }) => {
            moved.push(`7 ${await restrictedPersons.advance("ana", 7)}`);
            entered();
            await held;
          },
        });
        await newer;
        const second = orders.transact({
          subscriber: "restrictions:second",
          wait: true,
          work: async ({ restrictedPersons }) => {
            moved.push(`6 ${await restrictedPersons.advance("ana", 6)}`);
          },
        });
        await new Promise<void>((resolve) => setTimeout(resolve, 50));
        release();
        await Promise.all([first, second]);
        expect(moved).toEqual(["7 true", "6 false"]);
        await write(async (store) => {
          moved.push(`8 ${await store.advance("ana", 8)}`);
        });
        expect(moved.at(-1)).toBe("8 true");
      },
    );

    it("never takes back a later change when the stream is read again from the start, as a subscriber under a new name does", async () => {
      const event = (position: number, type: string, payload: object): StoredEvent => ({
        id: `e-${position}`,
        aggregateType: "bounda",
        aggregateId: "ana",
        version: position,
        position,
        type,
        payload: { personId: "ana", ...payload },
        person: "ana",
        timestamp: "2026-01-01T00:00:00.000Z",
        metadata: {
          correlationId: "c",
          causationId: "c",
          depth: 0,
          schemaVersion: 1,
          system: true,
        },
      });
      const whole = [
        { ground: "legal-claims", categories: null, since: "2026-01-01T00:00:00.000Z" },
      ];
      const history = [
        event(1, "ProcessingRestricted", { restrictions: whole }),
        event(2, "ProcessingRestrictionLifted", { restrictions: [] }),
        event(3, "ProcessingRestricted", { restrictions: whole }),
        event(4, "ProcessingRestricted", { restrictions: whole }),
      ];
      const play = async (events: readonly StoredEvent[], check: () => Promise<void>) => {
        for (const played of events) {
          await write((store) => applyToRestrictedPersons(store, played));
          await check();
        }
      };
      await play([{ ...history[0], aggregateType: "order" } as StoredEvent], async () => {
        expect(await orders.restricted.among(["ana"], "unrestricted")).toEqual(new Set());
      });
      await play(history, async () => {});
      const hidden = async () => {
        expect(await orders.restricted.among(["ana"], "unrestricted")).toEqual(new Set(["ana"]));
        expect(await found(orders.restricted.unrestricted)).toEqual(["o-2", "o-3", "o-4"]);
        expect(await found(orders.restricted.retained)).toEqual(["o-2", "o-3", "o-4"]);
      };
      await hidden();
      await play(history, hidden);
      await write((store) =>
        applyToRestrictedPersons(
          store,
          event(5, "ProcessingRestrictionLifted", { restrictions: [] }),
        ),
      );
      expect(await found(orders.restricted.retained)).toEqual(["o-1", "o-2", "o-3", "o-4", "o-5"]);
      expect(await found(orders.restricted.unrestricted)).toEqual([
        "o-1",
        "o-2",
        "o-3",
        "o-4",
        "o-5",
      ]);
    });

    it("rolls back with the transaction that wrote it", async () => {
      await expect(
        write(async (store) => {
          await store.request("ana", [{ ground: "legal-claims", categories: null }]);
          throw new Error("boom");
        }),
      ).rejects.toThrow("boom");
      expect(await orders.restricted.among(["ana"], "unrestricted")).toEqual(new Set());
    });

    it("tells apart more persons than a statement binds at once", async () => {
      const persons = Array.from({ length: 1_203 }, (_, index) => `p-${index}`);
      await write(async (store) => {
        for (const person of persons.filter((_, index) => index % 400 === 0)) {
          await store.request(person, [{ ground: "legal-claims", categories: null }]);
        }
      });
      expect(await orders.restricted.among(persons, "unrestricted")).toEqual(
        new Set(["p-0", "p-400", "p-800", "p-1200"]),
      );
    });
  });
};
