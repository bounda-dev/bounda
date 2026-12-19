import { beforeEach, describe, expect, it } from "vitest";
import { ScheduledClaimLostError } from "../../contracts/errors.ts";
import type { KeyedPerson } from "../storage/personal-key-store.ts";
import type {
  ClaimedCommand,
  ScheduleArgs,
  ScheduledCommand,
  Scheduler,
} from "../storage/scheduler.ts";
import { testKeyedPerson as held, testCommand, testContext, testSealedValue } from "./fixtures.ts";

export interface SchedulerContractArgs {
  readonly create: () => Promise<Scheduler>;
}

export interface SchedulerContractFunction {
  (args: SchedulerContractArgs): void;
}

const t0 = new Date("2026-01-01T00:00:00.000Z");
const at = (ms: number): Date => new Date(t0.getTime() + ms);

const claimOf = (claimed: readonly ClaimedCommand[], dedupeKey: string): ClaimedCommand => {
  const entry = claimed.find((candidate) => candidate.dedupeKey === dedupeKey);
  if (entry === undefined) throw new Error(`${dedupeKey} was not claimed`);
  return entry;
};

/**
 * The behaviour every scheduler must exhibit.
 */
export const schedulerContract: SchedulerContractFunction = ({ create }) => {
  describe("scheduler contract", () => {
    let scheduler: Scheduler;

    beforeEach(async () => {
      scheduler = await create();
    });

    it("orders commands due at one moment by key, by code point, in claims and listings", async () => {
      for (const dedupeKey of ["b", "\u{1F600}", "a", "！", "B", "a-2"]) {
        await scheduler.schedule({
          dedupeKey,
          command: testCommand("1"),
          executeAt: at(1_000),
          scheduledAt: at(1_000),
          context: testContext,
        });
      }
      const order = ["B", "a", "a-2", "b", "！", "\u{1F600}"];
      expect((await scheduler.list()).map((entry) => entry.dedupeKey)).toEqual(order);
      const due = await scheduler.claimDue({ now: at(5_000), limit: 10, leaseMs: 60_000 });
      expect(due.map((entry) => entry.dedupeKey)).toEqual(order);
    });

    it("gets a command by its key, claimed or not, and nothing for a key it does not hold", async () => {
      const persons: readonly KeyedPerson[] = [held("c-1", "fp-1")];
      await scheduler.schedule({
        dedupeKey: "k-1",
        command: testCommand("1"),
        executeAt: at(1_000),
        scheduledAt: at(1_000),
        context: testContext,
        persons,
      });
      expect(await scheduler.get("k-1")).toEqual({
        dedupeKey: "k-1",
        command: testCommand("1"),
        executeAt: at(1_000).toISOString(),
        scheduledAt: at(1_000).toISOString(),
        schemaVersion: 1,
        context: testContext,
        attempts: 0,
        persons,
      });
      await scheduler.claimDue({ now: at(5_000), limit: 10, leaseMs: 60_000 });
      expect(await scheduler.get("k-1")).toMatchObject({ dedupeKey: "k-1", attempts: 0 });
      expect(await scheduler.get("k-2")).toBeNull();
      expect(await scheduler.get("k")).toBeNull();
    });

    it("keeps when a command was scheduled while the key holds it, and the time of the one that replaces it", async () => {
      const args: ScheduleArgs = {
        dedupeKey: "k-1",
        command: testCommand("1"),
        executeAt: at(9_000),
        scheduledAt: at(1_000),
        context: testContext,
      };
      await scheduler.schedule(args);
      await scheduler.schedule({ ...args, scheduledAt: at(2_000) });
      expect((await scheduler.get("k-1"))?.scheduledAt).toBe(at(1_000).toISOString());
      await scheduler.schedule({ ...args, executeAt: at(8_000), scheduledAt: at(3_000) });
      expect((await scheduler.get("k-1"))?.scheduledAt).toBe(at(3_000).toISOString());
      await scheduler.schedule({
        ...args,
        command: testCommand("1", { changed: true }),
        executeAt: at(8_000),
        scheduledAt: at(4_000),
        keepTimingOfSameCommand: true,
      });
      expect(await scheduler.list()).toEqual([
        expect.objectContaining({ dedupeKey: "k-1", scheduledAt: at(4_000).toISOString() }),
      ]);
    });

    it("hands out only commands that are due, oldest first, up to the limit", async () => {
      await scheduler.schedule({
        dedupeKey: "later",
        command: testCommand("3"),
        executeAt: at(10_000),
        scheduledAt: at(10_000),
        context: testContext,
      });
      await scheduler.schedule({
        dedupeKey: "second",
        command: testCommand("2"),
        executeAt: at(2_000),
        scheduledAt: at(2_000),
        context: testContext,
      });
      await scheduler.schedule({
        dedupeKey: "first",
        command: testCommand("1"),
        executeAt: at(1_000),
        scheduledAt: at(1_000),
        context: testContext,
      });

      const due = await scheduler.claimDue({ now: at(5_000), limit: 10, leaseMs: 60_000 });
      expect(due.map((entry) => entry.dedupeKey)).toEqual(["first", "second"]);
      expect(due[0]).toMatchObject({
        command: { type: "RemindCustomer", aggregateId: "1" },
        executeAt: at(1_000).toISOString(),
        context: testContext,
        attempts: 0,
      });
      expect(await scheduler.claimDue({ now: at(0), limit: 10, leaseMs: 60_000 })).toEqual([]);
    });

    it("respects the limit", async () => {
      for (const key of ["a", "b", "c"]) {
        await scheduler.schedule({
          dedupeKey: key,
          command: testCommand(key),
          executeAt: at(0),
          scheduledAt: at(0),
          context: testContext,
        });
      }
      expect(await scheduler.claimDue({ now: at(1), limit: 2, leaseMs: 60_000 })).toHaveLength(2);
    });

    it("gives each due command to exactly one concurrent claimer", async () => {
      await scheduler.schedule({
        dedupeKey: "a",
        command: testCommand("1"),
        executeAt: at(0),
        scheduledAt: at(0),
        context: testContext,
      });
      const results = await Promise.all(
        Array.from({ length: 4 }, () =>
          scheduler.claimDue({ now: at(1), limit: 10, leaseMs: 60_000 }),
        ),
      );
      expect(results.flat()).toHaveLength(1);
    });

    it("holds a claim for the lease and releases it afterwards", async () => {
      await scheduler.schedule({
        dedupeKey: "a",
        command: testCommand("1"),
        executeAt: at(0),
        scheduledAt: at(0),
        context: testContext,
      });
      expect(await scheduler.claimDue({ now: at(1), limit: 10, leaseMs: 60_000 })).toHaveLength(1);
      expect(await scheduler.claimDue({ now: at(30_000), limit: 10, leaseMs: 60_000 })).toEqual([]);
      const reclaimed = await scheduler.claimDue({ now: at(60_002), limit: 10, leaseMs: 60_000 });
      expect(reclaimed).toHaveLength(1);
      expect(reclaimed[0]?.attempts).toBe(1);
    });

    it("counts a renewed claim's lease from the renewal, and leaves the rest of the entry as it is", async () => {
      await scheduler.schedule({
        dedupeKey: "a",
        command: testCommand("1"),
        executeAt: at(0),
        scheduledAt: at(0),
        context: testContext,
      });
      const [claimed] = await scheduler.claimDue({ now: at(1), limit: 10, leaseMs: 60_000 });
      if (claimed === undefined) throw new Error("nothing claimed");
      await scheduler.renew({ claim: claimed, now: at(50_000) });

      expect(await scheduler.claimDue({ now: at(60_002), limit: 10, leaseMs: 60_000 })).toEqual([]);
      expect(await scheduler.nextDueAt({ leaseMs: 60_000 })).toEqual(at(110_001));
      expect(await scheduler.list()).toMatchObject([
        { executeAt: at(0).toISOString(), attempts: 0 },
      ]);
      await scheduler.complete(claimed);
      expect(await scheduler.list()).toEqual([]);
    });

    it("says when the next command becomes claimable, counting leases", async () => {
      expect(await scheduler.nextDueAt({ leaseMs: 1_000 })).toBeNull();
      await scheduler.schedule({
        dedupeKey: "late",
        command: testCommand("2"),
        executeAt: at(60_000),
        scheduledAt: at(60_000),
        context: testContext,
      });
      await scheduler.schedule({
        dedupeKey: "soon",
        command: testCommand("1"),
        executeAt: at(5_000),
        scheduledAt: at(5_000),
        context: testContext,
      });
      expect(await scheduler.nextDueAt({ leaseMs: 1_000 })).toEqual(at(5_000));

      await scheduler.claimDue({ now: at(5_000), limit: 10, leaseMs: 1_000 });
      expect(await scheduler.nextDueAt({ leaseMs: 1_000 })).toEqual(at(6_001));
      expect(await scheduler.nextDueAt({ leaseMs: 100_000 })).toEqual(at(60_000));
      expect(await scheduler.claimDue({ now: at(6_000), limit: 10, leaseMs: 1_000 })).toEqual([]);
      const reclaimed = await scheduler.claimDue({ now: at(6_001), limit: 10, leaseMs: 1_000 });
      expect(reclaimed.map((entry) => entry.dedupeKey)).toEqual(["soon"]);

      await scheduler.complete(claimOf(reclaimed, "soon"));
      expect(await scheduler.nextDueAt({ leaseMs: 1_000 })).toEqual(at(60_000));
      await scheduler.cancel("late");
      expect(await scheduler.nextDueAt({ leaseMs: 1_000 })).toBeNull();
    });

    it("removes completed and cancelled commands", async () => {
      await scheduler.schedule({
        dedupeKey: "a",
        command: testCommand("1"),
        executeAt: at(0),
        scheduledAt: at(0),
        context: testContext,
      });
      await scheduler.schedule({
        dedupeKey: "b",
        command: testCommand("2"),
        executeAt: at(0),
        scheduledAt: at(0),
        context: testContext,
      });
      const claimed = await scheduler.claimDue({ now: at(1), limit: 10, leaseMs: 60_000 });
      await scheduler.complete(claimOf(claimed, "a"));
      await scheduler.cancel("b");
      expect(await scheduler.list()).toEqual([]);
      expect(await scheduler.claimDue({ now: at(120_000), limit: 10, leaseMs: 60_000 })).toEqual(
        [],
      );
      await expect(scheduler.cancel("missing")).resolves.toBeUndefined();
    });

    it("reschedules a failed command when told when to retry, drops it otherwise", async () => {
      await scheduler.schedule({
        dedupeKey: "a",
        command: testCommand("1"),
        executeAt: at(0),
        scheduledAt: at(0),
        context: testContext,
      });
      await scheduler.schedule({
        dedupeKey: "b",
        command: testCommand("2"),
        executeAt: at(0),
        scheduledAt: at(0),
        context: testContext,
      });
      const claimed = await scheduler.claimDue({ now: at(1), limit: 10, leaseMs: 60_000 });
      await scheduler.fail({ claim: claimOf(claimed, "a"), error: "boom", retryAt: at(5_000) });
      await scheduler.fail({ claim: claimOf(claimed, "b"), error: "boom" });

      expect(await scheduler.claimDue({ now: at(4_000), limit: 10, leaseMs: 60_000 })).toEqual([]);
      const retried = await scheduler.claimDue({ now: at(5_000), limit: 10, leaseMs: 60_000 });
      expect(retried.map((entry) => entry.dedupeKey)).toEqual(["a"]);
      expect(retried[0]?.attempts).toBe(1);
      expect((await scheduler.list()).map((entry) => entry.dedupeKey)).toEqual(["a"]);
    });

    it("hands a deferred command out again at its new time without counting an attempt", async () => {
      await scheduler.schedule({
        dedupeKey: "a",
        command: testCommand("1"),
        executeAt: at(0),
        scheduledAt: at(0),
        context: testContext,
      });
      const [claimed] = await scheduler.claimDue({ now: at(1), limit: 10, leaseMs: 60_000 });
      if (claimed === undefined) throw new Error("nothing claimed");
      await scheduler.defer({ claim: claimed, executeAt: at(3_000) });

      expect(await scheduler.claimDue({ now: at(2_999), limit: 10, leaseMs: 60_000 })).toEqual([]);
      const [again] = await scheduler.claimDue({ now: at(3_000), limit: 10, leaseMs: 60_000 });
      expect(again).toMatchObject({
        dedupeKey: "a",
        attempts: 0,
        executeAt: at(3_000).toISOString(),
      });
    });

    it("hands out payloads as JSON keeps them, which changing does not change the store", async () => {
      await scheduler.schedule({
        dedupeKey: "dated",
        command: {
          ...testCommand("1"),
          payload: { at: new Date("2026-01-01T00:00:00.000Z"), lines: ["a"] },
        },
        executeAt: at(0),
        scheduledAt: at(0),
        context: testContext,
      });
      const [listed] = await scheduler.list();
      if (listed === undefined) throw new Error("the command was not scheduled");
      expect(listed.command.payload).toEqual({ at: "2026-01-01T00:00:00.000Z", lines: ["a"] });
      (listed.command.payload as { lines: string[] }).lines.push("b");
      const [claimed] = await scheduler.claimDue({ now: at(1), limit: 10, leaseMs: 60_000 });
      expect(claimed?.command.payload).toEqual({ at: "2026-01-01T00:00:00.000Z", lines: ["a"] });
    });

    it("refuses a payload with no JSON", async () => {
      await expect(
        scheduler.schedule({
          dedupeKey: "empty",
          command: { ...testCommand("1"), payload: undefined },
          executeAt: at(0),
          scheduledAt: at(0),
          context: testContext,
        }),
      ).rejects.toThrow();
      expect(await scheduler.list()).toEqual([]);
    });

    it("keeps any JSON payload, a top-level boolean included", async () => {
      for (const [key, payload] of [
        ["bool", true],
        ["bools", [true, false]],
      ] as const) {
        await scheduler.schedule({
          dedupeKey: key,
          command: { ...testCommand("1"), payload },
          executeAt: at(0),
          scheduledAt: at(0),
          context: testContext,
        });
      }
      const claimed = await scheduler.claimDue({ now: at(1), limit: 10, leaseMs: 60_000 });
      expect(
        Object.fromEntries(claimed.map((entry) => [entry.dedupeKey, entry.command.payload])),
      ).toEqual({ bool: true, bools: [true, false] });
    });

    it("keeps what a command was rescheduled to, or who took it over, when a defer comes late", async () => {
      const entry: ScheduleArgs = {
        dedupeKey: "a",
        command: testCommand("1"),
        executeAt: at(0),
        scheduledAt: at(0),
        context: testContext,
      };
      await scheduler.schedule(entry);
      const [first] = await scheduler.claimDue({ now: at(1), limit: 10, leaseMs: 60_000 });
      if (first === undefined) throw new Error("nothing claimed");
      await scheduler.schedule({ ...entry, executeAt: at(50_000) });
      await scheduler.defer({ claim: first, executeAt: at(2) });
      expect(await scheduler.claimDue({ now: at(2), limit: 10, leaseMs: 60_000 })).toEqual([]);
      expect(
        await scheduler.claimDue({ now: at(50_000), limit: 10, leaseMs: 60_000 }),
      ).toHaveLength(1);

      const [current] = await scheduler.claimDue({ now: at(200_000), limit: 10, leaseMs: 60_000 });
      if (current === undefined) throw new Error("lease was not taken over");
      await expect(
        scheduler.defer({ claim: first, executeAt: at(200_001) }),
      ).rejects.toBeInstanceOf(ScheduledClaimLostError);
      expect(await scheduler.claimDue({ now: at(200_001), limit: 10, leaseMs: 60_000 })).toEqual(
        [],
      );
    });

    it("counts the attempts of a command scheduled anew from zero, the same one at another time too", async () => {
      const entry: ScheduleArgs = {
        dedupeKey: "a",
        command: testCommand("1"),
        executeAt: at(0),
        scheduledAt: at(0),
        context: testContext,
      };
      await scheduler.schedule(entry);
      const [claimed] = await scheduler.claimDue({ now: at(1), limit: 10, leaseMs: 60_000 });
      if (claimed === undefined) throw new Error("nothing claimed");
      await scheduler.fail({ claim: claimed, error: "boom", retryAt: at(5_000) });
      expect(await scheduler.list()).toMatchObject([{ attempts: 1 }]);

      await scheduler.schedule({ ...entry, executeAt: at(9_000) });
      expect(await scheduler.list()).toMatchObject([
        { executeAt: at(9_000).toISOString(), attempts: 0 },
      ]);
    });

    it("keeps the time and attempts of a retry when told to and the command has not changed", async () => {
      const entry: ScheduleArgs = {
        dedupeKey: "a",
        command: testCommand("1"),
        executeAt: at(0),
        scheduledAt: at(0),
        context: testContext,
        keepTimingOfSameCommand: true,
      };
      await scheduler.schedule(entry);
      const [claimed] = await scheduler.claimDue({ now: at(1), limit: 10, leaseMs: 60_000 });
      if (claimed === undefined) throw new Error("nothing claimed");
      await scheduler.fail({ claim: claimed, error: "boom", retryAt: at(5_000) });

      await scheduler.schedule(entry);
      expect(await scheduler.claimDue({ now: at(2), limit: 10, leaseMs: 60_000 })).toEqual([]);
      expect(await scheduler.list()).toMatchObject([
        { executeAt: at(5_000).toISOString(), attempts: 1 },
      ]);

      await scheduler.schedule({ ...entry, command: testCommand("1", { moved: true }) });
      expect(await scheduler.list()).toMatchObject([
        { executeAt: at(0).toISOString(), attempts: 0 },
      ]);
      await scheduler.schedule({ ...entry, keepTimingOfSameCommand: false, executeAt: at(9) });
      expect(await scheduler.list()).toMatchObject([{ executeAt: at(9).toISOString() }]);
    });

    it("keeps the schema version a command's payload is written in, 1 when left out, as part of the command", async () => {
      const entry: ScheduleArgs = {
        dedupeKey: "a",
        command: testCommand("1"),
        executeAt: at(0),
        scheduledAt: at(0),
        context: testContext,
        keepTimingOfSameCommand: true,
      };
      await scheduler.schedule(entry);
      await scheduler.schedule({ ...entry, dedupeKey: "b", schemaVersion: 2 });
      expect((await scheduler.list()).map(({ schemaVersion }) => schemaVersion)).toEqual([1, 2]);
      const [claimed] = await scheduler.claimDue({ now: at(1), limit: 1, leaseMs: 60_000 });
      if (claimed === undefined) throw new Error("nothing claimed");
      expect(claimed.schemaVersion).toBe(1);
      await scheduler.fail({ claim: claimed, error: "boom", retryAt: at(5_000) });

      await scheduler.schedule({ ...entry, schemaVersion: 1 });
      expect(await scheduler.get("a")).toMatchObject({
        executeAt: at(5_000).toISOString(),
        attempts: 1,
        schemaVersion: 1,
      });
      await scheduler.schedule({ ...entry, schemaVersion: 2 });
      expect(await scheduler.get("a")).toMatchObject({
        executeAt: at(0).toISOString(),
        attempts: 0,
        schemaVersion: 2,
      });
    });

    it("replaces the schedule when the same key is scheduled again", async () => {
      await scheduler.schedule({
        dedupeKey: "timeout:order:1",
        command: testCommand("1"),
        executeAt: at(1_000),
        scheduledAt: at(1_000),
        context: testContext,
      });
      await scheduler.schedule({
        dedupeKey: "timeout:order:1",
        command: testCommand("1", { late: true }),
        executeAt: at(50_000),
        scheduledAt: at(50_000),
        context: testContext,
      });
      expect(await scheduler.claimDue({ now: at(2_000), limit: 10, leaseMs: 60_000 })).toEqual([]);
      const due = await scheduler.claimDue({ now: at(50_000), limit: 10, leaseMs: 60_000 });
      expect(due).toHaveLength(1);
      expect(due[0]?.command.payload).toEqual({ late: true });
      expect(await scheduler.list()).toHaveLength(1);
    });

    describe("a command rescheduled while it is claimed", () => {
      const schedule = (
        executeAt: Date,
        payload: Readonly<Record<string, unknown>> = {},
      ): ScheduleArgs => ({
        dedupeKey: "a",
        command: testCommand("1", payload),
        executeAt,
        scheduledAt: executeAt,
        context: testContext,
      });

      it("is not handed out beside the running claim, and runs once the claim is completed", async () => {
        await scheduler.schedule(schedule(at(0)));
        const [first] = await scheduler.claimDue({ now: at(1), limit: 10, leaseMs: 60_000 });
        await scheduler.schedule(schedule(at(1), { next: true }));

        expect(await scheduler.claimDue({ now: at(2), limit: 10, leaseMs: 60_000 })).toEqual([]);
        if (first === undefined) throw new Error("nothing claimed");
        await scheduler.complete(first);

        const next = await scheduler.claimDue({ now: at(2), limit: 10, leaseMs: 60_000 });
        expect(next).toHaveLength(1);
        expect(next[0]).toMatchObject({ command: { payload: { next: true } }, attempts: 0 });
      });

      it("keeps the new version when the old run fails, retried or dropped", async () => {
        await scheduler.schedule(schedule(at(0)));
        const [retried] = await scheduler.claimDue({ now: at(1), limit: 10, leaseMs: 60_000 });
        if (retried === undefined) throw new Error("nothing claimed");
        await scheduler.schedule(schedule(at(50_000), { next: true }));
        await scheduler.fail({ claim: retried, error: "boom", retryAt: at(5_000) });
        expect(await scheduler.claimDue({ now: at(5_000), limit: 10, leaseMs: 60_000 })).toEqual(
          [],
        );

        const [dropped] = await scheduler.claimDue({ now: at(50_000), limit: 10, leaseMs: 60_000 });
        if (dropped === undefined) throw new Error("nothing claimed");
        await scheduler.schedule(schedule(at(90_000), { last: true }));
        await scheduler.fail({ claim: dropped, error: "boom" });
        const due = await scheduler.claimDue({ now: at(90_000), limit: 10, leaseMs: 60_000 });
        expect(due[0]?.command.payload).toEqual({ last: true });
      });

      it("is left alone when scheduled again with exactly what it holds", async () => {
        await scheduler.schedule(schedule(at(0)));
        const [first] = await scheduler.claimDue({ now: at(1), limit: 10, leaseMs: 60_000 });
        if (first === undefined) throw new Error("nothing claimed");
        await scheduler.schedule(schedule(at(0)));
        await scheduler.complete(first);
        expect(await scheduler.list()).toEqual([]);
      });

      it.each([
        ["its time", { ...schedule(at(0)), executeAt: at(1) }],
        ["its command", schedule(at(0), { next: true })],
        ["its context", { ...schedule(at(0)), context: { ...testContext, depth: 1 } }],
      ])("counts as a new version when only %s changes", async (_, changed) => {
        await scheduler.schedule(schedule(at(0)));
        const [first] = await scheduler.claimDue({ now: at(1), limit: 10, leaseMs: 60_000 });
        if (first === undefined) throw new Error("nothing claimed");
        await scheduler.schedule(changed);
        await scheduler.complete(first);

        const [second] = await scheduler.claimDue({ now: at(1), limit: 10, leaseMs: 60_000 });
        expect(second?.revision).toBeGreaterThan(first.revision);
      });
    });

    it("rejects settling a claim whose lease another worker took over, and keeps theirs", async () => {
      await scheduler.schedule({
        dedupeKey: "a",
        command: testCommand("1"),
        executeAt: at(0),
        scheduledAt: at(0),
        context: testContext,
      });
      const [stale] = await scheduler.claimDue({ now: at(1), limit: 10, leaseMs: 1_000 });
      const [current] = await scheduler.claimDue({ now: at(1_002), limit: 10, leaseMs: 1_000 });
      if (stale === undefined || current === undefined) throw new Error("nothing claimed");

      const lost = await scheduler.complete(stale).catch((error: unknown) => error);
      expect(lost).toBeInstanceOf(ScheduledClaimLostError);
      expect(lost).toMatchObject({ code: "SCHEDULED_CLAIM_LOST", dedupeKey: "a" });
      await expect(
        scheduler.fail({ claim: stale, error: "late", retryAt: at(100_000) }),
      ).rejects.toBeInstanceOf(ScheduledClaimLostError);
      await expect(scheduler.fail({ claim: stale, error: "late" })).rejects.toBeInstanceOf(
        ScheduledClaimLostError,
      );
      await expect(scheduler.defer({ claim: stale, executeAt: at(1_002) })).rejects.toBeInstanceOf(
        ScheduledClaimLostError,
      );
      await expect(scheduler.renew({ claim: stale, now: at(1_002) })).rejects.toBeInstanceOf(
        ScheduledClaimLostError,
      );
      expect(await scheduler.claimDue({ now: at(1_003), limit: 10, leaseMs: 1_000 })).toEqual([]);
      expect(await scheduler.list()).toHaveLength(1);

      await scheduler.complete(current);
      expect(await scheduler.list()).toEqual([]);
    });

    it("rejects the old claim on a command scheduled again after a cancel, and keeps the new one", async () => {
      const entry: ScheduleArgs = {
        dedupeKey: "a",
        command: testCommand("1"),
        executeAt: at(0),
        scheduledAt: at(0),
        context: testContext,
      };
      await scheduler.schedule(entry);
      const [old] = await scheduler.claimDue({ now: at(1), limit: 10, leaseMs: 60_000 });
      await scheduler.cancel("a");
      await scheduler.schedule(entry);
      const [fresh] = await scheduler.claimDue({ now: at(1), limit: 10, leaseMs: 60_000 });
      if (old === undefined || fresh === undefined) throw new Error("nothing claimed");

      await expect(scheduler.complete(old)).rejects.toBeInstanceOf(ScheduledClaimLostError);
      await expect(scheduler.fail({ claim: old, error: "late" })).rejects.toBeInstanceOf(
        ScheduledClaimLostError,
      );
      expect(await scheduler.list()).toHaveLength(1);
      await scheduler.complete(fresh);
      expect(await scheduler.list()).toEqual([]);
    });

    it("rejects settling a claimed command that was cancelled, and does not bring it back", async () => {
      await scheduler.schedule({
        dedupeKey: "a",
        command: testCommand("1"),
        executeAt: at(0),
        scheduledAt: at(0),
        context: testContext,
      });
      const [claimed] = await scheduler.claimDue({ now: at(1), limit: 10, leaseMs: 60_000 });
      if (claimed === undefined) throw new Error("nothing claimed");
      await scheduler.cancel("a");
      await expect(
        scheduler.fail({ claim: claimed, error: "boom", retryAt: at(5_000) }),
      ).rejects.toBeInstanceOf(ScheduledClaimLostError);
      await expect(
        scheduler.defer({ claim: claimed, executeAt: at(5_000) }),
      ).rejects.toBeInstanceOf(ScheduledClaimLostError);
      await expect(scheduler.renew({ claim: claimed, now: at(5_000) })).rejects.toBeInstanceOf(
        ScheduledClaimLostError,
      );
      await expect(scheduler.complete(claimed)).rejects.toBeInstanceOf(ScheduledClaimLostError);
      expect(await scheduler.list()).toEqual([]);
    });

    it("rejects settling or renewing a claim it never handed out", async () => {
      await scheduler.schedule({
        dedupeKey: "a",
        command: testCommand("1"),
        executeAt: at(0),
        scheduledAt: at(0),
        context: testContext,
      });
      await expect(
        scheduler.complete({ dedupeKey: "a", revision: 0, claimId: "nobody" }),
      ).rejects.toBeInstanceOf(ScheduledClaimLostError);
      await expect(
        scheduler.complete({ dedupeKey: "b", revision: 0, claimId: "nobody" }),
      ).rejects.toBeInstanceOf(ScheduledClaimLostError);
      await expect(
        scheduler.renew({ claim: { dedupeKey: "a", revision: 0, claimId: "nobody" }, now: at(1) }),
      ).rejects.toBeInstanceOf(ScheduledClaimLostError);
      expect(await scheduler.claimDue({ now: at(1), limit: 10, leaseMs: 60_000 })).toHaveLength(1);
    });

    it("keeps whose personal data a command holds, and forgets the ones that name a person, claimed or not", async () => {
      const schedule = (dedupeKey: string, ms: number, persons?: ScheduleArgs["persons"]) =>
        scheduler.schedule({
          dedupeKey,
          command: testCommand(dedupeKey),
          executeAt: at(ms),
          scheduledAt: at(ms),
          context: testContext,
          ...(persons === undefined ? {} : { persons }),
        });
      await schedule("a", 1_000, [held("c-1", "1")]);
      await schedule("b", 1_000, [held("c-2", "2")]);
      await schedule("c", 1_000);
      await schedule("d", 500, [held("c-1", "1"), held("c-3", "3")]);
      await schedule("e", 2_000, []);
      const claimed = claimOf(
        await scheduler.claimDue({ now: at(1_000), limit: 10, leaseMs: 60_000 }),
        "a",
      );
      expect(claimed.persons).toEqual([held("c-1", "1")]);
      const listed = await scheduler.list();
      expect(listed.find((entry) => entry.dedupeKey === "c")).not.toHaveProperty("persons");
      expect(listed.find((entry) => entry.dedupeKey === "e")).not.toHaveProperty("persons");

      const named = await scheduler.listByPerson({ person: "c-1" });
      expect(named.map((entry) => entry.dedupeKey)).toEqual(["a", "d"]);
      expect(named[0]).toEqual({
        dedupeKey: "a",
        command: testCommand("a"),
        executeAt: at(1_000).toISOString(),
        scheduledAt: at(1_000).toISOString(),
        schemaVersion: 1,
        context: testContext,
        attempts: 0,
        persons: [held("c-1", "1")],
      });
      expect(await scheduler.listByPerson({ person: "c" })).toEqual([]);
      const keysOf = (page: readonly ScheduledCommand[]) => page.map((entry) => entry.dedupeKey);
      expect(keysOf(await scheduler.listByPerson({ person: "c-1", limit: 1 }))).toEqual(["a"]);
      expect(keysOf(await scheduler.listByPerson({ person: "c-1", after: "a", limit: 1 }))).toEqual(
        ["d"],
      );
      expect(await scheduler.listByPerson({ person: "c-1", after: "d" })).toEqual([]);
      expect(keysOf(await scheduler.listByPerson({ person: "c-1", after: "" }))).toEqual([
        "a",
        "d",
      ]);
      expect((await scheduler.list()).map((entry) => entry.dedupeKey)).toHaveLength(5);

      const forgotten = await scheduler.forget("c-1");
      expect(forgotten.map((entry) => entry.dedupeKey)).toEqual(["d", "a"]);
      expect(forgotten[0]).toEqual({
        dedupeKey: "d",
        command: testCommand("d"),
        executeAt: at(500).toISOString(),
        scheduledAt: at(500).toISOString(),
        schemaVersion: 1,
        context: testContext,
        attempts: 0,
        persons: [held("c-1", "1"), held("c-3", "3")],
      });
      expect((await scheduler.list()).map((entry) => entry.dedupeKey)).toEqual(["b", "c", "e"]);
      await expect(scheduler.complete(claimed)).rejects.toBeInstanceOf(ScheduledClaimLostError);
      expect(await scheduler.forget("c-1")).toEqual([]);
      expect(await scheduler.forget("c")).toEqual([]);
      expect(await scheduler.listByPerson({ person: "c-1" })).toEqual([]);
    });

    it("forgets the commands that name a person under a key outside those kept, or in the clear", async () => {
      const schedule = (dedupeKey: string, persons: readonly KeyedPerson[]) =>
        scheduler.schedule({
          dedupeKey,
          command: testCommand(dedupeKey),
          executeAt: at(1_000),
          scheduledAt: at(1_000),
          context: testContext,
          persons,
        });
      await schedule("a", [held("c-1", "1")]);
      await schedule("b", [held("c-1", "2")]);
      await schedule("c", [held("c-1", "1"), held("c-1", "2")]);
      await schedule("d", [held("c-1", null)]);
      await schedule("e", [held("c-2", "3")]);
      const forgotten = await scheduler.forget("c-1", ["f-2"]);
      expect(forgotten.map((entry) => entry.dedupeKey)).toEqual(["a", "c", "d"]);
      expect((await scheduler.list()).map((entry) => entry.dedupeKey)).toEqual(["b", "e"]);
    });

    it("replaces whose personal data a command holds when its key is scheduled again", async () => {
      const schedule = (persons?: ScheduleArgs["persons"]) =>
        scheduler.schedule({
          dedupeKey: "a",
          command: testCommand("1"),
          executeAt: at(1_000),
          scheduledAt: at(1_000),
          context: testContext,
          ...(persons === undefined ? {} : { persons }),
        });
      await schedule([held("c-1", "1")]);
      await schedule([held("c-1", "2")]);
      expect((await scheduler.list())[0]?.persons).toEqual([held("c-1", "2")]);
      await schedule();
      expect((await scheduler.list())[0]).not.toHaveProperty("persons");
      expect(await scheduler.forget("c-1")).toEqual([]);
    });

    it("replaces a command by one that names a person under two keys, and forgets it", async () => {
      const persons = [held("c-1", "1"), held("c-1", "2")];
      for (const total of [1, 2, 3]) {
        const command = testCommand("1", { total });
        await scheduler.schedule({
          dedupeKey: "a",
          command,
          executeAt: at(1_000),
          scheduledAt: at(1_000),
          context: testContext,
          persons,
        });
        expect(await scheduler.list()).toMatchObject([{ command, persons }]);
      }
      expect(await scheduler.forget("c-1")).toHaveLength(1);
    });

    it("reseals a command in place, claimed or not, keeping its time, attempts and claim", async () => {
      const payload = { email: "ada@example.com", note: 1 };
      const sealed = { email: testSealedValue("c-1", "1"), note: 1 };
      await scheduler.schedule({
        dedupeKey: "a",
        command: testCommand("1", payload),
        executeAt: at(1_000),
        scheduledAt: at(1_000),
        context: testContext,
      });
      await scheduler.schedule({
        dedupeKey: "b",
        command: testCommand("2", payload),
        executeAt: at(2_000),
        scheduledAt: at(2_000),
        context: testContext,
      });
      const claimed = claimOf(
        await scheduler.claimDue({ now: at(1_000), limit: 10, leaseMs: 60_000 }),
        "a",
      );
      await scheduler.fail({ claim: claimed, error: "boom", retryAt: at(1_500) });
      const retried = claimOf(
        await scheduler.claimDue({ now: at(1_500), limit: 10, leaseMs: 60_000 }),
        "a",
      );
      for (const dedupeKey of ["a", "b"]) {
        await scheduler.reseal({
          dedupeKey,
          from: payload,
          payload: sealed,
          persons: [held("c-1", "1")],
        });
      }
      await scheduler.reseal({
        dedupeKey: "missing",
        from: payload,
        payload: sealed,
        persons: [held("c-1", "1")],
      });

      expect(await scheduler.list()).toEqual([
        {
          dedupeKey: "a",
          command: testCommand("1", sealed),
          executeAt: at(1_500).toISOString(),
          scheduledAt: at(1_000).toISOString(),
          schemaVersion: 1,
          context: testContext,
          attempts: 1,
          persons: [held("c-1", "1")],
        },
        {
          dedupeKey: "b",
          command: testCommand("2", sealed),
          executeAt: at(2_000).toISOString(),
          scheduledAt: at(2_000).toISOString(),
          schemaVersion: 1,
          context: testContext,
          attempts: 0,
          persons: [held("c-1", "1")],
        },
      ]);
      expect(await scheduler.claimDue({ now: at(1_500), limit: 10, leaseMs: 60_000 })).toEqual([]);
      expect(
        (await scheduler.listByPerson({ person: "c-1" })).map((entry) => entry.dedupeKey),
      ).toEqual(["a", "b"]);
      await scheduler.complete(retried);
      expect((await scheduler.forget("c-1")).map((entry) => entry.dedupeKey)).toEqual(["b"]);
      expect(await scheduler.list()).toEqual([]);
    });

    it("reseals a command only while it still holds the payload it was read with", async () => {
      const read = { email: "ada@example.com" };
      const newer = { email: "grace@example.com" };
      const schedule = (payload: unknown) =>
        scheduler.schedule({
          dedupeKey: "a",
          command: testCommand("1", payload),
          executeAt: at(1_000),
          scheduledAt: at(1_000),
          context: testContext,
        });
      await schedule(read);
      await schedule(newer);
      await scheduler.reseal({
        dedupeKey: "a",
        from: read,
        payload: { email: testSealedValue("c-1", "1") },
        persons: [held("c-1", "1")],
      });
      const [kept] = await scheduler.list();
      expect(kept?.command.payload).toEqual(newer);
      expect(kept).not.toHaveProperty("persons");
      expect(await scheduler.listByPerson({ person: "c-1" })).toEqual([]);
      await scheduler.reseal({ dedupeKey: "a", from: newer, payload: { email: "x" }, persons: [] });
      const [rewritten] = await scheduler.list();
      expect(rewritten?.command.payload).toEqual({ email: "x" });
      expect(rewritten).not.toHaveProperty("persons");
    });

    it("rewrites a command in another schema version only while it still holds the one it was read in", async () => {
      const stored = { mail: "ada@example.com" };
      const schedule = (schemaVersion: number) =>
        scheduler.schedule({
          dedupeKey: "a",
          command: testCommand("1", stored),
          executeAt: at(1_000),
          scheduledAt: at(1_000),
          schemaVersion,
          context: testContext,
        });
      const rewrite = (from: number) =>
        scheduler.reseal({
          dedupeKey: "a",
          from: stored,
          payload: { email: testSealedValue("c-1", "1") },
          persons: [held("c-1", "1")],
          schemaVersion: { from, to: 3 },
        });
      await schedule(1);
      await rewrite(2);
      expect(await scheduler.list()).toMatchObject([
        { command: { payload: stored }, schemaVersion: 1 },
      ]);
      await rewrite(1);
      const [rewritten] = await scheduler.list();
      expect(rewritten).toMatchObject({
        command: { payload: { email: testSealedValue("c-1", "1") } },
        schemaVersion: 3,
        attempts: 0,
        persons: [held("c-1", "1")],
      });
      await schedule(2);
      await rewrite(1);
      expect(await scheduler.list()).toMatchObject([
        { command: { payload: stored }, schemaVersion: 2 },
      ]);
    });

    it("scans every command by key, by code point, claimed or not, a page at a time", async () => {
      for (const [index, dedupeKey] of ["b", "\u{1F600}", "a", "！", "B"].entries()) {
        await scheduler.schedule({
          dedupeKey,
          command: testCommand(dedupeKey),
          executeAt: at(5_000 - index * 1_000),
          scheduledAt: at(500),
          context: testContext,
          ...(dedupeKey === "a" ? { persons: [held("c-1", "1")] } : {}),
        });
      }
      await scheduler.claimDue({ now: at(10_000), limit: 1, leaseMs: 60_000 });
      const keysOf = (page: readonly ScheduledCommand[]) => page.map((entry) => entry.dedupeKey);
      expect(keysOf(await scheduler.scan({ limit: 10 }))).toEqual([
        "B",
        "a",
        "b",
        "！",
        "\u{1F600}",
      ]);
      expect(keysOf(await scheduler.scan({ limit: 2 }))).toEqual(["B", "a"]);
      expect(keysOf(await scheduler.scan({ after: "a", limit: 2 }))).toEqual(["b", "！"]);
      expect(keysOf(await scheduler.scan({ after: "！", limit: 2 }))).toEqual(["\u{1F600}"]);
      expect(await scheduler.scan({ after: "\u{1F600}", limit: 2 })).toEqual([]);
      expect(keysOf(await scheduler.scan({ after: "", limit: 1 }))).toEqual(["B"]);
      expect((await scheduler.scan({ limit: 10 }))[1]).toEqual({
        dedupeKey: "a",
        command: testCommand("a"),
        executeAt: at(3_000).toISOString(),
        scheduledAt: at(500).toISOString(),
        schemaVersion: 1,
        context: testContext,
        attempts: 0,
        persons: [held("c-1", "1")],
      });
    });

    it("lists pending commands ordered by execution time with paging", async () => {
      await scheduler.schedule({
        dedupeKey: "b",
        command: testCommand("2"),
        executeAt: at(2_000),
        scheduledAt: at(2_000),
        context: testContext,
      });
      await scheduler.schedule({
        dedupeKey: "a",
        command: testCommand("1"),
        executeAt: at(1_000),
        scheduledAt: at(1_000),
        context: testContext,
      });
      await scheduler.schedule({
        dedupeKey: "c",
        command: testCommand("3"),
        executeAt: at(3_000),
        scheduledAt: at(3_000),
        context: testContext,
      });
      expect((await scheduler.list()).map((entry) => entry.dedupeKey)).toEqual(["a", "b", "c"]);
      expect(
        (await scheduler.list({ limit: 1, offset: 1 })).map((entry) => entry.dedupeKey),
      ).toEqual(["b"]);
    });
  });
};
