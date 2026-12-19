import { beforeEach, describe, expect, it } from "vitest";
import { DeadLetterSettledError } from "../../contracts/errors.ts";
import type { Storage } from "../adapter.ts";
import type {
  DeadLetterStore,
  NewDeadLetter,
  StoredDeadLetter,
} from "../storage/dead-letter-store.ts";
import type { KeyedPerson } from "../storage/personal-key-store.ts";
import { testKeyedPerson as held, testSealedValue as sealed } from "./fixtures.ts";

// When a test resolves a letter.
const resolvedAt = new Date("2026-01-03T00:00:00.000Z");

export interface DeadLetterStoreContractArgs {
  /**
   * A fresh, empty storage: its dead letters, and its persons, whose restrictions `purge` and
   * `removeHeld` check.
   */
  readonly create: () => Promise<Pick<Storage, "deadLetterStore" | "persons">>;
}

export interface DeadLetterStoreContractFunction {
  (args: DeadLetterStoreContractArgs): void;
}

const letter = (id: string, overrides: Partial<NewDeadLetter> = {}): NewDeadLetter => ({
  id,
  kind: "policy",
  handler: "order.notifyOnOrderPlaced",
  eventId: `evt-${id}`,
  eventType: "OrderPlaced",
  aggregateType: "order",
  aggregateId: "1",
  person: null,
  errorType: "retriable_exhausted",
  errorName: "Error",
  errorMessage: "timeout",
  attempts: 3,
  firstFailedAt: "2026-01-01T00:00:00.000Z",
  lastFailedAt: "2026-01-01T00:05:00.000Z",
  ...overrides,
});

/**
 * The behaviour every dead-letter store must exhibit.
 */
export const deadLetterStoreContract: DeadLetterStoreContractFunction = ({ create }) => {
  describe("dead letter store contract", () => {
    let store: DeadLetterStore;
    let persons: Storage["persons"];

    beforeEach(async () => {
      ({ deadLetterStore: store, persons } = await create());
    });

    const restrict = (person: string, categories: readonly string[] | null = null) =>
      persons.restrict(person, {
        ground: "legal-claims",
        categories,
        since: resolvedAt,
        by: "r-1",
      });

    it("adds letters as failed and reads them back", async () => {
      const added = await store.add(letter("a", { errorStack: "Error: timeout\n  at x" }));
      expect(added).toEqual({
        ...letter("a"),
        status: "failed",
        errorStack: "Error: timeout\n  at x",
      });
      expect(await store.get("a")).toEqual(added);
      expect(await store.get("missing")).toBeNull();
    });

    it("keeps the error's name, its code when it has one, and the person the work names", async () => {
      await store.add(letter("coded", { errorCode: "VALIDATION_FAILED", person: "c-1" }));
      await store.add(letter("plain"));
      expect(await store.get("coded")).toMatchObject({
        errorName: "Error",
        errorCode: "VALIDATION_FAILED",
        person: "c-1",
      });
      expect(await store.get("plain")).toMatchObject({ errorName: "Error", person: null });
      expect(await store.get("plain")).not.toHaveProperty("errorCode");
    });

    it("keeps sealed error text as it is, next to text in the clear", async () => {
      const message = sealed("c-1", "1");
      const stack = { $personal: { ...message.$personal, data: "stack" } };
      await store.add(
        letter("sealed", { person: "c-1", errorMessage: message, errorStack: stack }),
      );
      await store.add(
        letter("clear", { errorMessage: '{"$personal":"looks sealed"}', errorStack: "[]" }),
      );
      expect(await store.get("sealed")).toMatchObject({ errorMessage: message, errorStack: stack });
      expect(await store.get("clear")).toMatchObject({
        errorMessage: '{"$personal":"looks sealed"}',
        errorStack: "[]",
      });
      expect((await store.list()).map(({ id, errorMessage }) => [id, errorMessage])).toEqual([
        ["clear", '{"$personal":"looks sealed"}'],
        ["sealed", message],
      ]);
    });

    it("keeps the payload of a dropped command and has none for the others", async () => {
      const payload = { orderId: "o-1", items: [{ sku: "a", quantity: 2 }], note: null };
      await store.add(
        letter("cmd", {
          kind: "scheduled",
          handler: "PlaceOrder",
          eventType: "PlaceOrder",
          payload,
        }),
      );
      await store.add(letter("evt"));
      expect((await store.get("cmd"))?.payload).toEqual(payload);
      expect(await store.get("evt")).not.toHaveProperty("payload");
      expect((await store.list({ kind: "scheduled" }))[0]?.payload).toEqual(payload);
    });

    it("keeps the schema version of a dropped command's payload and when it was scheduled, and none for a letter without them", async () => {
      await store.add(
        letter("cmd", {
          kind: "scheduled",
          handler: "PlaceOrder",
          eventType: "PlaceOrder",
          payload: { orderId: "o-1" },
          schemaVersion: 3,
          scheduledAt: "2026-01-01T00:00:00.000Z",
        }),
      );
      await store.add(
        letter("earlier", {
          kind: "scheduled",
          handler: "PlaceOrder",
          payload: { orderId: "o-2" },
        }),
      );
      expect(await store.get("cmd")).toMatchObject({
        schemaVersion: 3,
        scheduledAt: "2026-01-01T00:00:00.000Z",
      });
      expect((await store.list({ kind: "scheduled" })).map(({ id }) => id)).toEqual([
        "cmd",
        "earlier",
      ]);
      expect((await store.list({ kind: "scheduled" }))[0]).toMatchObject({ schemaVersion: 3 });
      expect(await store.get("earlier")).not.toHaveProperty("schemaVersion");
      expect(await store.get("earlier")).not.toHaveProperty("scheduledAt");
    });

    it("hands out payloads as JSON keeps them, which changing does not change the store", async () => {
      await store.add(
        letter("cmd", {
          kind: "scheduled",
          payload: { at: new Date("2026-01-01T00:00:00.000Z"), lines: ["a"] },
        }),
      );
      const fetched = await store.get("cmd");
      if (fetched === null) throw new Error("the letter was not added");
      expect(fetched.payload).toEqual({ at: "2026-01-01T00:00:00.000Z", lines: ["a"] });
      (fetched.payload as { lines: string[] }).lines.push("b");
      const [listed] = await store.list();
      expect(listed?.payload).toEqual({ at: "2026-01-01T00:00:00.000Z", lines: ["a"] });
    });

    it("keeps a payload that is a bare boolean", async () => {
      await store.add(letter("bool", { kind: "scheduled", payload: true }));
      expect((await store.get("bool"))?.payload).toBe(true);
    });

    it("lists the oldest failure first, then by id, whatever the order they were added in", async () => {
      await store.add(letter("b", { firstFailedAt: "2026-01-02T00:00:00.000Z" }));
      await store.add(letter("\u{1F600}", { firstFailedAt: "2026-01-02T00:00:00.000Z" }));
      await store.add(letter("c", { firstFailedAt: "2026-01-01T00:00:00.000Z" }));
      await store.add(letter("！", { firstFailedAt: "2026-01-02T00:00:00.000Z" }));
      await store.add(letter("a", { firstFailedAt: "2026-01-02T00:00:00.000Z" }));
      expect((await store.list()).map(({ id }) => id)).toEqual(["c", "a", "b", "！", "\u{1F600}"]);
      expect((await store.list({ limit: 1 })).map(({ id }) => id)).toEqual(["c"]);
    });

    it("scans every letter by id, by code point, whatever its status, a page at a time", async () => {
      for (const [index, id] of ["b", "\u{1F600}", "a", "！", "B"].entries()) {
        await store.add(letter(id, { firstFailedAt: `2026-01-0${5 - index}T00:00:00.000Z` }));
      }
      await store.updateStatus("a", "retried", resolvedAt);
      const idsOf = (page: readonly StoredDeadLetter[]) => page.map(({ id }) => id);
      expect(idsOf(await store.scan({ limit: 10 }))).toEqual(["B", "a", "b", "！", "\u{1F600}"]);
      expect(idsOf(await store.scan({ limit: 2 }))).toEqual(["B", "a"]);
      expect(idsOf(await store.scan({ after: "a", limit: 2 }))).toEqual(["b", "！"]);
      expect(idsOf(await store.scan({ after: "！", limit: 2 }))).toEqual(["\u{1F600}"]);
      expect(await store.scan({ after: "\u{1F600}", limit: 2 })).toEqual([]);
      expect((await store.scan({ after: "B", limit: 1 }))[0]).toEqual(await store.get("a"));
    });

    it("is idempotent on id", async () => {
      await store.add(letter("a"));
      await store.add(letter("a", { attempts: 99 }));
      expect(await store.list()).toHaveLength(1);
      expect((await store.get("a"))?.attempts).toBe(3);
    });

    it("lists and counts with filters and paging", async () => {
      await store.add(letter("a"));
      await store.add(letter("b", { kind: "process", handler: "order.orderPayment" }));
      await store.add(letter("c", { handler: "order.archiveOnOrderPaid" }));
      await store.updateStatus("c", "retried", resolvedAt);

      expect((await store.list()).map((entry) => entry.id).sort()).toEqual(["a", "b", "c"]);
      expect((await store.list({ kind: "process" })).map((entry) => entry.id)).toEqual(["b"]);
      expect(
        (await store.list({ handler: "order.notifyOnOrderPlaced" })).map((entry) => entry.id),
      ).toEqual(["a"]);
      expect((await store.list({ status: "failed" })).map((entry) => entry.id).sort()).toEqual([
        "a",
        "b",
      ]);
      expect(await store.count()).toBe(3);
      expect(await store.count({ status: "retried" })).toBe(1);
      const page = await store.list({ limit: 1, offset: 1 });
      expect(page).toHaveLength(1);
      expect(await store.list({ offset: 2 })).toHaveLength(1);
      expect(await store.list({ limit: 2 })).toHaveLength(2);
    });

    it("finds the failed letters of a person's work by the error's code, in the order of list", async () => {
      const refused = (id: string, person: string | null, at = "2026-01-01T00:00:00.000Z") =>
        letter(id, { person, errorCode: "PROCESSING_RESTRICTED", firstFailedAt: at });
      await store.add(refused("b", "c-1", "2026-01-02T00:00:00.000Z"));
      await store.add(refused("a", "c-1", "2026-01-02T00:00:00.000Z"));
      await store.add(refused("c", "c-1"));
      await store.add(refused("settled", "c-1"));
      await store.add(refused("other", "c-2"));
      await store.add(refused("nobody", null));
      await store.add(letter("coded", { person: "c-1", errorCode: "VALIDATION_FAILED" }));
      await store.add(letter("plain", { person: "c-1" }));
      await store.updateStatus("settled", "retried", resolvedAt);
      const found = await store.listFailed({ person: "c-1", errorCode: "PROCESSING_RESTRICTED" });
      expect(found.map(({ id }) => id)).toEqual(["c", "a", "b"]);
      expect(found[0]).toEqual({ ...refused("c", "c-1"), status: "failed" });
      expect(await store.listFailed({ person: "c-3", errorCode: "PROCESSING_RESTRICTED" })).toEqual(
        [],
      );
    });

    it("rejects a status update for a letter it does not hold", async () => {
      const settled = await store
        .updateStatus("missing", "retried", resolvedAt)
        .catch((error: unknown) => error);
      expect(settled).toBeInstanceOf(DeadLetterSettledError);
      expect(settled).toMatchObject({ code: "DEAD_LETTER_SETTLED", id: "missing" });
      expect(await store.get("missing")).toBeNull();
    });

    it("changes a letter's status only while it is failed, and keeps the first change", async () => {
      await store.add(letter("a"));
      await store.add(letter("b"));
      await store.updateStatus("a", "retried", resolvedAt);
      await store.updateStatus("b", "discarded", resolvedAt);

      await expect(store.updateStatus("a", "discarded", resolvedAt)).rejects.toBeInstanceOf(
        DeadLetterSettledError,
      );
      await expect(store.updateStatus("a", "retried", resolvedAt)).rejects.toBeInstanceOf(
        DeadLetterSettledError,
      );
      await expect(
        store.updateStatus("b", "retried", new Date("2026-02-01T00:00:00.000Z")),
      ).rejects.toBeInstanceOf(DeadLetterSettledError);
      expect(await store.get("a")).toMatchObject({
        status: "retried",
        resolvedAt: resolvedAt.toISOString(),
      });
      expect(await store.get("b")).toMatchObject({
        status: "discarded",
        resolvedAt: resolvedAt.toISOString(),
      });
    });

    it("has no resolution time for a letter still failed", async () => {
      await store.add(letter("a"));
      expect(await store.get("a")).not.toHaveProperty("resolvedAt");
      expect(await store.firstResolvedAt()).toBeNull();
      expect(await store.purge({ resolvedBy: new Date("2100-01-01"), limit: 10 })).toBe(0);
      expect(await store.get("a")).not.toBeNull();
    });

    it("purges the resolved letters up to a time, earliest first, never a failed one", async () => {
      const at = (day: number) => new Date(Date.UTC(2026, 0, day));
      await store.add(letter("failed"));
      for (const id of ["late", "b", "a", "first"]) await store.add(letter(id));
      await store.updateStatus("late", "retried", at(9));
      await store.updateStatus("b", "discarded", at(5));
      await store.updateStatus("a", "retried", at(5));
      await store.updateStatus("first", "discarded", at(2));
      expect(await store.firstResolvedAt()).toEqual(at(2));

      expect(await store.purge({ resolvedBy: at(5), limit: 2 })).toBe(2);
      expect((await store.list()).map(({ id }) => id).sort()).toEqual(["b", "failed", "late"]);
      expect(await store.firstResolvedAt()).toEqual(at(5));
      expect(await store.purge({ resolvedBy: at(4), limit: 10 })).toBe(0);
      expect(await store.purge({ resolvedBy: at(5), limit: 10 })).toBe(1);
      expect((await store.list()).map(({ id }) => id).sort()).toEqual(["failed", "late"]);
      expect(await store.firstResolvedAt()).toEqual(at(9));
      expect(await store.purge({ resolvedBy: at(30), limit: 10 })).toBe(1);
      expect(await store.firstResolvedAt()).toBeNull();
      expect((await store.list()).map(({ id }) => id)).toEqual(["failed"]);
    });

    // Letters resolved a day apart, each naming c-1 in another place.
    const naming = async () => {
      const at = (day: number) => new Date(Date.UTC(2026, 0, day));
      await store.add(letter("free", { person: "c-2" }));
      await store.add(letter("person", { person: "c-1" }));
      await store.add(letter("state", { statePerson: "c-1" }));
      await store.add(letter("read", { readPersons: ["c-3", "c-1"] }));
      await store.add(letter("keyed", { kind: "scheduled", persons: [held("c-1", "k1")] }));
      await store.add(letter("failed", { person: "c-1" }));
      for (const [day, id] of ["person", "state", "read", "keyed", "free"].entries()) {
        await store.updateStatus(id, "retried", at(day + 1));
      }
      return at;
    };

    it("purges no resolved letter that names a person with a restriction, wherever it names them", async () => {
      const at = await naming();
      await restrict("c-1");
      expect(await store.firstResolvedAt()).toEqual(at(5));
      expect(await store.firstHeldAt()).toEqual(at(1));
      expect(await store.purge({ resolvedBy: at(30), limit: 10 })).toBe(1);
      expect((await store.list()).map(({ id }) => id).sort()).toEqual([
        "failed",
        "keyed",
        "person",
        "read",
        "state",
      ]);
      expect(await store.firstResolvedAt()).toBeNull();
      await persons.unrestrict("c-1", await persons.restrictions("c-1"));
      expect(await store.firstHeldAt()).toBeNull();
      expect(await store.firstResolvedAt()).toEqual(at(1));
      expect(await store.purge({ resolvedBy: at(30), limit: 10 })).toBe(4);
      expect((await store.list()).map(({ id }) => id)).toEqual(["failed"]);
    });

    it("holds a letter for a restriction of the person on one category too", async () => {
      await store.add(letter("a", { person: "c-1" }));
      await store.updateStatus("a", "discarded", resolvedAt);
      await restrict("c-1", ["health"]);
      expect(await store.purge({ resolvedBy: resolvedAt, limit: 10 })).toBe(0);
      expect(await store.firstHeldAt()).toEqual(resolvedAt);
    });

    it("lists the resolved letters a restriction holds, by id, a page after another", async () => {
      const at = await naming();
      await restrict("c-1");
      const ids = async (args: { resolvedBy: Date; after?: string; limit: number }) =>
        (await store.listHeld(args)).map(({ id }) => id);
      expect(await ids({ resolvedBy: at(30), limit: 10 })).toEqual([
        "keyed",
        "person",
        "read",
        "state",
      ]);
      expect(await ids({ resolvedBy: at(30), limit: 2 })).toEqual(["keyed", "person"]);
      expect(await ids({ resolvedBy: at(30), after: "person", limit: 10 })).toEqual([
        "read",
        "state",
      ]);
      expect(await ids({ resolvedBy: at(2), limit: 10 })).toEqual(["person", "state"]);
      expect(await store.listHeld({ resolvedBy: at(1), limit: 1 })).toEqual([
        await store.get("person"),
      ]);
    });

    it("removes a held letter only while it is as read and none it is told of has a restriction", async () => {
      await naming();
      await restrict("c-1");
      const read = async (id: string) => {
        const found = await store.get(id);
        if (found === null) throw new Error(`no letter ${id}`);
        return found;
      };
      const person = await read("person");
      await restrict("c-4");
      expect(await store.removeHeld(person, ["c-5", "c-4"])).toBe(false);
      expect(await store.removeHeld(person, ["c-5"])).toBe(true);
      expect(await store.removeHeld(person, [])).toBe(false);
      expect(await store.get("person")).toBeNull();

      const state = await read("state");
      expect(await store.removeHeld({ ...state, resolvedAt: resolvedAt.toISOString() }, [])).toBe(
        false,
      );
      expect(await store.removeHeld({ ...state, errorMessage: "other" }, [])).toBe(false);
      expect(await store.removeHeld({ ...state, persons: [held("c-1", "k1")] }, [])).toBe(false);
      expect(await store.removeHeld(state, [])).toBe(true);

      const keyed = await read("keyed");
      expect(await store.removeHeld({ ...keyed, persons: [] }, [])).toBe(false);
      expect(await store.removeHeld(keyed, [])).toBe(true);

      await store.add(letter("sealed", { person: "c-1", errorMessage: sealed("c-1", "k1") }));
      await store.updateStatus("sealed", "retried", resolvedAt);
      const resealed = await read("sealed");
      await store.reseal("sealed", { person: "c-1", errorMessage: sealed("c-1", "k2") });
      expect(await store.removeHeld(resealed, [])).toBe(false);
      expect(await store.removeHeld(await read("sealed"), [])).toBe(true);

      const failed = await read("failed");
      expect(await store.removeHeld(failed, [])).toBe(false);
      expect(await store.get("failed")).not.toBeNull();
    });

    it("counts the failed letters of each handler, by kind then handler", async () => {
      expect(await store.failedByHandler()).toEqual([]);
      await store.add(letter("a", { handler: "order.b" }));
      await store.add(letter("b", { handler: "order.b" }));
      await store.add(letter("c", { handler: "order.a" }));
      await store.add(letter("d", { kind: "scheduled", handler: "PlaceOrder" }));
      await store.add(letter("e", { kind: "recipient", handler: "order.b" }));
      await store.add(letter("resolved", { handler: "order.c" }));
      await store.updateStatus("resolved", "retried", resolvedAt);
      expect(await store.failedByHandler()).toEqual([
        { kind: "policy", handler: "order.a", count: 1 },
        { kind: "policy", handler: "order.b", count: 2 },
        { kind: "recipient", handler: "order.b", count: 1 },
        { kind: "scheduled", handler: "PlaceOrder", count: 1 },
      ]);
    });

    it("clears every letter, or every one but those of an event", async () => {
      await store.add(letter("a"));
      await store.add(letter("b", { eventId: "kept" }));
      await store.add(letter("c", { eventId: "kept" }));
      await store.updateStatus("c", "retried", resolvedAt);
      await store.add(letter("d"));
      await store.updateStatus("d", "discarded", resolvedAt);
      await store.clear("kept");
      expect((await store.list()).map(({ id }) => id).sort()).toEqual(["b", "c"]);
      await store.clear();
      expect(await store.list()).toEqual([]);
    });

    it("lets one of two concurrent status changes through", async () => {
      await store.add(letter("a"));
      const outcomes = await Promise.allSettled([
        store.updateStatus("a", "retried", resolvedAt),
        store.updateStatus("a", "discarded", resolvedAt),
      ]);
      expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
      const [rejected] = outcomes.filter((outcome) => outcome.status === "rejected");
      expect(rejected?.reason).toBeInstanceOf(DeadLetterSettledError);
    });

    it("keeps whose personal data a letter holds, and forgets the ones that name a person, whatever their status", async () => {
      const scheduled = (id: string, at: string, persons?: NewDeadLetter["persons"]) =>
        letter(id, {
          kind: "scheduled",
          handler: "PlaceOrder",
          eventType: "PlaceOrder",
          firstFailedAt: at,
          payload: { orderId: id },
          ...(persons === undefined ? {} : { persons }),
        });
      await store.add(scheduled("a", "2026-01-01T00:02:00.000Z", [held("c-1", "1")]));
      await store.add(
        scheduled("b", "2026-01-01T00:01:00.000Z", [held("c-2", "2"), held("c-1", "1")]),
      );
      await store.add(scheduled("c", "2026-01-01T00:00:00.000Z", [held("c-2", "2")]));
      await store.add(scheduled("d", "2026-01-01T00:00:00.000Z"));
      await store.add(scheduled("e", "2026-01-01T00:00:00.000Z", []));
      await store.updateStatus("b", "discarded", resolvedAt);
      expect((await store.get("a"))?.persons).toEqual([held("c-1", "1")]);
      expect(await store.get("d")).not.toHaveProperty("persons");
      expect(await store.get("e")).not.toHaveProperty("persons");

      const named = await store.listByPerson({ person: "c-1" });
      expect(named.map((letter) => [letter.id, letter.status])).toEqual([
        ["a", "failed"],
        ["b", "discarded"],
      ]);
      expect(await store.listByPerson({ person: "c" })).toEqual([]);
      const idsOf = (page: readonly StoredDeadLetter[]) => page.map(({ id }) => id);
      expect(idsOf(await store.listByPerson({ person: "c-1", limit: 1 }))).toEqual(["a"]);
      expect(idsOf(await store.listByPerson({ person: "c-1", after: "a", limit: 1 }))).toEqual([
        "b",
      ]);
      expect(await store.listByPerson({ person: "c-1", after: "b" })).toEqual([]);
      expect(idsOf(await store.listByPerson({ person: "c-2", after: "", limit: 5 }))).toEqual([
        "b",
        "c",
      ]);
      expect(await store.count()).toBe(5);

      const forgotten = await store.forget("c-1");
      expect(forgotten).toEqual([...named].reverse());
      expect(forgotten).toEqual([
        {
          ...scheduled("b", "2026-01-01T00:01:00.000Z", [held("c-2", "2"), held("c-1", "1")]),
          status: "discarded",
          resolvedAt: resolvedAt.toISOString(),
        },
        { ...scheduled("a", "2026-01-01T00:02:00.000Z", [held("c-1", "1")]), status: "failed" },
      ]);
      expect((await store.list()).map((kept) => kept.id)).toEqual(["c", "d", "e"]);
      expect(await store.forget("c-1")).toEqual([]);
      expect(await store.listByPerson({ person: "c-1" })).toEqual([]);
    });

    it("forgets the letters that name a person under a key outside those kept, or in the clear", async () => {
      const scheduled = (id: string, persons: readonly KeyedPerson[]) =>
        letter(id, {
          kind: "scheduled",
          handler: "PlaceOrder",
          eventType: "PlaceOrder",
          payload: { orderId: id },
          persons,
        });
      await store.add(scheduled("a", [held("c-1", "1")]));
      await store.add(scheduled("b", [held("c-1", "2")]));
      await store.add(scheduled("c", [held("c-1", null)]));
      const forgotten = await store.forget("c-1", ["f-2"]);
      expect(forgotten.map((kept) => kept.id).sort()).toEqual(["a", "c"]);
      expect((await store.list()).map((kept) => kept.id)).toEqual(["b"]);
    });

    it("leaves the letters that name a person only as the person of their work", async () => {
      await store.add(
        letter("policy", {
          person: "c-1",
          errorMessage: sealed("c-1", "1"),
          errorStack: sealed("c-1", "1"),
        }),
      );
      await store.add(
        letter("process", {
          kind: "process",
          handler: "order.orderPayment",
          person: "c-1",
          errorMessage: sealed("c-1", "1"),
        }),
      );
      expect(await store.forget("c-1")).toEqual([]);
      expect((await store.list()).map(({ id }) => id)).toEqual(["policy", "process"]);
      expect((await store.get("policy"))?.errorMessage).toEqual(sealed("c-1", "1"));
    });

    it("lists the letters that name a person in their work or in their payload, by id", async () => {
      await store.add(
        letter("process", {
          kind: "process",
          handler: "order.orderPayment",
          person: "c-1",
          firstFailedAt: "2026-01-01T00:02:00.000Z",
          errorMessage: sealed("c-1", "1"),
        }),
      );
      await store.add(
        letter("scheduled", {
          kind: "scheduled",
          handler: "PlaceOrder",
          eventType: "PlaceOrder",
          firstFailedAt: "2026-01-01T00:01:00.000Z",
          payload: { orderId: "o-1" },
          persons: [held("c-1", "1")],
        }),
      );
      await store.add(letter("other", { person: "c-2", errorMessage: sealed("c-2", "2") }));
      await store.add(letter("nobody"));
      await store.updateStatus("process", "retried", resolvedAt);

      const named = await store.listByPerson({ person: "c-1" });
      expect(named.map(({ id, status }) => [id, status])).toEqual([
        ["process", "retried"],
        ["scheduled", "failed"],
      ]);
      expect(named[0]).toEqual(await store.get("process"));
      expect((await store.listByPerson({ person: "c-2" })).map(({ id }) => id)).toEqual(["other"]);
      expect(await store.listByPerson({ person: "c-3" })).toEqual([]);
    });

    it("names the person of a process's state beside the person of its work: lists it for either, and forgets it for neither", async () => {
      const text = sealed("c-2", "2");
      await store.add(
        letter("process", {
          kind: "process",
          handler: "order.orderPayment",
          person: "c-1",
          statePerson: "c-2",
          errorMessage: text,
        }),
      );
      await store.add(letter("policy", { person: "c-1", errorMessage: sealed("c-1", "1") }));
      expect(await store.get("process")).toMatchObject({ person: "c-1", statePerson: "c-2" });
      expect(await store.get("policy")).not.toHaveProperty("statePerson");
      expect((await store.listByPerson({ person: "c-2" })).map(({ id }) => id)).toEqual([
        "process",
      ]);
      expect((await store.listByPerson({ person: "c-1" })).map(({ id }) => id)).toEqual([
        "policy",
        "process",
      ]);
      expect(await store.forget("c-2")).toEqual([]);
      expect(await store.forget("c-1")).toEqual([]);
      await store.reseal("policy", {
        person: "c-1",
        statePerson: "c-3",
        errorMessage: sealed("c-3", "3"),
      });
      expect((await store.listByPerson({ person: "c-3" })).map(({ id }) => id)).toEqual(["policy"]);
      await store.reseal("process", { person: "c-1", errorMessage: text });
      expect(await store.get("process")).not.toHaveProperty("statePerson");
      expect(await store.listByPerson({ person: "c-2" })).toEqual([]);
    });

    it("keeps the instance a process letter names through every read, a status change and a reseal, and names none on a letter without one", async () => {
      await store.add(
        letter("process", {
          kind: "process",
          handler: "order.orderPayment",
          person: "c-1",
          instanceId: "order-1",
          errorMessage: sealed("c-1", "1"),
        }),
      );
      await store.add(letter("policy", { person: "c-1", errorMessage: sealed("c-1", "1") }));
      expect(await store.get("process")).toMatchObject({ instanceId: "order-1" });
      expect(await store.get("policy")).not.toHaveProperty("instanceId");
      expect((await store.list()).map(({ id, instanceId }) => [id, instanceId])).toEqual([
        ["policy", undefined],
        ["process", "order-1"],
      ]);
      expect(
        (await store.listByPerson({ person: "c-1" })).find(({ id }) => id === "process"),
      ).toMatchObject({ instanceId: "order-1" });
      await store.reseal("process", { person: "c-1", errorMessage: sealed("c-1", "2") });
      await store.updateStatus("process", "retried", new Date("2026-01-02T00:00:00.000Z"));
      expect(await store.get("process")).toMatchObject({
        status: "retried",
        instanceId: "order-1",
      });
    });

    it("names whom else a letter's work read: lists it for each of them, pages them, and forgets it for none", async () => {
      await store.add(
        letter("read", {
          person: "c-1",
          readPersons: ["c-2", "c-3"],
          errorMessage: sealed("c-3", "3"),
        }),
      );
      await store.add(letter("alone", { person: "c-2", readPersons: [] }));
      await store.add(letter("other", { person: "c-4", readPersons: ["c-5"] }));
      expect(await store.get("read")).toMatchObject({ person: "c-1", readPersons: ["c-2", "c-3"] });
      expect(await store.get("alone")).not.toHaveProperty("readPersons");
      expect((await store.list()).find(({ id }) => id === "read")?.readPersons).toEqual([
        "c-2",
        "c-3",
      ]);
      expect((await store.listByPerson({ person: "c-2" })).map(({ id }) => id)).toEqual([
        "alone",
        "read",
      ]);
      expect(await store.listByPerson({ person: "c-2", after: "alone", limit: 1 })).toEqual([
        await store.get("read"),
      ]);
      expect((await store.listByPerson({ person: "c-3" })).map(({ id }) => id)).toEqual(["read"]);
      expect(await store.listByPerson({ person: "c-6" })).toEqual([]);
      expect(await store.forget("c-2")).toEqual([]);
      expect(await store.forget("c-3")).toEqual([]);
      await store.reseal("read", { person: "c-1", readPersons: ["c-6"], errorMessage: "x" });
      expect(await store.get("read")).toMatchObject({ readPersons: ["c-6"] });
      expect((await store.listByPerson({ person: "c-6" })).map(({ id }) => id)).toEqual(["read"]);
      expect((await store.listByPerson({ person: "c-3" })).map(({ id }) => id)).toEqual([]);
      await store.reseal("read", { person: "c-1", errorMessage: "x" });
      expect(await store.get("read")).not.toHaveProperty("readPersons");
      expect(await store.listByPerson({ person: "c-6" })).toEqual([]);
      await store.remove("other");
      expect(await store.listByPerson({ person: "c-5" })).toEqual([]);
    });

    it("reseals a letter in place, whatever its status, keeping the rest of it", async () => {
      await store.add(letter("p", { errorStack: "Error: timeout\n    at handler" }));
      await store.add(
        letter("s", { kind: "scheduled", handler: "RemindCustomer", payload: { email: "a" } }),
      );
      await store.updateStatus("s", "discarded", resolvedAt);
      const [policy, scheduled] = [await store.get("p"), await store.get("s")];
      await store.reseal("p", {
        person: "c-1",
        errorMessage: sealed("c-1", "1"),
        errorStack: sealed("c-1", "1"),
      });
      await store.reseal("s", {
        person: "c-2",
        errorMessage: sealed("c-2", "2"),
        payload: { email: sealed("c-2", "2") },
        persons: [held("c-2", "2")],
      });
      await store.reseal("missing", { person: "c-1", errorMessage: "lost" });

      expect(await store.get("p")).toEqual({
        ...policy,
        person: "c-1",
        errorMessage: sealed("c-1", "1"),
        errorStack: sealed("c-1", "1"),
      });
      expect(await store.get("s")).toEqual({
        ...scheduled,
        person: "c-2",
        errorMessage: sealed("c-2", "2"),
        payload: { email: sealed("c-2", "2") },
        persons: [held("c-2", "2")],
      });
      expect(await store.get("missing")).toBeNull();
      expect((await store.listByPerson({ person: "c-1" })).map(({ id }) => id)).toEqual(["p"]);
      expect((await store.forget("c-2")).map(({ id }) => id)).toEqual(["s"]);
      expect(await store.forget("c-1")).toEqual([]);
    });

    it("reseals a scheduled letter's payload in another schema version, and keeps its version when none is given", async () => {
      await store.add(
        letter("s", {
          kind: "scheduled",
          handler: "RemindCustomer",
          payload: { mail: "a" },
          schemaVersion: 1,
        }),
      );
      await store.add(
        letter("t", { kind: "scheduled", payload: { email: "b" }, schemaVersion: 2 }),
      );
      await store.reseal("s", {
        person: "c-1",
        errorMessage: sealed("c-1", "1"),
        payload: { email: sealed("c-1", "1") },
        persons: [held("c-1", "1")],
        schemaVersion: 2,
      });
      await store.reseal("t", {
        person: "c-1",
        errorMessage: sealed("c-1", "1"),
        payload: { email: sealed("c-1", "1") },
        persons: [held("c-1", "1")],
      });
      expect(await store.get("s")).toMatchObject({
        payload: { email: sealed("c-1", "1") },
        schemaVersion: 2,
      });
      expect(await store.get("t")).toMatchObject({ schemaVersion: 2 });
    });

    it("reseals a letter that names a person under two keys, and forgets it", async () => {
      const persons = [held("c-1", "1"), held("c-1", "2")];
      await store.add(letter("s", { kind: "scheduled", payload: { email: "a" }, persons }));
      await store.reseal("s", {
        person: null,
        errorMessage: "timeout",
        payload: { email: "b" },
        persons,
      });
      expect(await store.get("s")).toMatchObject({ payload: { email: "b" }, persons });
      expect((await store.forget("c-1")).map(({ id }) => id)).toEqual(["s"]);
    });

    it("reseals what a letter leaves out as none", async () => {
      await store.add(
        letter("s", {
          kind: "scheduled",
          errorStack: "stack",
          payload: { email: "a" },
          persons: [held("c-1", "1")],
        }),
      );
      await store.reseal("s", { person: null, errorMessage: "timeout" });
      const resealed = await store.get("s");
      expect(resealed).not.toHaveProperty("errorStack");
      expect(resealed).not.toHaveProperty("payload");
      expect(resealed).not.toHaveProperty("persons");
      expect(await store.forget("c-1")).toEqual([]);
    });

    it("updates status and removes letters", async () => {
      await store.add(letter("a"));
      await store.updateStatus("a", "discarded", resolvedAt);
      expect((await store.get("a"))?.status).toBe("discarded");
      await store.remove("a");
      expect(await store.get("a")).toBeNull();
      await expect(store.remove("a")).resolves.toBeUndefined();
    });
  });
};
