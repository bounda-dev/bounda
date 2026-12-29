import { describe, expect, it } from "vitest";
import type { CheckpointStore } from "../../adapter/storage/checkpoint-store.ts";
import type { EventStore } from "../../adapter/storage/event-store.ts";
import type { ForgetLedger, ForgetLedgerMark } from "../../adapter/storage/forget-ledger.ts";
import { fenceError } from "../../adapter/storage/tenant-fence.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import { DEFAULT_TENANT } from "../personal-data/tenant-keys.ts";
import { createRecordingLogger } from "../test-support.ts";
import {
  createRestoreWatch,
  type Declared,
  type DeclareRestoreOptions,
  GENERATION_INTERVAL_MS,
  RESTORE_COUNT_MARK,
  RESTORE_COVERED,
  RESTORE_DECLARING,
  RESTORE_DECLARING_AT,
  RESTORE_GENERATION,
  RESTORE_HANDLED,
  RESTORE_MARK,
  RESTORE_RECOUNTED_MARK,
  RESTORE_UNCLAIMED,
  RESTORES_FOUND,
  type Restored,
} from "./restores.ts";

const at = (ms: number) => new Date(Date.parse("2026-01-01T00:00:00.000Z") + ms);

const highestOf = async (ledger: Pick<ForgetLedger, "readMark">, name: string): Promise<number> =>
  (await ledger.readMark(name))[0]?.value ?? 0;

const raiseTo = (ledger: Pick<ForgetLedger, "raiseMark">, name: string, value: number) =>
  ledger.raiseMark(name, { value, raisedAt: at(0).toISOString() });

const setUp = async (
  options: {
    readonly marks?: boolean;
    // The milliseconds the clock reads, `0` unless given.
    readonly now?: () => number;
    // The position of the stream's newest event, the `stream` returned unless given.
    readonly head?: () => number;
    readonly wrap?: (store: CheckpointStore) => CheckpointStore;
    readonly ledger?: (ledger: ForgetLedger) => Pick<ForgetLedger, "readMark" | "raiseMark">;
  } = {},
) => {
  const { checkpointStore } = await memory().createStorage();
  const ledger = await memory().createForgetLedger({ tenant: DEFAULT_TENANT });
  const { logger, entries } = createRecordingLogger("omit");
  const stream = { head: 0 };
  const watchOver = () =>
    createRestoreWatch({
      checkpoints: options.wrap?.(checkpointStore) ?? checkpointStore,
      events: {
        lastPosition: async () => options.head?.() ?? stream.head,
        readAll: async () => [],
      },
      marks: options.marks === false ? null : (options.ledger?.(ledger) ?? ledger),
      clock: { now: () => at(options.now?.() ?? 0) },
      logger,
    });
  return { checkpointStore, ledger, entries, stream, watchOver };
};

// What `Adapter.restore` leaves: the copy counted past the database, for the first to take.
const restoredInPlace = async (store: CheckpointStore, restores: number) => {
  await store.set(RESTORES_FOUND, restores);
  await store.set(RESTORE_GENERATION, 7);
  await store.set(RESTORE_UNCLAIMED, restores);
};

describe("createRestoreWatch", () => {
  it("moves the generation at most once an interval", async () => {
    const { checkpointStore, watchOver } = await setUp({ marks: false });
    const watch = watchOver();
    await watch.check(at(0), { active: true });
    await watch.check(at(GENERATION_INTERVAL_MS - 1), { active: true });
    expect(await checkpointStore.get(RESTORE_GENERATION)).toBe(1);
    await watch.check(at(GENERATION_INTERVAL_MS));
    expect(await checkpointStore.get(RESTORE_GENERATION)).toBe(2);
  });

  it("moves no generation without activity, at a first check as at any other", async () => {
    const { checkpointStore, watchOver } = await setUp({ marks: false });
    const watch = watchOver();
    await watch.check(at(0));
    await watch.check(at(GENERATION_INTERVAL_MS));
    expect(await checkpointStore.get(RESTORE_GENERATION)).toBe(0);
  });

  it("moves the generation past the mark on a restore found while running, so the next start counts it no more", async () => {
    const { checkpointStore, ledger, watchOver } = await setUp();
    const watch = watchOver();
    await watch.start();
    for (let round = 0; round < 4; round += 1) {
      await watch.check(at(round * GENERATION_INTERVAL_MS), { active: true });
    }
    expect(await highestOf(ledger, RESTORE_MARK)).toBe(4);
    // Another instance moved the generation further, and the mark with it.
    await raiseTo(ledger, RESTORE_MARK, 9);
    await checkpointStore.set(RESTORE_GENERATION, 1);
    expect(await watch.check(at(4 * GENERATION_INTERVAL_MS))).toEqual({ first: true });
    await watch.settled();
    expect(await checkpointStore.get(RESTORE_GENERATION)).toBeGreaterThan(9);
    expect(await watchOver().start()).toBeNull();
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(1);
  });

  it("counts a restore found while running though the mark cannot be read, and moves past the mark once it can", async () => {
    let down = false;
    const { checkpointStore, ledger, entries, stream, watchOver } = await setUp({
      ledger: (store) => ({
        readMark: async (name) => {
          if (down) throw new Error("ledger is down");
          return store.readMark(name);
        },
        raiseMark: (name, mark) => store.raiseMark(name, mark),
      }),
    });
    const watch = watchOver();
    await watch.start();
    for (let round = 0; round < 4; round += 1) {
      await watch.check(at(round * GENERATION_INTERVAL_MS), { active: true });
    }
    // Another instance moved the generation further, and the mark with it.
    await raiseTo(ledger, RESTORE_MARK, 9);
    await checkpointStore.set(RESTORE_GENERATION, 1);
    down = true;
    expect(await watch.check(at(4 * GENERATION_INTERVAL_MS))).toEqual({ first: true });
    expect(entries).toContainEqual({
      level: "error",
      message: "the forget ledger's mark could not be read",
      fields: expect.objectContaining({ errorName: "Error" }),
    });
    const counted = await checkpointStore.get(RESTORE_GENERATION);
    expect(counted).toBeLessThan(9);
    // Moved nowhere while the mark cannot be read: not by what handling the restore committed, a
    // stop, nor an active app.
    stream.head += 1;
    await watch.settled();
    await watch.flush();
    expect(await watch.check(at(5 * GENERATION_INTERVAL_MS), { active: true })).toBeNull();
    expect(await checkpointStore.get(RESTORE_GENERATION)).toBe(counted);
    down = false;
    expect(await watch.check(at(6 * GENERATION_INTERVAL_MS))).toBeNull();
    const lifted = await checkpointStore.get(RESTORE_GENERATION);
    expect(lifted).toBe(10);
    expect(await highestOf(ledger, RESTORE_MARK)).toBeLessThanOrEqual(lifted);
    // Down again, it moves nothing: a mark it cannot read may stand past the database.
    down = true;
    expect(await watch.check(at(7 * GENERATION_INTERVAL_MS), { active: true })).toBeNull();
    expect(await checkpointStore.get(RESTORE_GENERATION)).toBe(lifted);
    down = false;
    expect(await watch.check(at(8 * GENERATION_INTERVAL_MS))).toBeNull();
    expect(await checkpointStore.get(RESTORE_GENERATION)).toBe(lifted + 1);
    expect(await watchOver().start()).toBeNull();
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(1);
  });

  it("counts a restore made again while the mark could not be read, past the mark once it can", async () => {
    let down = false;
    const { checkpointStore, ledger, watchOver } = await setUp({
      ledger: (store) => ({
        readMark: async (name) => {
          if (down) throw new Error("ledger is down");
          return store.readMark(name);
        },
        raiseMark: (name, mark) => store.raiseMark(name, mark),
      }),
    });
    const watch = watchOver();
    await watch.start();
    for (let round = 0; round < 4; round += 1) {
      await watch.check(at(round * GENERATION_INTERVAL_MS), { active: true });
    }
    await raiseTo(ledger, RESTORE_MARK, 9);
    await checkpointStore.set(RESTORE_GENERATION, 1);
    down = true;
    await watch.check(at(4 * GENERATION_INTERVAL_MS));
    // Another copy put back before the ledger answers again.
    await checkpointStore.set(RESTORE_GENERATION, 0);
    down = false;
    expect(await watch.check(at(5 * GENERATION_INTERVAL_MS))).toEqual({ first: true });
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(2);
    expect(await checkpointStore.get(RESTORE_GENERATION)).toBeGreaterThan(9);
  });

  it("raises again, on the next check, a mark the ledger did not take, and nothing once it did", async () => {
    let refusing = true;
    let raises = 0;
    const { ledger, entries, watchOver } = await setUp({
      ledger: (store) => ({
        readMark: (name) => store.readMark(name),
        raiseMark: async (name, mark) => {
          raises += 1;
          if (refusing) throw new Error("ledger is down");
          await store.raiseMark(name, mark);
        },
      }),
    });
    const watch = watchOver();
    await watch.start();
    await watch.check(at(0), { active: true });
    expect(await highestOf(ledger, RESTORE_MARK)).toBe(0);
    expect(entries.map(({ message }) => message)).toContain(
      "the forget ledger's mark could not be raised",
    );
    refusing = false;
    // Nothing written since: only the mark that failed is raised.
    await watch.check(at(1));
    expect(await highestOf(ledger, RESTORE_MARK)).toBe(1);
    const raised = raises;
    await watch.check(at(2));
    expect(raises).toBe(raised);
  });

  it("keeps raising a mark it could not raise, though a lower one went through since", async () => {
    let refusing = false;
    const { checkpointStore, ledger, watchOver } = await setUp({
      ledger: (store) => ({
        readMark: (name) => store.readMark(name),
        raiseMark: async (name, mark) => {
          if (refusing) throw new Error("ledger is down");
          await store.raiseMark(name, mark);
        },
      }),
    });
    const watch = watchOver();
    await watch.start();
    await watch.check(at(0), { active: true });
    refusing = true;
    await watch.check(at(GENERATION_INTERVAL_MS), { active: true });
    expect(await checkpointStore.get(RESTORE_GENERATION)).toBe(2);
    refusing = false;
    // Another instance raised it lower meanwhile.
    await raiseTo(ledger, RESTORE_MARK, 1);
    expect(await highestOf(ledger, RESTORE_MARK)).toBe(1);
    expect(await watch.check(at(2 * GENERATION_INTERVAL_MS))).toBeNull();
    expect(await highestOf(ledger, RESTORE_MARK)).toBe(2);
  });

  it("keeps raising a mark it could not raise, though it raised a lower one at a stop since", async () => {
    let refusing = false;
    const { checkpointStore, ledger, watchOver } = await setUp({
      ledger: (store) => ({
        readMark: (name) => store.readMark(name),
        raiseMark: async (name, mark) => {
          if (refusing && mark.value === 2) throw new Error("ledger is down");
          await store.raiseMark(name, mark);
        },
      }),
    });
    const watch = watchOver();
    await watch.start();
    await watch.check(at(0), { active: true });
    refusing = true;
    await watch.check(at(GENERATION_INTERVAL_MS), { active: true });
    expect(await checkpointStore.get(RESTORE_GENERATION)).toBe(2);
    // Another instance counted a copy from before that move, which the stop raises the mark to.
    await checkpointStore.set(RESTORE_GENERATION, 1);
    await checkpointStore.set(RESTORES_FOUND, 1);
    await checkpointStore.set(RESTORE_COVERED, 100);
    await watch.flush();
    refusing = false;
    await watch.check(at(2 * GENERATION_INTERVAL_MS));
    expect(await highestOf(ledger, RESTORE_MARK)).toBe(2);
  });

  it("raises again a mark the ledger did not take at the time it first raised it, though a stop tried it since", async () => {
    const state = { now: 0, refusing: false };
    const { ledger, watchOver } = await setUp({
      now: () => state.now,
      ledger: (store) => ({
        readMark: (name) => store.readMark(name),
        raiseMark: async (name, mark) => {
          if (state.refusing) throw new Error("ledger is down");
          await store.raiseMark(name, mark);
        },
      }),
    });
    const watch = watchOver();
    await watch.start();
    state.refusing = true;
    state.now = 1_000;
    await watch.check(at(state.now), { active: true });
    state.now = 2_000;
    await watch.flush();
    state.refusing = false;
    state.now = 3_000;
    await watch.check(at(state.now));
    expect((await ledger.readMark(RESTORE_MARK)).filter(({ value }) => value === 1)).toEqual([
      { value: 1, raisedAt: at(1_000).toISOString() },
    ]);
  });

  it("counts a restore made in place past every restore the ledger counted, found at start or while running, once", async () => {
    for (const where of ["start", "check"] as const) {
      const { checkpointStore, ledger, watchOver } = await setUp();
      const watch = watchOver();
      await watch.start();
      await raiseTo(ledger, RESTORE_COUNT_MARK, 5);
      await restoredInPlace(checkpointStore, 2);
      const finding = where === "start" ? watchOver() : watch;
      const found =
        where === "start" ? await finding.start() : await finding.check(at(1), { active: true });
      expect(found).toEqual({ first: true });
      // Covered as found, before it is settled: what the reconciliation reads next was written before.
      expect(await checkpointStore.get(RESTORE_COVERED)).toBe(at(0).getTime());
      await finding.settled();
      expect(await checkpointStore.get(RESTORES_FOUND)).toBe(6);
      expect(await highestOf(ledger, RESTORE_COUNT_MARK)).toBe(6);
      if (where === "check") expect(await watch.check(at(2))).toBeNull();
    }
  });

  it("counts a restore once when two instances find it at the same moment, and then nothing more", async () => {
    const { checkpointStore, watchOver } = await setUp({ marks: false });
    const one = watchOver();
    const other = watchOver();
    await one.check(at(0), { active: true });
    await other.check(at(0), { active: true });
    await checkpointStore.set(RESTORE_GENERATION, 0);
    const found = await Promise.all([one.check(at(1)), other.check(at(1))]);
    expect(found.map((each) => each?.first).sort()).toEqual([false, true]);
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(1);
    expect(await Promise.all([one.check(at(2)), other.check(at(2))])).toEqual([null, null]);
  });

  it.each([true, false])(
    "finds at start a restore counted in place, and takes it once a start went through, counting it no more (ledger: %s)",
    async (marks) => {
      const { checkpointStore, watchOver } = await setUp({ marks });
      await restoredInPlace(checkpointStore, 3);
      // A start that fails before it went through leaves it for the next.
      expect(await watchOver().start()).toEqual({ first: true });
      const through = watchOver();
      expect(await through.start()).toEqual({ first: true });
      await through.settled();
      await through.settled();
      expect(await checkpointStore.get(RESTORES_FOUND)).toBe(3);
      expect(await checkpointStore.get(RESTORE_UNCLAIMED)).toBe(0);
      expect(await watchOver().start()).toBeNull();
    },
  );

  it("still counts at start a restore the ledger's mark tells, over a restore counted in place the copy held", async () => {
    const { checkpointStore, ledger, watchOver } = await setUp();
    await restoredInPlace(checkpointStore, 3);
    await raiseTo(ledger, RESTORE_MARK, 20);
    const watch = watchOver();
    expect(await watch.start()).toEqual({ first: true });
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(4);
    await watch.settled();
    expect(await watchOver().start()).toBeNull();
  });

  it("takes nothing once a start found nothing, and logs a store it could not take it in", async () => {
    const { checkpointStore, entries, watchOver } = await setUp({
      marks: false,
      wrap: (store) => ({
        ...store,
        compareAndSet: async (subscriber, expected, position) => {
          if (subscriber === RESTORE_UNCLAIMED) throw new Error("store is down");
          return store.compareAndSet(subscriber, expected, position);
        },
      }),
    });
    const nothing = watchOver();
    expect(await nothing.start()).toBeNull();
    await nothing.settled();
    expect(entries).toEqual([]);
    await restoredInPlace(checkpointStore, 2);
    const found = watchOver();
    await found.start();
    await found.settled();
    expect(entries).toEqual([
      expect.objectContaining({
        level: "error",
        message: "the restore handled could not be taken",
        fields: expect.objectContaining({ errorName: "Error" }),
      }),
    ]);
  });

  it("lets one running instance take a restore counted in place, the others finding it after", async () => {
    const { checkpointStore, watchOver } = await setUp({ marks: false });
    const one = watchOver();
    const other = watchOver();
    await one.check(at(0));
    await other.check(at(0));
    await restoredInPlace(checkpointStore, 1);
    const found = await Promise.all([one.check(at(1)), other.check(at(1))]);
    expect(found.map((each) => each?.first).sort()).toEqual([false, true]);
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(1);
  });

  it("lets no running instance take a count a copy left behind, the restore it finds being another", async () => {
    const { checkpointStore, watchOver } = await setUp({ marks: false });
    const watch = watchOver();
    await watch.check(at(0));
    await checkpointStore.set(RESTORES_FOUND, 2);
    await checkpointStore.set(RESTORE_UNCLAIMED, 1);
    expect(await watch.check(at(1))).toEqual({ first: false });
    expect(await checkpointStore.get(RESTORE_UNCLAIMED)).toBe(1);
    expect(await checkpointStore.get(RESTORE_COVERED)).toBe(0);
  });

  it("takes nothing a copy of an older count left behind", async () => {
    const { checkpointStore, watchOver } = await setUp({ marks: false });
    await checkpointStore.set(RESTORES_FOUND, 4);
    await checkpointStore.set(RESTORE_UNCLAIMED, 3);
    expect(await watchOver().start()).toBeNull();
    expect(await checkpointStore.get(RESTORE_UNCLAIMED)).toBe(3);
  });

  it("logs a store it could not read, and finds nothing", async () => {
    const { entries, watchOver } = await setUp({
      marks: false,
      wrap: (store) => ({ ...store, get: () => Promise.reject(new Error("store is down")) }),
    });
    const watch = watchOver();
    expect(await watch.check(at(0))).toBeNull();
    expect(await watch.start()).toBeNull();
    expect(entries).toEqual([
      {
        level: "error",
        message: "the database could not be checked for a restore",
        fields: expect.objectContaining({ errorName: "Error" }),
      },
      {
        level: "error",
        message: "the database could not be compared with the forget ledger's mark",
        fields: expect.objectContaining({ errorName: "Error" }),
      },
    ]);
  });

  it("finds at start a copy restored while the app was stopped, from the ledger's mark", async () => {
    const { checkpointStore, ledger, watchOver } = await setUp();
    const running = watchOver();
    expect(await running.start()).toBeNull();
    const copy = await checkpointStore.get(RESTORE_GENERATION);
    await running.check(at(0), { active: true });
    await running.check(at(GENERATION_INTERVAL_MS), { active: true });
    await running.flush();
    expect(await highestOf(ledger, RESTORE_MARK)).toBe(2);
    await checkpointStore.set(RESTORE_GENERATION, copy);
    const restarted = watchOver();
    expect(await restarted.start()).toEqual({ first: true });
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(1);
    expect(await checkpointStore.get(RESTORE_GENERATION)).toBe(3);
    expect(await highestOf(ledger, RESTORE_MARK)).toBe(3);
    expect(await watchOver().start()).toBeNull();
  });

  it("raises the mark with every move of the generation, and moves it on a stop after recent writes", async () => {
    const { ledger, stream, watchOver } = await setUp();
    const watch = watchOver();
    await watch.start();
    await watch.check(at(1), { active: true });
    expect(await highestOf(ledger, RESTORE_MARK)).toBe(1);
    await watch.check(at(2), { active: true });
    expect(await highestOf(ledger, RESTORE_MARK)).toBe(1);
    await watch.flush();
    expect(await highestOf(ledger, RESTORE_MARK)).toBe(2);
    await watch.flush();
    expect(await highestOf(ledger, RESTORE_MARK)).toBe(2);
    stream.head = 4;
    await watch.flush();
    expect(await highestOf(ledger, RESTORE_MARK)).toBe(3);
  });

  it("compares with the mark later when the ledger could not be read at start, moving nothing meanwhile", async () => {
    let down = true;
    const { checkpointStore, ledger, entries, watchOver } = await setUp({
      ledger: (inner) => ({
        readMark: (name) => (down ? Promise.reject(new Error("down")) : inner.readMark(name)),
        raiseMark: (name, mark) => inner.raiseMark(name, mark),
      }),
    });
    await raiseTo(ledger, RESTORE_MARK, 5);
    const watch = watchOver();
    expect(await watch.start()).toBeNull();
    expect(entries.map(({ message }) => message)).toEqual([
      "the forget ledger's mark could not be read",
    ]);
    expect(await watch.check(at(1), { active: true })).toBeNull();
    expect(await checkpointStore.get(RESTORE_GENERATION)).toBe(0);
    await watch.flush();
    expect(await highestOf(ledger, RESTORE_MARK)).toBe(5);
    down = false;
    expect(await watch.check(at(2))).toEqual({ first: true });
    expect(await checkpointStore.get(RESTORE_GENERATION)).toBe(6);
  });

  it("logs a mark it could not raise, and goes on", async () => {
    const { entries, watchOver } = await setUp({
      ledger: (inner) => ({
        readMark: (name) => inner.readMark(name),
        raiseMark: () => Promise.reject(new Error("down")),
      }),
    });
    const watch = watchOver();
    expect(await watch.start()).toBeNull();
    await watch.flush();
    const refused = {
      level: "error",
      message: "the forget ledger's mark could not be raised",
      fields: expect.objectContaining({ errorName: "Error" }),
    };
    expect(entries).toEqual([refused, refused]);
  });

  it("declares a restore, the first, and raises the mark past it", async () => {
    const { checkpointStore, ledger, watchOver } = await setUp();
    const watch = watchOver();
    await watch.start();
    expect(await watch.declare()).toEqual({ first: true, counted: true });
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(1);
    expect(await checkpointStore.get(RESTORE_GENERATION)).toBe(1);
    expect(await highestOf(ledger, RESTORE_MARK)).toBe(1);
  });

  it("touches no ledger and logs nothing without one, and moves on past a restore it found", async () => {
    const { checkpointStore, entries, watchOver } = await setUp({ marks: false });
    const watch = watchOver();
    expect(await watch.start()).toBeNull();
    await watch.check(at(1), { active: true });
    await watch.flush();
    await checkpointStore.set(RESTORE_GENERATION, 0);
    expect(await watch.check(at(2))).toEqual({ first: true });
    await watch.settled();
    const counted = await checkpointStore.get(RESTORE_GENERATION);
    await watch.check(at(2 + GENERATION_INTERVAL_MS), { active: true });
    expect(await checkpointStore.get(RESTORE_GENERATION)).toBe(counted + 1);
    expect(entries).toEqual([]);
  });

  it("raises nothing on a flush before the mark could be read", async () => {
    let raises = 0;
    const { watchOver } = await setUp({
      ledger: () => ({
        readMark: () => Promise.reject(new Error("down")),
        raiseMark: async () => {
          raises += 1;
        },
      }),
    });
    const watch = watchOver();
    await watch.start();
    await watch.flush();
    expect(raises).toBe(0);
  });

  it("declares a restore past the count it read, which the database may have taken back", async () => {
    const { checkpointStore, watchOver } = await setUp({ marks: false });
    const watch = watchOver();
    await checkpointStore.set(RESTORES_FOUND, 4);
    await watch.check(at(0));
    await checkpointStore.set(RESTORES_FOUND, 2);
    expect(await watch.declare()).toEqual({ first: true, counted: true });
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(5);
  });

  it("moves nothing on a stop without a write since the last move, and logs a stream it cannot read", async () => {
    let down = false;
    const { checkpointStore } = await memory().createStorage();
    const ledger = await memory().createForgetLedger({ tenant: DEFAULT_TENANT });
    const { logger, entries } = createRecordingLogger("omit");
    const watch = createRestoreWatch({
      checkpoints: checkpointStore,
      events: {
        lastPosition: async () => {
          if (down) throw new Error("down");
          return 0;
        },
        readAll: async () => [],
      },
      marks: ledger,
      clock: { now: () => at(0) },
      logger,
    });
    await watch.start();
    await watch.check(at(0), { active: true });
    await watch.flush();
    expect(await checkpointStore.get(RESTORE_GENERATION)).toBe(1);
    down = true;
    await watch.flush();
    expect(entries).toEqual([
      {
        level: "error",
        message: "the database could not be checked for a restore",
        fields: expect.objectContaining({ errorName: "Error" }),
      },
    ]);
  });

  it("prunes the generation's mark at most once a minute as it moves, and logs a prune that fails without failing the move", async () => {
    const { checkpointStore } = await memory().createStorage();
    const ledger = await memory().createForgetLedger({ tenant: DEFAULT_TENANT });
    const { logger, entries } = createRecordingLogger("omit");
    const pruned: number[] = [];
    let refusing = false;
    let now = 0;
    const stream = { head: 0 };
    const watch = createRestoreWatch({
      checkpoints: checkpointStore,
      events: { lastPosition: async () => stream.head, readAll: async () => [] },
      marks: {
        readMark: (name) => ledger.readMark(name),
        raiseMark: (name, mark) => ledger.raiseMark(name, mark),
        pruneMarks: async (name, before) => {
          if (refusing) throw new Error("the ledger is down");
          pruned.push(Date.parse(before) - at(0).getTime());
          expect(name).toBe(RESTORE_MARK);
          await ledger.pruneMarks?.(name, before);
        },
      },
      clock: { now: () => at(now) },
      logger,
    });
    await watch.start();
    expect(pruned).toEqual([0]);
    for (const step of [GENERATION_INTERVAL_MS, 55_000, 60_000]) {
      now = step;
      stream.head += 1;
      await watch.check(at(now));
    }
    // Pruned at the start, then once a minute had passed since, not before.
    expect(pruned).toEqual([0, 60_000]);
    expect((await ledger.readMark(RESTORE_MARK)).map(({ value }) => value)).toEqual([3, 2]);
    refusing = true;
    now = 120_000;
    stream.head += 1;
    await watch.check(at(now));
    expect(await highestOf(ledger, RESTORE_MARK)).toBe(4);
    expect(entries).toEqual([
      {
        level: "error",
        message: "the forget ledger's marks could not be pruned",
        fields: expect.objectContaining({ errorName: "Error" }),
      },
    ]);
  });

  it("covers at start a restore counted in place it found without a ledger, before it is settled", async () => {
    const { checkpointStore, watchOver } = await setUp({ marks: false });
    await restoredInPlace(checkpointStore, 1);
    const watch = watchOver();
    expect(await watch.start()).toEqual({ first: true });
    expect(await checkpointStore.get(RESTORE_COVERED)).toBe(at(0).getTime());
    // The time it covered it at reads as its own.
    await watch.settled();
    expect(await watch.check(at(0))).toBeNull();
  });
});

// A stream whose history a test rewrites, as a restore does: positions come back with other ids.
const rewritable = () => {
  let events: { id: string; position: number }[] = [];
  let reads = 0;
  return {
    events: {
      lastPosition: async () => events.at(-1)?.position ?? 0,
      readAll: async ({ afterPosition, limit }: { afterPosition: number; limit: number }) => {
        reads += 1;
        return events
          .filter(({ position }) => position > afterPosition)
          .slice(0, limit) as unknown as StoredEvent[];
      },
    },
    append: (...ids: string[]) => {
      for (const id of ids) events.push({ id, position: (events.at(-1)?.position ?? 0) + 1 });
    },
    // Positions may skip, as a sequence does after a rollback.
    skip: (count: number) => {
      const last = events.at(-1)?.position ?? 0;
      events.push({ id: `skipped-${last}`, position: last + count + 1 });
    },
    restore: (count: number) => {
      events = events.slice(0, count);
    },
    reads: () => reads,
  };
};

const watchingEvents = async () => {
  const { checkpointStore } = await memory().createStorage();
  let held: Promise<void> = Promise.resolve();
  const found: Restored[] = [];
  const stream = rewritable();
  const { logger } = createRecordingLogger("omit");
  const watch = createRestoreWatch({
    checkpoints: checkpointStore,
    events: {
      ...stream.events,
      lastPosition: async () => {
        const last = await stream.events.lastPosition();
        await held;
        return last;
      },
      readAll: async (page) => {
        const read = await stream.events.readAll(page);
        await held;
        return read;
      },
    },
    marks: null,
    clock: { now: () => at(0) },
    logger,
    onFound: (restore) => {
      found.push(restore);
    },
  });
  // Holds back what the checks read from now on until released.
  const hold = (): (() => void) => {
    let release: () => void = () => undefined;
    held = new Promise((resolve) => {
      release = resolve;
    });
    return release;
  };
  return { checkpointStore, stream, watch, hold, found };
};

describe("createRestoreWatch, watching the newest event", () => {
  it("finds nothing while events are only appended, whatever positions they skip", async () => {
    const { stream, watch } = await watchingEvents();
    await watch.start();
    stream.append("e-1", "e-2");
    expect(await watch.check(at(0))).toBeNull();
    stream.skip(4);
    expect(await watch.check(at(1))).toBeNull();
    expect(await watch.check(at(2))).toBeNull();
  });

  it("finds a restore that took the stream back past the newest event it saw, before the generation moved", async () => {
    const { checkpointStore, stream, watch } = await watchingEvents();
    stream.append("e-1");
    await watch.start();
    stream.append("e-2");
    await watch.check(at(0));
    expect(await checkpointStore.get(RESTORE_GENERATION)).toBe(1);
    stream.append("e-3");
    // Within the interval: the generation does not move, the event does.
    await watch.check(at(1));
    stream.restore(2);
    expect(await watch.check(at(2))).toEqual({ first: true });
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(1);
    expect(await watch.check(at(3))).toBeNull();
  });

  it("finds a restore however much was written after it, as positions come back under other ids", async () => {
    const { stream, watch } = await watchingEvents();
    stream.append("e-1", "e-2");
    await watch.start();
    stream.restore(1);
    stream.append("e-2b", "e-3b");
    expect(await watch.check(at(0))).toEqual({ first: true });
    expect(await watch.check(at(1))).toBeNull();
    stream.restore(1);
    stream.append("e-2c");
    expect(await watch.check(at(2))).toEqual({ first: true });
    // Another event at the position it watched last: the restore is counted once.
    expect(await watch.check(at(3))).toBeNull();
  });

  it("watches the event at its position again after a restore that put another one there", async () => {
    const { stream, watch } = await watchingEvents();
    stream.append("e-1", "e-2");
    await watch.start();
    stream.restore(1);
    stream.append("e-2b");
    expect(await watch.check(at(0))).toEqual({ first: true });
    expect(await watch.check(at(1))).toBeNull();
  });

  it("finds a restore to an empty stream, and watches the stream again once events come", async () => {
    const { stream, watch } = await watchingEvents();
    stream.append("e-1");
    await watch.start();
    stream.restore(0);
    expect(await watch.check(at(0))).toEqual({ first: true });
    expect(await watch.check(at(1))).toBeNull();
    stream.append("e-1b");
    expect(await watch.check(at(2))).toBeNull();
    stream.restore(0);
    expect(await watch.check(at(3))).toEqual({ first: true });
  });

  it("watches an event it committed once it is newer than the one it read, and nothing older", async () => {
    const { stream, watch } = await watchingEvents();
    stream.append("e-1", "e-2");
    await watch.start();
    watch.saw({ id: "e-1", position: 1 });
    watch.saw({ id: "elsewhere", position: 2 });
    expect(await watch.check(at(0))).toBeNull();
    stream.append("forgotten");
    watch.saw({ id: "forgotten", position: 3 });
    stream.restore(2);
    expect(await watch.check(at(1))).toEqual({ first: true });
  });

  it("watches an event it committed before its first reading", async () => {
    const { stream, watch } = await watchingEvents();
    stream.append("e-1");
    watch.saw({ id: "e-1", position: 1 });
    stream.restore(0);
    await watch.check(at(0));
    expect(await watch.found()).toBe(0);
    stream.append("e-1b");
    watch.saw({ id: "e-1b", position: 1 });
    stream.restore(0);
    expect(await watch.check(at(1))).toEqual({ first: true });
  });

  it("watches the stream as it is after a restore was declared, so it is counted once", async () => {
    const { stream, watch } = await watchingEvents();
    stream.append("e-1", "e-2");
    await watch.start();
    stream.restore(1);
    expect(await watch.declare()).toEqual({ first: true, counted: true });
    expect(await watch.check(at(0))).toBeNull();
    expect(await watch.found()).toBe(1);
  });

  it("reads the stream once a check while nothing is appended", async () => {
    const { stream, watch } = await watchingEvents();
    stream.append("e-1");
    await watch.start();
    const before = stream.reads();
    await watch.check(at(0));
    expect(stream.reads() - before).toBe(1);
    stream.append("e-2");
    await watch.check(at(1));
    expect(stream.reads() - before).toBe(3);
  });

  it("moves the generation for an active caller that finds a check under way", async () => {
    const { checkpointStore, stream, watch } = await watchingEvents();
    stream.append("e-1");
    await watch.start();
    await Promise.all([watch.check(at(0)), watch.check(at(0), { active: true })]);
    expect(await checkpointStore.get(RESTORE_GENERATION)).toBe(1);
  });

  it("finds nothing when an event is committed while it checks, and watches that event from then on", async () => {
    const { stream, watch, hold, found } = await watchingEvents();
    stream.append("e-1");
    await watch.start();
    const release = hold();
    const under = watch.check(at(0));
    await new Promise(setImmediate);
    stream.append("e-2", "e-3");
    watch.saw({ id: "e-3", position: 3 });
    release();
    expect(await under).toBeNull();
    expect(found).toEqual([]);
    stream.restore(2);
    expect(await watch.check(at(1))).toEqual({ first: true });
    expect(found).toEqual([{ first: true }]);
  });

  it("tells of the restore a declaration counts, one reconciled already too, and not of one that counts nothing", async () => {
    const { stream, watch, found } = await watchingEvents();
    stream.append("e-1");
    await watch.start();
    await watch.declare();
    expect(found).toEqual([{ first: true, counted: true }]);
    await watch.settled();
    expect(await watch.declare()).toEqual({ first: true, counted: false });
    expect(found).toHaveLength(1);
    await watch.declare({ reconciled: true });
    expect(found).toHaveLength(2);
    // The same one, until it is settled.
    expect(await watch.declare()).toEqual({ first: true, counted: true });
    expect(await watch.declare({ reconciled: true })).toEqual({ first: true, counted: true });
    expect(found).toHaveLength(2);
  });

  it("rejects a check asked to vouch when the database cannot be read, and only logs the others", async () => {
    const { logger, entries } = createRecordingLogger("omit");
    const down = new Error("the database is down");
    const { checkpointStore } = await memory().createStorage();
    const watch = createRestoreWatch({
      checkpoints: checkpointStore,
      events: { lastPosition: () => Promise.reject(down), readAll: async () => [] },
      marks: null,
      clock: { now: () => at(0) },
      logger,
    });
    await expect(watch.verify(at(0))).rejects.toBe(down);
    expect(entries).toEqual([]);
    // One that shares the check with it fails apart from it.
    const [shared, vouched] = await Promise.allSettled([watch.check(at(0)), watch.verify(at(0))]);
    expect(shared).toEqual({ status: "fulfilled", value: null });
    expect(vouched).toEqual({ status: "rejected", reason: down });
    expect(entries).toHaveLength(1);
  });

  it("takes the restore it handled between two checks, so one under way counts no other", async () => {
    const { stream, watch, hold, found } = await watchingEvents();
    stream.append("e-1", "e-2");
    await watch.start();
    stream.restore(1);
    expect(await watch.check(at(0))).toEqual({ first: true });
    // What handling the restore committed.
    stream.append("forgotten-again");
    const release = hold();
    const under = watch.check(at(0));
    await new Promise(setImmediate);
    const settled = watch.settled();
    await new Promise(setImmediate);
    release();
    expect(await under).toBeNull();
    await settled;
    expect(await watch.check(at(1))).toBeNull();
    expect(found).toHaveLength(1);
    expect(await watch.found()).toBe(1);
  });

  it("never runs two checks at once, whenever a caller arrives", async () => {
    const { checkpointStore } = await memory().createStorage();
    let under = 0;
    let most = 0;
    const watch = createRestoreWatch({
      checkpoints: checkpointStore,
      events: {
        lastPosition: async () => {
          under += 1;
          most = Math.max(most, under);
          await undefined;
          under -= 1;
          return 0;
        },
        readAll: async () => [],
      },
      marks: null,
      clock: { now: () => at(0) },
      logger: silentLogger,
    });
    const checks: Promise<unknown>[] = [];
    for (let turn = 0; turn < 60; turn += 1) {
      checks.push(watch.check(at(0)));
      await undefined;
    }
    await Promise.all(checks);
    expect(most).toBe(1);
  });

  it("vouches for what a frozen tenant's database answers, which takes no move of the generation", async () => {
    const { checkpointStore } = await memory().createStorage();
    const watch = createRestoreWatch({
      checkpoints: {
        ...checkpointStore,
        compareAndSet: () =>
          Promise.reject(
            fenceError({ state: "frozen", tenant: DEFAULT_TENANT, since: at(0).toISOString() }),
          ),
      },
      events: { lastPosition: async () => 0, readAll: async () => [] },
      marks: null,
      clock: { now: () => at(0) },
      logger: silentLogger,
    });
    await watch.check(at(0), { active: true });
    await watch.verify(at(GENERATION_INTERVAL_MS));
    expect(await checkpointStore.get(RESTORE_GENERATION)).toBe(0);
  });

  it("logs that a frozen tenant's database took no move of the generation, and makes it once it thaws", async () => {
    let frozen = true;
    const refusal = fenceError({
      state: "frozen",
      tenant: DEFAULT_TENANT,
      since: at(0).toISOString(),
    });
    const { checkpointStore, entries, watchOver } = await setUp({
      marks: false,
      wrap: (store) => ({
        ...store,
        compareAndSet: (name, expected, position) =>
          frozen ? Promise.reject(refusal) : store.compareAndSet(name, expected, position),
      }),
    });
    const watch = watchOver();
    await watch.check(at(0), { active: true });
    expect(entries).toEqual([
      {
        level: "error",
        message: "the database could not be checked for a restore",
        fields: { errorName: "TenantFrozenError", errorCode: "TENANT_FROZEN" },
      },
    ]);
    frozen = false;
    // Due still, though nothing was active since.
    await watch.check(at(GENERATION_INTERVAL_MS));
    expect(await checkpointStore.get(RESTORE_GENERATION)).toBe(1);
  });

  it("leaves one counted in place for the next start when it cannot keep that it waits", async () => {
    const { checkpointStore } = await memory().createStorage();
    await restoredInPlace(checkpointStore, 3);
    let refused = true;
    const watchOver = () =>
      createRestoreWatch({
        checkpoints: checkpointStore,
        events: { lastPosition: async () => 0, readAll: async () => [] },
        marks: null,
        clock: { now: () => at(0) },
        logger: silentLogger,
        keepFound: async () => {
          if (refused) throw new Error("no write");
        },
      });
    const failing = watchOver();
    // Handled all the same; whoever handles it settles it once kept.
    expect(await failing.start()).toEqual({ first: true });
    expect(await checkpointStore.get(RESTORE_UNCLAIMED)).toBe(3);
    refused = false;
    expect(await watchOver().start()).toEqual({ first: true });
  });

  it("keeps that a restore waits before it counts it, and counts none it could not keep", async () => {
    const { checkpointStore } = await memory().createStorage();
    const counts: number[] = [];
    let refused = true;
    let head = 2;
    const watch = createRestoreWatch({
      checkpoints: checkpointStore,
      events: {
        lastPosition: async () => head,
        readAll: async () => [],
      },
      marks: null,
      clock: { now: () => at(0) },
      logger: silentLogger,
      keepFound: async () => {
        counts.push(await checkpointStore.get(RESTORES_FOUND));
        if (refused) throw new Error("no write");
      },
    });
    await watch.start();
    await watch.check(at(0), { active: true });
    await checkpointStore.set(RESTORE_GENERATION, 0);
    head = 1;
    expect(await watch.check(at(1)).catch(() => "failed")).not.toEqual({ first: true });
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(0);
    refused = false;
    expect(await watch.check(at(2))).toEqual({ first: true });
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(1);
    expect(counts).toEqual([0, 0]);
  });

  it("shares, between the callers that find a check under way, the one after it", async () => {
    const { checkpointStore, stream, watch, hold } = await watchingEvents();
    stream.append("e-1", "e-2");
    await watch.start();
    const release = hold();
    const under = watch.check(at(0));
    await new Promise(setImmediate);
    // It read the database before the restore whose copy the others read.
    stream.restore(1);
    const after = [watch.check(at(0)), watch.check(at(0), { active: true })];
    release();
    expect(await under).toBeNull();
    const [found, shared] = await Promise.all(after);
    expect(found).toEqual({ first: true });
    expect(shared).toBe(found);
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(1);
    expect(await watch.check(at(1))).toBeNull();
  });
});

describe("createRestoreWatch, declaring a restore", () => {
  it("raises the mark before it counts: a mark it cannot raise counts nothing", async () => {
    const { checkpointStore, watchOver } = await setUp({
      ledger: (inner) => ({
        readMark: (name) => inner.readMark(name),
        raiseMark: () => Promise.reject(new Error("down")),
      }),
    });
    await expect(watchOver().declare()).rejects.toThrow("down");
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(0);
    expect(await checkpointStore.get(RESTORE_DECLARING)).toBe(0);
    expect(await checkpointStore.get(RESTORE_GENERATION)).toBe(0);
  });

  it.each(["frozen", "forgotten"] as const)(
    "counts a declaration whose mark the ledger of a %s tenant refuses, which its next start raises",
    async (state) => {
      const { checkpointStore, watchOver } = await setUp({
        ledger: (inner) => ({
          readMark: (name) => inner.readMark(name),
          raiseMark: () =>
            Promise.reject(
              fenceError({ state, tenant: DEFAULT_TENANT, since: at(0).toISOString() }),
            ),
        }),
      });
      expect(await watchOver().declare()).toEqual({ first: true, counted: true });
      expect(await checkpointStore.get(RESTORES_FOUND)).toBe(1);
    },
  );

  it("finishes a declaration though its tenant is frozen while its count is told to the ledger", async () => {
    let frozen = false;
    const { checkpointStore, watchOver } = await setUp({
      wrap: (store) => ({
        ...store,
        compareAndSet: async (subscriber, expected, position) => {
          if (frozen) {
            throw fenceError({
              state: "frozen",
              tenant: DEFAULT_TENANT,
              since: at(0).toISOString(),
            });
          }
          return store.compareAndSet(subscriber, expected, position);
        },
      }),
      ledger: (inner) => ({
        readMark: (name) => inner.readMark(name),
        raiseMark: async (name, mark) => {
          await inner.raiseMark(name, mark);
          frozen ||= name === RESTORE_COUNT_MARK;
        },
      }),
    });
    // The generation moved before the declaration took its row: there already, it is not written.
    expect(await watchOver().declare()).toEqual({ first: true, counted: true });
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(1);
    expect(await checkpointStore.get(RESTORE_GENERATION)).toBe(1);
  });

  it("moves the generation past the mark, which it raises to the same", async () => {
    const { checkpointStore, ledger, watchOver } = await setUp();
    await raiseTo(ledger, RESTORE_MARK, 9);
    await checkpointStore.set(RESTORE_GENERATION, 4);
    await watchOver().declare();
    expect(await checkpointStore.get(RESTORE_GENERATION)).toBe(10);
    expect(await highestOf(ledger, RESTORE_MARK)).toBe(10);
  });

  it("finishes a declaration that failed once its row was written, counting the restore once", async () => {
    let failing = true;
    const { checkpointStore, watchOver } = await setUp({
      wrap: (store) => ({
        ...store,
        compareAndSet: async (subscriber, expected, position) => {
          if (failing && subscriber === RESTORES_FOUND) throw new Error("store is down");
          return store.compareAndSet(subscriber, expected, position);
        },
      }),
    });
    await expect(watchOver().declare()).rejects.toThrow("store is down");
    expect(await checkpointStore.get(RESTORE_DECLARING)).toBe(1);
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(0);
    failing = false;
    const again = watchOver();
    expect(await again.declare()).toEqual({ first: true, counted: true });
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(1);
    // Taken once handled, and declaring it again counts nothing more.
    expect(await checkpointStore.get(RESTORE_DECLARING)).toBe(1);
    await again.settled();
    expect(await checkpointStore.get(RESTORE_DECLARING)).toBe(0);
    expect(await watchOver().declare()).toEqual({ first: true, counted: false });
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(1);
  });

  it.each([
    ["before it was counted", 0],
    ["once it was counted", 1],
  ])(
    "finishes at the next start a declaration that stopped %s, counting the restore once",
    async (_, counted) => {
      const { checkpointStore, ledger, watchOver } = await setUp();
      // The mark it raised first, and the generation it moved to before it wrote the row.
      await raiseTo(ledger, RESTORE_MARK, 1);
      await checkpointStore.set(RESTORE_GENERATION, 1);
      await checkpointStore.set(RESTORE_DECLARING, 1);
      await checkpointStore.set(RESTORES_FOUND, counted);
      const watch = watchOver();
      expect(await watch.start()).toEqual({ first: true });
      expect(await checkpointStore.get(RESTORES_FOUND)).toBe(1);
      expect(await checkpointStore.get(RESTORE_GENERATION)).toBe(2);
      await watch.settled();
      expect(await checkpointStore.get(RESTORE_DECLARING)).toBe(0);
      expect(await watchOver().start()).toBeNull();
      expect(await checkpointStore.get(RESTORES_FOUND)).toBe(1);
    },
  );

  it("finishes, declared again on another instance, a declaration that stopped once it was counted, counting the restore once", async () => {
    const { checkpointStore, ledger, watchOver } = await setUp();
    await raiseTo(ledger, RESTORE_MARK, 1);
    await checkpointStore.set(RESTORE_GENERATION, 1);
    await checkpointStore.set(RESTORE_DECLARING, 1);
    await checkpointStore.set(RESTORES_FOUND, 1);
    expect(await watchOver().declare()).toEqual({ first: true, counted: true });
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(1);
  });

  it("raises the count of a declaration it finishes at the time it was counted", async () => {
    const state = { now: 1_000, failing: true };
    const { ledger, watchOver } = await setUp({
      now: () => state.now,
      wrap: (store) => ({
        ...store,
        compareAndSet: async (subscriber, expected, position) => {
          if (state.failing && subscriber === RESTORES_FOUND) throw new Error("store is down");
          return store.compareAndSet(subscriber, expected, position);
        },
      }),
    });
    await expect(watchOver().declare()).rejects.toThrow("store is down");
    state.failing = false;
    state.now = 5_000;
    await watchOver().declare();
    expect(await ledger.readMark(RESTORE_COUNT_MARK)).toEqual([
      { value: 1, raisedAt: at(1_000).toISOString() },
    ]);
  });

  it("raises the count of a declaration that stopped before its time was kept at the time it finishes it", async () => {
    const { checkpointStore, ledger, watchOver } = await setUp({ now: () => 5_000 });
    await checkpointStore.set(RESTORE_DECLARING, 1);
    expect(await watchOver().start()).toEqual({ first: true });
    expect(await ledger.readMark(RESTORE_COUNT_MARK)).toEqual([
      { value: 1, raisedAt: at(5_000).toISOString() },
    ]);
  });

  it("leaves a declaration of an older count a copy held to the next, which counts past it", async () => {
    const { checkpointStore, watchOver } = await setUp({ marks: false });
    await checkpointStore.set(RESTORE_DECLARING, 2);
    await checkpointStore.set(RESTORES_FOUND, 3);
    expect(await watchOver().start()).toBeNull();
    await watchOver().declare();
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(4);
    expect(await checkpointStore.get(RESTORE_DECLARING)).toBe(4);
  });

  it("counts two declarations made at once as one", async () => {
    const { checkpointStore, watchOver } = await setUp();
    const declared = await Promise.all([watchOver().declare(), watchOver().declare()]);
    expect(declared).toEqual([
      { first: true, counted: true },
      { first: true, counted: true },
    ]);
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(1);
  });

  it("declares again the restore it counted and has not settled, counting it once", async () => {
    const { checkpointStore, ledger, watchOver } = await setUp();
    await raiseTo(ledger, RESTORE_MARK, 5);
    const watch = watchOver();
    expect(await watch.start()).toEqual({ first: true });
    expect(await watch.declare()).toEqual({ first: true, counted: true });
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(1);
  });

  it("declares nothing more, for an operator, of a database that stands exactly where the last restore handled left it", async () => {
    const { checkpointStore, ledger, stream, watchOver } = await setUp();
    const first = watchOver();
    await first.start();
    await first.declare();
    stream.head = 2;
    await first.settled();
    expect(await checkpointStore.get(RESTORE_HANDLED)).not.toBe(0);
    const next = watchOver();
    await next.start();
    expect(await next.declare()).toEqual({ first: true, counted: false });
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(1);
    // The same database once the generation moved, the mark with it: still where it was left.
    await next.check(at(0), { active: true });
    expect(await next.declare()).toEqual({ first: true, counted: false });
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(1);
    // A copy of it taken before that move stands behind the mark.
    expect(await highestOf(ledger, RESTORE_MARK)).toBeGreaterThan(1);
    await checkpointStore.set(RESTORE_GENERATION, 1);
    expect(await watchOver().declare()).toEqual({ first: true, counted: true });
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(2);
  });

  it("raises the mark to the generation before it tells where the database stands, and rejects with a mark that cannot be raised", async () => {
    const { checkpointStore, ledger, stream, watchOver } = await setUp();
    await checkpointStore.set(RESTORE_GENERATION, 4);
    stream.head = 9;
    expect(await watchOver().reached()).toEqual({ generation: 4, position: 9 });
    expect(await highestOf(ledger, RESTORE_MARK)).toBe(4);
    const failing = await setUp({
      ledger: (inner) => ({
        readMark: (name) => inner.readMark(name),
        raiseMark: async () => {
          throw new Error("the ledger is down");
        },
      }),
    });
    await expect(failing.watchOver().reached()).rejects.toThrow("the ledger is down");
    const unmarked = await setUp({ marks: false });
    await unmarked.checkpointStore.set(RESTORE_GENERATION, 2);
    expect(await unmarked.watchOver().reached()).toEqual({ generation: 2, position: 0 });
  });

  it("moves the generation of a declaration past a generation it is told the database reached, though the mark reads lower", async () => {
    const { checkpointStore, watchOver } = await setUp();
    const watch = watchOver();
    await watch.start();
    expect(await watch.declare({ reconciled: true, past: 8 })).toEqual({
      first: true,
      counted: true,
    });
    expect(await checkpointStore.get(RESTORE_GENERATION)).toBe(9);
    // A declaration a copy left under way, finished past it too.
    await checkpointStore.set(RESTORE_GENERATION, 9);
    await checkpointStore.set(RESTORE_DECLARING, 3);
    await checkpointStore.set(RESTORES_FOUND, 2);
    expect(await watchOver().declare({ reconciled: true, past: 12 })).toEqual({
      first: true,
      counted: true,
    });
    expect(await checkpointStore.get(RESTORE_GENERATION)).toBe(13);
  });

  it("counts, told again, an operator's declaration of a copy taken exactly when the last restore was handled", async () => {
    const { checkpointStore, stream, watchOver } = await setUp();
    const first = watchOver();
    await first.start();
    await first.declare();
    stream.head = 2;
    await first.settled();
    const next = watchOver();
    await next.start();
    expect(await next.declare({ again: true })).toEqual({ first: true, counted: true });
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(2);
    await next.settled();
    // Where that one left it, a declaration made again counts nothing more.
    expect(await watchOver().declare()).toEqual({ first: true, counted: false });
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(2);
  });

  it("keeps where the last of two instances settling at once read the database, which a declaration made again finds", async () => {
    const { checkpointStore, ledger, stream, watchOver } = await setUp();
    const { logger } = createRecordingLogger("omit");
    const gated = () => {
      let reached: () => void = () => undefined;
      let release: () => void = () => undefined;
      const atGate = new Promise<void>((resolve) => {
        reached = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let held = false;
      const watch = createRestoreWatch({
        checkpoints: {
          get: (name) => checkpointStore.get(name),
          compareAndSet: async (name, expected, position) => {
            if (name === RESTORE_HANDLED && !held) {
              held = true;
              reached();
              await gate;
            }
            return checkpointStore.compareAndSet(name, expected, position);
          },
        },
        events: { lastPosition: async () => stream.head, readAll: async () => [] },
        marks: ledger,
        clock: { now: () => at(0) },
        logger,
      });
      return { watch, atGate, release };
    };
    const stale = gated();
    const fresh = gated();
    await Promise.all([stale.watch.declare(), fresh.watch.declare()]);
    stream.head = 2;
    const settlingStale = stale.watch.settled();
    await stale.atGate;
    stream.head = 3;
    const settlingFresh = fresh.watch.settled();
    await fresh.atGate;
    // The one that read the database first writes first; the other writes after it, again.
    stale.release();
    await settlingStale;
    fresh.release();
    await settlingFresh;
    expect(await watchOver().declare()).toEqual({ first: true, counted: false });
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(1);
  });

  it("counts an operator's declaration of a database that moved on from where the last restore handled left it", async () => {
    const { checkpointStore, stream, watchOver } = await setUp();
    const first = watchOver();
    await first.start();
    await first.declare();
    await first.settled();
    stream.head = 4;
    expect(await watchOver().declare()).toEqual({ first: true, counted: true });
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(2);
  });

  it("counts, without a ledger, an operator's declaration of a copy taken after the last restore was handled", async () => {
    const { checkpointStore } = await memory().createStorage();
    const stream = rewritable();
    const watchOver = () =>
      createRestoreWatch({
        checkpoints: checkpointStore,
        events: stream.events,
        marks: null,
        clock: { now: () => at(0) },
        logger: createRecordingLogger("omit").logger,
      });
    stream.append("e-1");
    const first = watchOver();
    await first.start();
    await first.declare();
    await first.settled();
    // Written to, copied, written to again, then put back to the copy while stopped.
    stream.append("e-2");
    stream.append("e-3");
    stream.restore(2);
    const next = watchOver();
    await next.start();
    expect(await next.declare()).toEqual({ first: true, counted: true });
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(2);
  });

  it("counts a restore the ledger tells, though the database stands where the last restore handled left it", async () => {
    const { checkpointStore, watchOver } = await setUp();
    const first = watchOver();
    await first.start();
    await first.declare();
    await first.settled();
    const next = watchOver();
    await next.start();
    expect(await next.declare({ reconciled: true })).toEqual({ first: true, counted: true });
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(2);
  });

  it("counts a restore the ledger tells to an instance that has read nothing yet", async () => {
    const { checkpointStore, watchOver } = await setUp();
    await checkpointStore.set(RESTORES_FOUND, 1);
    expect(await watchOver().declare({ reconciled: true })).toEqual({ first: true, counted: true });
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(2);
  });

  it("joins, for a restore the ledger tells, one another instance counted since this one read with fewer restores", async () => {
    const { checkpointStore, watchOver } = await setUp();
    await checkpointStore.set(RESTORES_FOUND, 2);
    await checkpointStore.set(RESTORE_COVERED, 100);
    const watch = watchOver();
    await watch.start();
    await checkpointStore.set(RESTORES_FOUND, 1);
    await checkpointStore.set(RESTORE_COVERED, 200);
    expect(await watch.declare({ reconciled: true })).toEqual({ first: false, counted: true });
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(1);
  });

  it("raises at stop what the database holds, not what it read, once another instance counted since with fewer restores", async () => {
    const state = { failing: true };
    const { checkpointStore, watchOver } = await setUp({
      ledger: (ledger) => ({
        readMark: (name) => ledger.readMark(name),
        raiseMark: async (name, mark) => {
          if (state.failing) throw new Error("down");
          await ledger.raiseMark(name, mark);
        },
      }),
    });
    await checkpointStore.set(RESTORE_GENERATION, 5);
    await checkpointStore.set(RESTORES_FOUND, 2);
    await checkpointStore.set(RESTORE_COVERED, 100);
    const watch = watchOver();
    await watch.start();
    state.failing = false;
    await checkpointStore.set(RESTORE_GENERATION, 3);
    await checkpointStore.set(RESTORES_FOUND, 1);
    await checkpointStore.set(RESTORE_COVERED, 200);
    await watch.flush();
    expect(await watchOver().start()).toBeNull();
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(1);
  });

  it("joins, for a restore the ledger tells, the one another instance counted since this one read", async () => {
    const { checkpointStore, watchOver } = await setUp();
    const watch = watchOver();
    await watch.start();
    await checkpointStore.set(RESTORES_FOUND, 1);
    expect(await watch.declare({ reconciled: true })).toEqual({ first: false, counted: true });
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(1);
    // Read since: a later one counts.
    expect(await watch.declare({ reconciled: true })).toEqual({ first: true, counted: true });
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(2);
  });

  it("tells a database apart by its newest event from where the last restore handled left it", async () => {
    const { checkpointStore } = await memory().createStorage();
    const stream = rewritable();
    const watchOver = () =>
      createRestoreWatch({
        checkpoints: checkpointStore,
        events: stream.events,
        marks: null,
        clock: { now: () => at(0) },
        logger: createRecordingLogger("omit").logger,
      });
    stream.append("e-1");
    const first = watchOver();
    await first.start();
    await first.declare();
    await first.settled();
    // A copy of the same generation and count, whose stream went another way.
    stream.restore(0);
    stream.append("e-2");
    expect(await watchOver().declare()).toEqual({ first: true, counted: true });
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(2);
  });

  it("moves the generation and the mark past what handling the restore committed, once settled", async () => {
    const { checkpointStore, ledger, stream, watchOver } = await setUp();
    const watch = watchOver();
    await watch.start();
    await watch.declare();
    expect(await checkpointStore.get(RESTORE_GENERATION)).toBe(1);
    stream.head = 3;
    await watch.settled();
    expect(await checkpointStore.get(RESTORE_GENERATION)).toBe(2);
    expect(await highestOf(ledger, RESTORE_MARK)).toBe(2);
    // And a stop after it moves nothing more.
    await watch.flush();
    expect(await checkpointStore.get(RESTORE_GENERATION)).toBe(2);
  });

  it("settles a restore a running instance counted, and nothing one found but did not count", async () => {
    const { checkpointStore, watchOver } = await setUp({ marks: false });
    const one = watchOver();
    const other = watchOver();
    await one.check(at(0), { active: true });
    await other.check(at(0), { active: true });
    await checkpointStore.set(RESTORE_GENERATION, 0);
    await one.check(at(1));
    await one.settled();
    const handled = await checkpointStore.get(RESTORE_HANDLED);
    expect(handled).not.toBe(0);
    await other.check(at(1));
    await checkpointStore.set(RESTORE_HANDLED, 0);
    await other.settled();
    expect(await checkpointStore.get(RESTORE_HANDLED)).toBe(0);
  });

  it("settles a restore a running instance took in place, as one it handled", async () => {
    const { checkpointStore, watchOver } = await setUp({ marks: false });
    const watch = watchOver();
    await watch.check(at(0));
    await restoredInPlace(checkpointStore, 1);
    expect(await watch.check(at(1))).toEqual({ first: true });
    expect(await checkpointStore.get(RESTORE_COVERED)).toBe(at(0).getTime());
    await watch.settled();
    expect(await checkpointStore.get(RESTORE_HANDLED)).not.toBe(0);
    expect(await watch.declare()).toEqual({ first: true, counted: false });
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(1);
  });

  it("moves nothing on settling a restore whose handling committed nothing, and covers or counts nothing more of one not counted in place", async () => {
    const state = { now: 0 };
    const { checkpointStore, ledger, watchOver } = await setUp({ now: () => state.now });
    const watch = watchOver();
    await watch.start();
    await watch.declare();
    const counts = await ledger.readMark(RESTORE_COUNT_MARK);
    state.now = 1_000;
    await watch.settled();
    expect(await checkpointStore.get(RESTORE_GENERATION)).toBe(1);
    expect(await checkpointStore.get(RESTORE_COVERED)).toBe(at(0).getTime());
    expect(await ledger.readMark(RESTORE_COUNT_MARK)).toEqual(counts);
  });

  it("handles a restore counted in place that a start found though the ledger's mark could not be read, moving nothing on settling it", async () => {
    const { checkpointStore, stream, watchOver } = await setUp({
      ledger: (inner) => ({
        readMark: () => Promise.reject(new Error("down")),
        raiseMark: (name, mark) => inner.raiseMark(name, mark),
      }),
    });
    await restoredInPlace(checkpointStore, 1);
    const watch = watchOver();
    expect(await watch.start()).toEqual({ first: true });
    stream.head = 3;
    await watch.settled();
    expect(await checkpointStore.get(RESTORE_GENERATION)).toBe(7);
    expect(await checkpointStore.get(RESTORE_UNCLAIMED)).toBe(0);
  });

  it("handles a restore a start counted from the mark though it could not raise the mark after", async () => {
    const { checkpointStore, ledger, watchOver } = await setUp({
      ledger: (inner) => ({
        readMark: (name) => inner.readMark(name),
        raiseMark: () => Promise.reject(new Error("down")),
      }),
    });
    await raiseTo(ledger, RESTORE_MARK, 5);
    expect(await watchOver().start()).toEqual({ first: true });
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(1);
  });

  it("handles a restore counted in place that a start found though the store failed before it covered it", async () => {
    const { checkpointStore, entries, watchOver } = await setUp({
      marks: false,
      wrap: (store) => ({
        ...store,
        compareAndSet: async (subscriber, expected, position) => {
          if (subscriber === RESTORE_COVERED) throw new Error("store is down");
          return store.compareAndSet(subscriber, expected, position);
        },
      }),
    });
    await restoredInPlace(checkpointStore, 1);
    expect(await watchOver().start()).toEqual({ first: true });
    expect(entries).toEqual([
      {
        level: "error",
        message: "the database could not be compared with the forget ledger's mark",
        fields: expect.objectContaining({ errorName: "Error" }),
      },
    ]);
  });

  it("counts a later restore declared on the instance that settled the last, of a copy behind the mark", async () => {
    const { checkpointStore, watchOver } = await setUp();
    const watch = watchOver();
    await watch.start();
    await watch.declare();
    await watch.settled();
    await checkpointStore.set(RESTORE_GENERATION, 0);
    expect(await watch.declare()).toEqual({ first: true, counted: true });
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(2);
  });

  it("counts a copy taken while a declaration was under way as another restore, past it, and clears its row once handled", async () => {
    const { checkpointStore, ledger, watchOver } = await setUp();
    // The live database moved past the declaration the copy holds, and the mark with it.
    await raiseTo(ledger, RESTORE_MARK, 4);
    await checkpointStore.set(RESTORE_GENERATION, 2);
    await checkpointStore.set(RESTORE_DECLARING, 3);
    await checkpointStore.set(RESTORES_FOUND, 3);
    const watch = watchOver();
    expect(await watch.start()).toEqual({ first: true });
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(4);
    await watch.settled();
    expect(await checkpointStore.get(RESTORE_DECLARING)).toBe(0);
  });

  it("declares past a declaration a copy brought back under a running instance", async () => {
    const { checkpointStore, ledger, watchOver } = await setUp();
    const watch = watchOver();
    await watch.start();
    await raiseTo(ledger, RESTORE_MARK, 4);
    await checkpointStore.set(RESTORE_GENERATION, 2);
    await checkpointStore.set(RESTORE_DECLARING, 3);
    await checkpointStore.set(RESTORES_FOUND, 2);
    expect(await watch.declare()).toEqual({ first: true, counted: true });
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(4);
    expect(await checkpointStore.get(RESTORE_GENERATION)).toBe(5);
  });

  it("leaves the generation where another instance moved it past the declaration's", async () => {
    let moving: () => Promise<void> = async () => undefined;
    const { checkpointStore, watchOver } = await setUp({
      ledger: (inner) => ({
        readMark: (name) => inner.readMark(name),
        raiseMark: async (name, mark) => {
          await inner.raiseMark(name, mark);
          await moving();
        },
      }),
    });
    moving = () => checkpointStore.set(RESTORE_GENERATION, 50);
    await watchOver().declare();
    expect(await checkpointStore.get(RESTORE_GENERATION)).toBe(50);
  });

  it("moves the generation past what it saw, without a ledger, when the database went back under it", async () => {
    const { checkpointStore, watchOver } = await setUp({ marks: false });
    await checkpointStore.set(RESTORE_GENERATION, 6);
    const watch = watchOver();
    await watch.start();
    await checkpointStore.set(RESTORE_GENERATION, 2);
    await watch.declare();
    expect(await checkpointStore.get(RESTORE_GENERATION)).toBe(7);
  });
});

describe("createRestoreWatch, a declaration that rejects", () => {
  // The call that fails, counted from 1, and whether what it asked for was done all the same.
  interface Fault {
    readonly nth: number;
    readonly landed: boolean;
  }

  const down = "the database is down";

  // A database put back to a copy under a running instance, whose declaration makes every call the
  // sweep fails in turn: its newest event is gone, and the generation below what the ledger holds.
  // `unseen`, nothing the instances read tells it from a database that never went back.
  const goneBack = async (withLedger: boolean, { unseen = false } = {}) => {
    const { checkpointStore } = await memory().createStorage();
    const ledger = await memory().createForgetLedger({ tenant: DEFAULT_TENANT });
    const calls: string[] = [];
    const state: { fault: Fault | null; listening: boolean } = { fault: null, listening: false };
    let events = [{ id: "kept", position: 1 }];
    let now = 0;
    const through =
      <Args extends readonly unknown[], Result>(
        name: string,
        call: (...args: Args) => Promise<Result>,
      ) =>
      async (...args: Args): Promise<Result> => {
        if (!state.listening) return call(...args);
        calls.push(`${name} ${args[0]}`);
        const fails = state.fault?.nth === calls.length;
        if (fails && !state.fault?.landed) throw new Error(down);
        const result = await call(...args);
        if (fails) throw new Error(down);
        return result;
      };
    const watchOver = (found: Restored[] = []) =>
      createRestoreWatch({
        checkpoints: {
          get: through("get", (name: string) => checkpointStore.get(name)),
          compareAndSet: through("set", (name: string, from: number, to: number) =>
            checkpointStore.compareAndSet(name, from, to),
          ),
        },
        events: {
          lastPosition: through("last", async () => events.at(-1)?.position ?? 0),
          readAll: through("read", async ({ afterPosition = 0 }: { afterPosition?: number }) =>
            events.filter(({ position }) => position > afterPosition).slice(0, 1),
          ) as unknown as EventStore["readAll"],
        },
        marks: withLedger
          ? {
              readMark: through("readMark", (name: string) => ledger.readMark(name)),
              raiseMark: through("raiseMark", (name: string, mark: ForgetLedgerMark) =>
                ledger.raiseMark(name, mark),
              ),
            }
          : null,
        clock: {
          now: () => {
            now += 1;
            return at(now);
          },
        },
        logger: silentLogger,
        onFound: (restore) => found.push(restore),
        keepFound: through("keep", async () => undefined),
      });
    const found: Restored[] = [];
    const watch = watchOver(found);
    await watch.start();
    if (!unseen) {
      events = [...events, { id: "lost", position: 2 }];
      await watch.check(at(GENERATION_INTERVAL_MS), { active: true });
      events = events.slice(0, 1);
      await checkpointStore.set(RESTORE_GENERATION, 0);
    }
    const declare = async (
      fault: Fault | null,
      options?: DeclareRestoreOptions,
    ): Promise<unknown> => {
      calls.length = 0;
      state.fault = fault;
      state.listening = true;
      try {
        return await watch.declare(options);
      } finally {
        state.listening = false;
      }
    };
    return { checkpointStore, ledger, calls, declare, watch, watchOver, found };
  };

  const callsOf = async (
    withLedger: boolean,
    options?: { readonly unseen: boolean },
  ): Promise<readonly string[]> => {
    const { calls, declare } = await goneBack(withLedger, options);
    await declare(null);
    return calls;
  };

  type World = Awaited<ReturnType<typeof goneBack>>;

  // How the restore is taken up after the rejection, resolving to the watch that settles it.
  const takenUp: Readonly<
    Record<string, (world: World) => Promise<Pick<World, "watch" | "found">>>
  > = {
    "the next check": async ({ watch, found }) => {
      await watch.check(at(2 * GENERATION_INTERVAL_MS));
      return { watch, found };
    },
    "the declaration made again": async ({ watch, found }) => {
      expect(await watch.declare()).toEqual({ first: true, counted: true });
      return { watch, found };
    },
    "the start after a stop": async ({ watch, watchOver }) => {
      await watch.flush();
      const next = watchOver();
      const restored = await next.start();
      return { watch: next, found: restored === null ? [] : [restored] };
    },
    "the start after a crash": async ({ watchOver }) => {
      const next = watchOver();
      const restored = await next.start();
      return { watch: next, found: restored === null ? [] : [restored] };
    },
  };

  // A start knows a declaration by its row alone: one that a crash stopped before it took the row,
  // or a stop without a ledger did, was never made.
  const reaches = (how: string, withLedger: boolean, calls: readonly string[], nth: number) => {
    const row = calls.indexOf(`set ${RESTORE_DECLARING}`) + 1;
    if (how === "the start after a crash") return nth > row;
    return how !== "the start after a stop" || withLedger || nth > row;
  };

  it.each(
    Object.keys(takenUp).flatMap((how) => [
      [how, "with a ledger", true] as const,
      [how, "without one", false] as const,
    ]),
  )(
    "is handled by %s, %s, counted once, whichever of its reads and writes failed",
    async (how, _, withLedger) => {
      const calls = await callsOf(withLedger);
      expect(calls.length).toBeGreaterThan(15);
      for (const [index, call] of calls.entries()) {
        const nth = index + 1;
        if (!reaches(how, withLedger, calls, nth)) continue;
        for (const landed of [false, true]) {
          const world = await goneBack(withLedger);
          const failed = `${nth} ${call}${landed ? ", done all the same" : ""}`;
          // The ledger's count is raised again later: a failure there rejects nothing.
          if (call !== `raiseMark ${RESTORE_COUNT_MARK}`) {
            await expect(world.declare({ nth, landed }), failed).rejects.toThrow(down);
          } else await world.declare({ nth, landed });
          const { watch, found } = await (takenUp[how] as (typeof takenUp)[string])(world);
          expect(found, failed).toEqual([expect.objectContaining({ first: true })]);
          await watch.settled();
          const { checkpointStore } = world;
          expect(await checkpointStore.get(RESTORES_FOUND), failed).toBe(1);
          expect(await checkpointStore.get(RESTORE_DECLARING), failed).toBe(0);
          expect(await watch.check(at(4 * GENERATION_INTERVAL_MS)), failed).toBeNull();
          expect(await watch.declare(), failed).toEqual({ first: true, counted: false });
          expect(await checkpointStore.get(RESTORES_FOUND), failed).toBe(1);
        }
      }
    },
  );

  it.each([
    ["with a ledger", true],
    ["without one", false],
  ])(
    "is handled by the next check past its mark, %s, though nothing else tells the restore, and told once to another instance",
    async (_, withLedger) => {
      const calls = await callsOf(withLedger, { unseen: true });
      const marked = calls.indexOf(`set ${RESTORE_GENERATION}`);
      expect(marked).toBeGreaterThan(0);
      const counted = calls.indexOf(`set ${RESTORES_FOUND}`);
      const covered = calls.indexOf(`set ${RESTORE_COVERED}`);
      for (const [index, call] of calls.entries()) {
        if (index < marked || call === `raiseMark ${RESTORE_COUNT_MARK}`) continue;
        for (const landed of [false, true]) {
          const world = await goneBack(withLedger, { unseen: true });
          const told: Restored[] = [];
          const other = world.watchOver(told);
          await other.start();
          const failed = `${index + 1} ${call}${landed ? ", done all the same" : ""}`;
          await expect(world.declare({ nth: index + 1, landed }), failed).rejects.toThrow(down);
          await other.check(at(GENERATION_INTERVAL_MS));
          await world.watch.check(at(2 * GENERATION_INTERVAL_MS));
          expect(world.found, failed).toHaveLength(1);
          await other.check(at(3 * GENERATION_INTERVAL_MS));
          await world.watch.settled();
          await other.check(at(4 * GENERATION_INTERVAL_MS));
          // The other counts it itself behind a mark whose generation never moved.
          expect(
            [...world.found, ...told].filter(({ first }) => first),
            failed,
          ).toHaveLength(1);
          // A check between the count and the time it is covered at hears of both.
          const between = index + (landed ? 1 : 0);
          expect(told, failed).toHaveLength(between > counted && between <= covered ? 2 : 1);
          expect(await world.checkpointStore.get(RESTORES_FOUND), failed).toBe(1);
        }
      }
    },
  );

  it("raises its count once in the ledger when another instance settles it while this one finishes it", async () => {
    let onTimeRead: (() => Promise<unknown>) | null = null;
    let now = 1_000;
    let failing = true;
    const { checkpointStore, ledger, watchOver } = await setUp({
      now: () => now,
      head: () => {
        if (failing) throw new Error(down);
        return 0;
      },
      wrap: (store) => ({
        ...store,
        get: async (name) => {
          if (name === RESTORE_DECLARING_AT) {
            const meanwhile = onTimeRead;
            onTimeRead = null;
            await meanwhile?.();
          }
          return store.get(name);
        },
      }),
    });
    const watch = watchOver();
    const other = watchOver();
    failing = false;
    await watch.start();
    await other.start();
    const declaring = watch.declare({ again: true });
    onTimeRead = async () => {
      failing = true;
    };
    await expect(declaring).rejects.toThrow(down);
    failing = false;
    now = 2_000;
    await other.declare();
    onTimeRead = () => other.settled();
    now = 3_000;
    await watch.check(at(now));
    await watch.settled();
    expect(await ledger.readMark(RESTORE_COUNT_MARK)).toEqual([
      { value: 1, raisedAt: at(1_000).toISOString() },
    ]);
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(1);
  });

  it("is not made once the tenant thaws when a freeze refused it", async () => {
    let frozen = false;
    const { checkpointStore, watchOver } = await setUp({
      wrap: (store) => ({
        ...store,
        compareAndSet: async (subscriber, expected, position) => {
          if (frozen) {
            throw fenceError({
              state: "frozen",
              tenant: DEFAULT_TENANT,
              since: at(0).toISOString(),
            });
          }
          return store.compareAndSet(subscriber, expected, position);
        },
      }),
      marks: false,
    });
    const watch = watchOver();
    await watch.start();
    frozen = true;
    await expect(watch.declare()).rejects.toThrow();
    frozen = false;
    expect(await watch.check(at(GENERATION_INTERVAL_MS))).toBeNull();
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(0);
  });

  it("is told once, when the declaration that rejects is one made again of a restore told and not settled", async () => {
    const { checkpointStore, calls, declare, watch, found } = await goneBack(true);
    await declare(null);
    await declare(null);
    expect(found).toHaveLength(1);
    await expect(declare({ nth: calls.length, landed: false })).rejects.toThrow(down);
    await watch.check(at(2 * GENERATION_INTERVAL_MS));
    expect(found).toHaveLength(1);
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(1);
  });

  it("goes past the generation the next declaration is told the database reached", async () => {
    const { checkpointStore, declare } = await goneBack(true, { unseen: true });
    const last = (await callsOf(true, { unseen: true })).length;
    await expect(declare({ nth: last, landed: false })).rejects.toThrow(down);
    await declare(null, { reconciled: true, past: 40 });
    expect(await checkpointStore.get(RESTORE_GENERATION)).toBe(41);
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(1);
  });

  it("is handled by the next check when the start that finishes it fails too", async () => {
    let failing = false;
    const { checkpointStore, watchOver } = await setUp({
      marks: false,
      wrap: (store) => ({
        ...store,
        compareAndSet: async (subscriber, expected, position) => {
          if (failing && subscriber === RESTORES_FOUND) throw new Error(down);
          return store.compareAndSet(subscriber, expected, position);
        },
      }),
    });
    await checkpointStore.set(RESTORE_DECLARING, 1);
    failing = true;
    const watch = watchOver();
    expect(await watch.start()).toBeNull();
    failing = false;
    expect(await watch.check(at(1))).toEqual({ first: true, counted: true });
    await watch.settled();
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(1);
    expect(await checkpointStore.get(RESTORE_DECLARING)).toBe(0);
  });
});

describe("createRestoreWatch, with the count of restores in the ledger", () => {
  // A ledger whose raises of `failing` marks fail, recording every raise asked of it.
  const failingRaises = () => {
    const state = { failing: new Set<string>(), raised: [] as (readonly [string, number])[] };
    const ledger = (store: ForgetLedger) => ({
      readMark: (name: string) => store.readMark(name),
      raiseMark: async (name: string, mark: ForgetLedgerMark) => {
        state.raised.push([name, mark.value]);
        if (state.failing.has(name)) throw new Error("ledger is down");
        await store.raiseMark(name, mark);
      },
    });
    return { state, ledger };
  };

  it("joins, as another instance's, a count made since it read that took the number it read, and counts a copy holding that number counted earlier", async () => {
    for (const [covered, found, restores] of [
      [200, { first: false }, 1],
      [50, { first: true }, 2],
    ] as const) {
      const { checkpointStore, watchOver } = await setUp();
      await checkpointStore.set(RESTORES_FOUND, 1);
      await checkpointStore.set(RESTORE_COVERED, 100);
      const watch = watchOver();
      await watch.start();
      // Counted, or brought back, while the ledger could not say the latest count.
      await checkpointStore.set(RESTORE_COVERED, covered);
      expect(await watch.check(at(0))).toEqual(found);
      expect(await checkpointStore.get(RESTORES_FOUND)).toBe(restores);
    }
  });

  it("counts a database that holds fewer restores than the ledger counted, at the generation the mark says", async () => {
    const { checkpointStore, ledger, watchOver } = await setUp();
    await raiseTo(ledger, RESTORE_MARK, 5);
    await raiseTo(ledger, RESTORE_COUNT_MARK, 3);
    await checkpointStore.set(RESTORE_GENERATION, 5);
    await checkpointStore.set(RESTORES_FOUND, 1);
    expect(await watchOver().start()).toEqual({ first: true });
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(4);
    // And a running instance, once the ledger counted past what it holds.
    const watch = watchOver();
    await watch.start();
    await raiseTo(ledger, RESTORE_COUNT_MARK, 6);
    expect(await watch.check(at(0))).toEqual({ first: true });
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(7);
  });

  it("takes a count made in place below the ledger's as the restore it is, once", async () => {
    const { checkpointStore, ledger, watchOver } = await setUp();
    await raiseTo(ledger, RESTORE_COUNT_MARK, 3);
    await restoredInPlace(checkpointStore, 2);
    const watch = watchOver();
    expect(await watch.start()).toEqual({ first: true });
    await watch.settled();
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(4);
    // What it took, and the time it took it at, read as its own.
    expect(await watch.check(at(0))).toBeNull();
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(4);
  });

  it("raises no count the database does not hold, when another count took the row first", async () => {
    const { checkpointStore, ledger, watchOver } = await setUp({
      wrap: (store) => ({
        ...store,
        compareAndSet: async (name, expected, next) => {
          // Another instance counts first, from the same row.
          if (name === RESTORES_FOUND && expected === 0) await store.set(RESTORES_FOUND, 1);
          return store.compareAndSet(name, expected, next);
        },
      }),
    });
    const watch = watchOver();
    await watch.start();
    await raiseTo(ledger, RESTORE_COUNT_MARK, 4);
    expect(await watch.declare()).toEqual({ first: true, counted: true });
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(1);
    expect(await highestOf(ledger, RESTORE_COUNT_MARK)).toBe(4);
  });

  it("counts a database that never counted a restore while the ledger counted some", async () => {
    const { checkpointStore, ledger, watchOver } = await setUp();
    await raiseTo(ledger, RESTORE_COUNT_MARK, 2);
    expect(await watchOver().start()).toEqual({ first: true });
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(3);
  });

  it("moves no generation in the check that joins another instance's count, so its reconciliation reads the database as the copy left it", async () => {
    const { checkpointStore, watchOver } = await setUp();
    const watch = watchOver();
    await watch.start();
    await watch.check(at(0), { active: true });
    expect(await checkpointStore.get(RESTORE_GENERATION)).toBe(1);
    // Counted by another instance, which moved the generation past the copy's.
    await checkpointStore.set(RESTORES_FOUND, 1);
    await checkpointStore.set(RESTORE_COVERED, 100);
    expect(await watch.check(at(GENERATION_INTERVAL_MS), { active: true })).toEqual({
      first: false,
    });
    expect(await checkpointStore.get(RESTORE_GENERATION)).toBe(1);
    expect(await watch.check(at(2 * GENERATION_INTERVAL_MS))).toBeNull();
    expect(await checkpointStore.get(RESTORE_GENERATION)).toBe(2);
  });

  it("moves past a mark raised before the latest restore the database counted, counting nothing, and counts one raised since", async () => {
    for (const [raisedAt, found, generation] of [
      // At the very time of the count, above what it moved to: raised before it.
      [at(0), null, 6],
      [at(1), { first: true }, 6],
    ] as const) {
      const { checkpointStore, ledger, watchOver } = await setUp();
      await checkpointStore.set(RESTORES_FOUND, 1);
      await checkpointStore.set(RESTORE_COVERED, at(0).getTime());
      await checkpointStore.set(RESTORE_GENERATION, 2);
      // Raised by a stop, as a raise given up for its timeout lands, once the count went past it.
      await ledger.raiseMark(RESTORE_MARK, { value: 5, raisedAt: raisedAt.toISOString() });
      // A lower value raised earlier tells nothing of when the highest was.
      await ledger.raiseMark(RESTORE_MARK, { value: 3, raisedAt: at(-1).toISOString() });
      await ledger.raiseMark(RESTORE_COUNT_MARK, { value: 1, raisedAt: at(0).toISOString() });
      expect(await watchOver().start()).toEqual(found);
      expect(await checkpointStore.get(RESTORE_GENERATION)).toBe(generation);
      expect(await highestOf(ledger, RESTORE_MARK)).toBe(6);
      const watch = watchOver();
      await watch.start();
      expect(await watch.check(at(1))).toBeNull();
    }
  });

  it("takes its move past a mark left behind as that check's: nothing more moves until a write, and then from where it moved to", async () => {
    for (const then of ["check", "stop"] as const) {
      const { checkpointStore, ledger, stream, watchOver } = await setUp();
      await checkpointStore.set(RESTORES_FOUND, 1);
      await checkpointStore.set(RESTORE_COVERED, at(0).getTime());
      await checkpointStore.set(RESTORE_GENERATION, 2);
      const watch = watchOver();
      await watch.start();
      // A raise given up for its timeout lands, above the count that went past it.
      await raiseTo(ledger, RESTORE_MARK, 5);
      expect(await watch.check(at(GENERATION_INTERVAL_MS), { active: true })).toBeNull();
      expect(await checkpointStore.get(RESTORE_GENERATION)).toBe(6);
      if (then === "check") {
        expect(await watch.check(at(2 * GENERATION_INTERVAL_MS))).toBeNull();
        expect(await checkpointStore.get(RESTORE_GENERATION)).toBe(6);
      } else {
        stream.head += 1;
        await watch.flush();
        expect(await checkpointStore.get(RESTORE_GENERATION)).toBe(7);
        expect(await highestOf(ledger, RESTORE_MARK)).toBe(7);
      }
    }
  });

  it("moves past no mark the database holds already, nor one raised before the latest restore it counted when the ledger counted past it", async () => {
    const { checkpointStore, ledger, watchOver } = await setUp();
    await checkpointStore.set(RESTORES_FOUND, 1);
    await checkpointStore.set(RESTORE_COVERED, at(0).getTime());
    await checkpointStore.set(RESTORE_GENERATION, 5);
    await ledger.raiseMark(RESTORE_MARK, { value: 5, raisedAt: at(-1).toISOString() });
    const watch = watchOver();
    expect(await watch.start()).toBeNull();
    expect(await watch.check(at(0))).toBeNull();
    expect(await checkpointStore.get(RESTORE_GENERATION)).toBe(5);
    // Below a mark raised before, though the ledger counted a restore since that the copy lacks.
    await checkpointStore.set(RESTORE_GENERATION, 2);
    await ledger.raiseMark(RESTORE_COUNT_MARK, { value: 3, raisedAt: at(0).toISOString() });
    expect(await watch.check(at(1))).toEqual({ first: true });
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(4);
  });

  it("moves past nothing while the mark cannot be read, whatever the last read showed", async () => {
    const state = { down: false };
    const { checkpointStore, ledger, watchOver } = await setUp({
      ledger: (store) => ({
        readMark: async (name) => {
          if (state.down) throw new Error("down");
          return store.readMark(name);
        },
        raiseMark: (name, mark) => store.raiseMark(name, mark),
      }),
    });
    await checkpointStore.set(RESTORES_FOUND, 1);
    await checkpointStore.set(RESTORE_COVERED, at(0).getTime());
    await checkpointStore.set(RESTORE_GENERATION, 5);
    await ledger.raiseMark(RESTORE_MARK, { value: 5, raisedAt: at(-1).toISOString() });
    const watch = watchOver();
    await watch.start();
    state.down = true;
    await checkpointStore.set(RESTORE_GENERATION, 6);
    await ledger.raiseMark(RESTORE_MARK, { value: 9, raisedAt: at(-1).toISOString() });
    expect(await watch.check(at(1))).toBeNull();
    expect(await checkpointStore.get(RESTORE_GENERATION)).toBe(6);
  });

  it("counts a copy holding fewer restores than it read counted at the same time, and joins fewer counted later, another instance's count that could not read the ledger's", async () => {
    for (const [covered, found, restores] of [
      [100, { first: true }, 3],
      [200, { first: false }, 1],
    ] as const) {
      const { checkpointStore, watchOver } = await setUp();
      await checkpointStore.set(RESTORES_FOUND, 2);
      await checkpointStore.set(RESTORE_COVERED, 100);
      const watch = watchOver();
      await watch.start();
      await checkpointStore.set(RESTORES_FOUND, 1);
      await checkpointStore.set(RESTORE_COVERED, covered);
      expect(await watch.check(at(0))).toEqual(found);
      expect(await checkpointStore.get(RESTORES_FOUND)).toBe(restores);
    }
  });

  it("keeps the time the instance that counted first counted at, not that of one that joined it", async () => {
    const { checkpointStore, ledger } = await setUp();
    const stream = { head: 0 };
    const watchAt = (ms: number) =>
      createRestoreWatch({
        checkpoints: checkpointStore,
        events: { lastPosition: async () => stream.head, readAll: async () => [] },
        marks: ledger,
        clock: { now: () => at(ms) },
        logger: silentLogger,
      });
    const one = watchAt(1);
    const other = watchAt(5);
    await one.start();
    await other.start();
    await one.check(at(0), { active: true });
    await other.check(at(0));
    await checkpointStore.set(RESTORE_GENERATION, 0);
    const [first, second] = await Promise.all([one.check(at(1)), other.check(at(1))]);
    const counter = first?.first === true ? 1 : 5;
    expect([first?.first, second?.first].sort()).toEqual([false, true]);
    expect(await checkpointStore.get(RESTORE_COVERED)).toBe(at(counter).getTime());
  });

  it("raises past the generation it saw at stop when the database went back below it, its newest event still there", async () => {
    const { checkpointStore, ledger, watchOver } = await setUp();
    const watch = watchOver();
    await watch.start();
    await checkpointStore.set(RESTORE_GENERATION, 3);
    await watch.check(at(0));
    await checkpointStore.set(RESTORE_GENERATION, 1);
    await watch.flush();
    expect(await highestOf(ledger, RESTORE_MARK)).toBe(4);
  });

  it("counts no database by a count the ledger raised before the latest restore it counted", async () => {
    for (const [raisedAt, found, restores] of [
      [at(-1), null, 1],
      [at(0), { first: true }, 4],
    ] as const) {
      const { checkpointStore, ledger, watchOver } = await setUp();
      await checkpointStore.set(RESTORES_FOUND, 1);
      await checkpointStore.set(RESTORE_COVERED, at(0).getTime());
      // Raised before a count that took a number already counted, as one made while the ledger
      // could not be read does.
      await ledger.raiseMark(RESTORE_COUNT_MARK, { value: 3, raisedAt: raisedAt.toISOString() });
      expect(await watchOver().start()).toEqual(found);
      expect(await checkpointStore.get(RESTORES_FOUND)).toBe(restores);
    }
  });

  it("moves a count made in place past a ledger's count raised before the latest restore the copy counted, and takes it as its own", async () => {
    const { checkpointStore, ledger, watchOver } = await setUp();
    await restoredInPlace(checkpointStore, 2);
    await checkpointStore.set(RESTORE_COVERED, at(0).getTime());
    await ledger.raiseMark(RESTORE_COUNT_MARK, { value: 3, raisedAt: at(-1).toISOString() });
    const watch = watchOver();
    expect(await watch.start()).toEqual({ first: true });
    await watch.settled();
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(4);
    expect(await highestOf(ledger, RESTORE_COUNT_MARK)).toBe(4);
    expect(await watch.check(at(1))).toBeNull();
  });

  it("counts at start a copy below a mark raised before the latest restore it counted when the ledger counted a restore since that it lacks", async () => {
    const { checkpointStore, ledger, watchOver } = await setUp();
    await checkpointStore.set(RESTORES_FOUND, 1);
    await checkpointStore.set(RESTORE_COVERED, at(0).getTime());
    await checkpointStore.set(RESTORE_GENERATION, 2);
    await ledger.raiseMark(RESTORE_MARK, { value: 5, raisedAt: at(-1).toISOString() });
    await ledger.raiseMark(RESTORE_COUNT_MARK, { value: 3, raisedAt: at(0).toISOString() });
    expect(await watchOver().start()).toEqual({ first: true });
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(4);
  });

  it("compares nothing with what the last read showed while the ledger cannot be read, raising nothing", async () => {
    const state = { down: false };
    const { checkpointStore, ledger, entries, watchOver } = await setUp({
      ledger: (store) => ({
        readMark: async (name) => {
          if (state.down) throw new Error("down");
          return store.readMark(name);
        },
        raiseMark: async (name, mark) => {
          if (state.down) throw new Error("down");
          await store.raiseMark(name, mark);
        },
      }),
    });
    await checkpointStore.set(RESTORES_FOUND, 3);
    await checkpointStore.set(RESTORE_COVERED, at(0).getTime());
    await checkpointStore.set(RESTORE_GENERATION, 5);
    await ledger.raiseMark(RESTORE_MARK, { value: 5, raisedAt: at(-1).toISOString() });
    await ledger.raiseMark(RESTORE_COUNT_MARK, { value: 3, raisedAt: at(0).toISOString() });
    const watch = watchOver();
    await watch.start();
    entries.splice(0);
    state.down = true;
    // A copy behind what the last read showed, of the mark and of the count.
    await checkpointStore.set(RESTORE_GENERATION, 2);
    await checkpointStore.set(RESTORES_FOUND, 1);
    expect(await watch.check(at(1))).toEqual({ first: true });
    expect(entries.map(({ message }) => message)).toEqual([
      "the forget ledger's mark could not be read",
      "the forget ledger's count of restores could not be raised",
    ]);
  });

  it("declares nothing more where handling the last restore left the database, below a mark raised before that restore was counted", async () => {
    const { checkpointStore, ledger, stream, watchOver } = await setUp();
    const watch = watchOver();
    await watch.start();
    await watch.declare();
    stream.head = 1;
    await watch.settled();
    await ledger.raiseMark(RESTORE_MARK, { value: 9, raisedAt: at(-1).toISOString() });
    expect(await watch.declare()).toEqual({ first: true, counted: false });
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(1);
  });

  it("logs nothing about a count of restores without a ledger", async () => {
    const { checkpointStore, entries, watchOver } = await setUp({ marks: false });
    const watch = watchOver();
    await watch.check(at(0), { active: true });
    await checkpointStore.set(RESTORE_GENERATION, 0);
    expect(await watch.check(at(1))).toEqual({ first: true });
    expect(entries).toEqual([]);
  });

  it("raises again a count of restores the ledger did not take, once, and only that", async () => {
    const { state, ledger } = failingRaises();
    const { checkpointStore, entries, watchOver, ledger: store } = await setUp({ ledger });
    const watch = watchOver();
    await watch.start();
    await watch.check(at(0), { active: true });
    state.failing.add(RESTORE_COUNT_MARK);
    await checkpointStore.set(RESTORE_GENERATION, 0);
    expect(await watch.check(at(1))).toEqual({ first: true });
    expect(entries).toContainEqual({
      level: "error",
      message: "the forget ledger's count of restores could not be raised",
      fields: expect.objectContaining({ errorName: "Error" }),
    });
    state.failing.clear();
    state.raised.length = 0;
    await watch.check(at(2));
    expect(await highestOf(store, RESTORE_COUNT_MARK)).toBe(1);
    await watch.check(at(3));
    expect(state.raised.filter(([name]) => name === RESTORE_COUNT_MARK)).toEqual([
      [RESTORE_COUNT_MARK, 1],
    ]);
  });

  it.each([2, 3])(
    "raises again a count the ledger did not take at the time it counted it, though it joined since the count %i another instance made",
    async (joined) => {
      let refusing = false;
      const { checkpointStore, ledger, watchOver } = await setUp({
        ledger: (store) => ({
          readMark: (name) => store.readMark(name),
          raiseMark: async (name, mark) => {
            if (refusing && name === RESTORE_COUNT_MARK && mark.value === 3) {
              throw new Error("ledger is down");
            }
            await store.raiseMark(name, mark);
          },
        }),
        wrap: (store) => ({
          ...store,
          compareAndSet: async (name, expected, next) => {
            // Another instance counts first, from the copy, which knew nothing of the count of 3.
            if (name === RESTORES_FOUND && expected === 1 && next === 4) {
              await store.set(RESTORES_FOUND, joined);
              await store.set(RESTORE_COVERED, at(50).getTime());
              return false;
            }
            return store.compareAndSet(name, expected, next);
          },
        }),
      });
      await checkpointStore.set(RESTORES_FOUND, 2);
      const watch = watchOver();
      await watch.start();
      await watch.check(at(0), { active: true });
      refusing = true;
      await checkpointStore.set(RESTORE_GENERATION, 0);
      expect(await watch.check(at(1))).toEqual({ first: true });
      expect(await checkpointStore.get(RESTORES_FOUND)).toBe(3);
      // A copy from before that count is put back.
      await checkpointStore.set(RESTORE_GENERATION, 0);
      await checkpointStore.set(RESTORES_FOUND, 1);
      await checkpointStore.set(RESTORE_COVERED, 0);
      expect(await watch.check(at(2))).toEqual({ first: false });
      refusing = false;
      await watch.check(at(3));
      expect(
        (await ledger.readMark(RESTORE_COUNT_MARK)).filter(({ value }) => value === 3),
      ).toEqual([{ value: 3, raisedAt: at(0).toISOString() }]);
    },
  );

  it("counts a restore made in place past a ledger's count that equals its own", async () => {
    const { checkpointStore, ledger, watchOver } = await setUp();
    await raiseTo(ledger, RESTORE_COUNT_MARK, 2);
    await restoredInPlace(checkpointStore, 2);
    const watch = watchOver();
    expect(await watch.start()).toEqual({ first: true });
    await watch.settled();
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(3);
  });

  it("says a mark it cannot read once until it can again", async () => {
    let down = true;
    const { entries, watchOver } = await setUp({
      ledger: (inner) => ({
        readMark: (name) => (down ? Promise.reject(new Error("down")) : inner.readMark(name)),
        raiseMark: (name, mark) => inner.raiseMark(name, mark),
      }),
    });
    const watch = watchOver();
    await watch.start();
    await watch.check(at(1));
    const said = () =>
      entries.filter(({ message }) => message === "the forget ledger's mark could not be read");
    expect(said()).toHaveLength(1);
    down = false;
    await watch.check(at(2));
    down = true;
    await watch.check(at(3));
    expect(said()).toHaveLength(2);
  });

  it("takes a declaration's reading of the mark as one that could be read: moves past what handling it committed, and says the next it cannot read", async () => {
    let down = false;
    const { checkpointStore, entries, stream, watchOver } = await setUp({
      ledger: (inner) => ({
        readMark: (name) => (down ? Promise.reject(new Error("down")) : inner.readMark(name)),
        raiseMark: (name, mark) => inner.raiseMark(name, mark),
      }),
    });
    const watch = watchOver();
    await watch.start();
    down = true;
    await watch.check(at(1));
    down = false;
    await watch.declare();
    stream.head += 1;
    await watch.settled();
    expect(await checkpointStore.get(RESTORE_GENERATION)).toBe(2);
    down = true;
    await watch.check(at(2));
    expect(entries.map(({ message }) => message)).toEqual([
      "the forget ledger's mark could not be read",
      "the forget ledger's mark could not be read",
    ]);
  });

  it("declares a restore past the count the ledger holds", async () => {
    const { checkpointStore, ledger, watchOver } = await setUp();
    const watch = watchOver();
    await watch.start();
    await raiseTo(ledger, RESTORE_COUNT_MARK, 5);
    expect(await watch.declare()).toEqual({ first: true, counted: true });
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(6);
    expect(await highestOf(ledger, RESTORE_COUNT_MARK)).toBe(6);
  });

  it("counts a copy behind the mark past the count this instance read, though the ledger holds none", async () => {
    const { checkpointStore, ledger, watchOver } = await setUp();
    await checkpointStore.set(RESTORES_FOUND, 2);
    const watch = watchOver();
    await watch.start();
    await raiseTo(ledger, RESTORE_MARK, 9);
    await checkpointStore.set(RESTORES_FOUND, 0);
    await checkpointStore.set(RESTORE_GENERATION, 1);
    expect(await watch.check(at(1))).toEqual({ first: true });
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(3);
  });
});

describe("createRestoreWatch, at start and at stop", () => {
  it("counts a copy behind the mark at a check before any start, and does nothing at a stop before it", async () => {
    const { checkpointStore, ledger, entries, watchOver } = await setUp();
    await watchOver().flush();
    expect(entries).toEqual([]);
    expect(await checkpointStore.get(RESTORE_GENERATION)).toBe(0);
    await raiseTo(ledger, RESTORE_MARK, 5);
    await checkpointStore.set(RESTORE_GENERATION, 1);
    expect(await watchOver().check(at(1))).toEqual({ first: true });
    expect(entries).toEqual([]);
  });

  it("finishes at start a declaration that did not, with a ledger and without", async () => {
    for (const marks of [true, false]) {
      const { checkpointStore, ledger, watchOver } = await setUp({ marks });
      await checkpointStore.set(RESTORE_DECLARING, 1);
      await checkpointStore.set(RESTORE_GENERATION, 3);
      await raiseTo(ledger, RESTORE_MARK, 3);
      expect(await watchOver().start()).toEqual({ first: true });
      expect(await checkpointStore.get(RESTORES_FOUND)).toBe(1);
    }
  });

  it("counts past a declaration a copy taken while it was under way, at start or once the mark reads", async () => {
    for (const down of [false, true]) {
      let unreadable = down;
      const { checkpointStore, ledger, watchOver } = await setUp({
        ledger: (inner) => ({
          readMark: (name) =>
            unreadable ? Promise.reject(new Error("down")) : inner.readMark(name),
          raiseMark: (name, mark) => inner.raiseMark(name, mark),
        }),
      });
      await checkpointStore.set(RESTORE_DECLARING, 1);
      await checkpointStore.set(RESTORE_GENERATION, 1);
      await raiseTo(ledger, RESTORE_MARK, 5);
      const watch = watchOver();
      const found = await watch.start();
      unreadable = false;
      if (down) expect(await watch.check(at(1))).toEqual({ first: true });
      else expect(found).toEqual({ first: true });
      expect(await checkpointStore.get(RESTORES_FOUND)).toBe(2);
    }
  });

  it("raises at stop the mark past a database another instance moved, whose newest event this one committed is gone", async () => {
    const { checkpointStore, ledger, watchOver } = await setUp();
    const watch = watchOver();
    await watch.start();
    watch.saw({ id: "e-1", position: 1 });
    await checkpointStore.set(RESTORE_GENERATION, 3);
    await raiseTo(ledger, RESTORE_MARK, 3);
    await watch.flush();
    expect(await highestOf(ledger, RESTORE_MARK)).toBe(4);
    expect(await watchOver().start()).toEqual({ first: true });
  });

  it("moves at stop the generation after a write, and not past a mark it never compared", async () => {
    const { checkpointStore, ledger, stream, watchOver } = await setUp();
    const watch = watchOver();
    await watch.start();
    stream.head += 1;
    await watch.flush();
    expect(await checkpointStore.get(RESTORE_GENERATION)).toBe(1);
    expect(await highestOf(ledger, RESTORE_MARK)).toBe(1);
    const behind = watchOver();
    await behind.start();
    // Another instance's stop told the ledger of a copy this one sees nothing of.
    await raiseTo(ledger, RESTORE_MARK, 2);
    stream.head += 1;
    await behind.flush();
    expect(await checkpointStore.get(RESTORE_GENERATION)).toBe(1);
    expect(await watchOver().start()).toEqual({ first: true });
  });

  it("moves no generation at a stop after a declaration that failed before it read the newest event", async () => {
    let down = false;
    const { checkpointStore, ledger, watchOver } = await setUp({
      head: () => {
        if (down) throw new Error("store is down");
        return 0;
      },
      // Down once the count is told: the declaration reads the newest event after that.
      ledger: (inner) => ({
        readMark: (name) => inner.readMark(name),
        raiseMark: async (name, mark) => {
          await inner.raiseMark(name, mark);
          down ||= name === RESTORE_COUNT_MARK;
        },
      }),
    });
    const watch = watchOver();
    await expect(watch.declare()).rejects.toThrow("store is down");
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(1);
    down = false;
    await watch.flush();
    expect(await checkpointStore.get(RESTORE_GENERATION)).toBe(1);
    expect(await highestOf(ledger, RESTORE_MARK)).toBe(1);
  });

  it("moves at stop the generation after a write, without a ledger", async () => {
    const { checkpointStore, stream, watchOver } = await setUp({ marks: false });
    const watch = watchOver();
    await watch.start();
    stream.head += 1;
    await watch.flush();
    expect(await checkpointStore.get(RESTORE_GENERATION)).toBe(1);
  });

  it("moves at stop past the mark a restore it counted while it could not read the mark", async () => {
    let down = false;
    const { checkpointStore, ledger, watchOver } = await setUp({
      ledger: (inner) => ({
        readMark: (name) => (down ? Promise.reject(new Error("down")) : inner.readMark(name)),
        raiseMark: (name, mark) => inner.raiseMark(name, mark),
      }),
    });
    const watch = watchOver();
    await watch.start();
    await watch.check(at(0), { active: true });
    await raiseTo(ledger, RESTORE_MARK, 9);
    await checkpointStore.set(RESTORE_GENERATION, 0);
    down = true;
    expect(await watch.check(at(1))).toEqual({ first: true });
    down = false;
    await watch.flush();
    expect(await checkpointStore.get(RESTORE_GENERATION)).toBe(10);
    expect(await watchOver().start()).toBeNull();
  });
});

describe("createRestoreWatch, on a ledger that keeps every count", () => {
  // The memory ledger, its reads of each mark counted and failing while `down`, its raises of the
  // marks `refused` failing and each waiting for `raising`, beside a clock the test moves.
  const setUpKeeping = async () => {
    const { checkpointStore } = await memory().createStorage();
    const store = await memory().createForgetLedger({ tenant: DEFAULT_TENANT });
    const { logger, entries } = createRecordingLogger("omit");
    const state = {
      down: false,
      now: 0,
      reads: new Map<string, number>(),
      refused: new Set<string>(),
      reading: async (_name: string): Promise<void> => undefined,
      raising: async (_name: string): Promise<void> => undefined,
    };
    const stream = { head: 0 };
    const ledger = {
      readMark: async (name: string) => {
        state.reads.set(name, (state.reads.get(name) ?? 0) + 1);
        if (state.down) throw new Error("ledger is down");
        await state.reading(name);
        return store.readMark(name);
      },
      raiseMark: async (name: string, mark: ForgetLedgerMark) => {
        if (state.refused.has(name)) throw new Error("ledger is down");
        await state.raising(name);
        await store.raiseMark(name, mark);
      },
      pruneMarks: (name: string, before: string) =>
        (store.pruneMarks as NonNullable<ForgetLedger["pruneMarks"]>).call(store, name, before),
    };
    const watchOver = () =>
      createRestoreWatch({
        checkpoints: checkpointStore,
        events: { lastPosition: async () => stream.head, readAll: async () => [] },
        marks: ledger,
        clock: { now: () => at(state.now) },
        logger,
      });
    const count = (value: number, ms: number) =>
      store.raiseMark(RESTORE_COUNT_MARK, { value, raisedAt: at(ms).toISOString() });
    return { checkpointStore, store, entries, state, stream, watchOver, count };
  };

  it("moves a copy taken before a recount another instance made to the count that recount moved to, not past it", async () => {
    const { checkpointStore, store, state, watchOver, count } = await setUpKeeping();
    // Two counts took one number; another instance recounted them to 2; a count of 5 came after,
    // by the time the copy's latest restore was counted, which tells nothing of it.
    await count(1, 0);
    await count(1, 1_000);
    await store.raiseMark(RESTORE_RECOUNTED_MARK, { value: 2, raisedAt: at(2_000).toISOString() });
    await count(2, 2_000);
    await count(5, 3_000);
    await checkpointStore.set(RESTORES_FOUND, 1);
    await checkpointStore.set(RESTORE_COVERED, at(4_000).getTime());
    state.now = 5_000;
    const counts = await store.readMark(RESTORE_COUNT_MARK);
    expect(await watchOver().check(at(state.now))).toBeNull();
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(2);
    // Nothing counted again since that recount: it tells the ledger nothing more.
    expect(await store.readMark(RESTORE_RECOUNTED_MARK)).toEqual([
      { value: 2, raisedAt: at(2_000).toISOString() },
    ]);
    expect(await store.readMark(RESTORE_COUNT_MARK)).toEqual(counts);
  });

  it.each([
    ["counts no restore", [], null, 2],
    ["counts one by another number raised at the recount's time", [[5, 2_000]], { first: true }, 6],
    ["counts one by the recount's number raised again later", [[2, 3_000]], { first: true }, 3],
  ] as const)(
    "in a copy taken before a recount, which lacks no restore by the recount's own count, %s",
    async (_, more, found, restores) => {
      const { checkpointStore, store, state, watchOver, count } = await setUpKeeping();
      await count(1, 0);
      await count(1, 1_000);
      await store.raiseMark(RESTORE_RECOUNTED_MARK, {
        value: 2,
        raisedAt: at(2_000).toISOString(),
      });
      await count(2, 2_000);
      for (const [value, ms] of more) await count(value, ms);
      // The copy's latest restore was counted before the second count of 1.
      await checkpointStore.set(RESTORES_FOUND, 1);
      await checkpointStore.set(RESTORE_COVERED, at(500).getTime());
      state.now = 5_000;
      expect(await watchOver().check(at(state.now))).toEqual(found);
      expect(await checkpointStore.get(RESTORES_FOUND)).toBe(restores);
    },
  );

  // The count of restores a check leaves a database that held 2.
  const recounted = async ({
    checkpointStore,
    state,
    watchOver,
  }: Awaited<ReturnType<typeof setUpKeeping>>) => {
    await checkpointStore.set(RESTORES_FOUND, 2);
    state.now = 2_000;
    const watch = watchOver();
    await watch.start();
    expect(await watch.check(at(state.now))).toBeNull();
    return checkpointStore.get(RESTORES_FOUND);
  };

  it("counts one restore more for a count below one raised before it", async () => {
    const kept = await setUpKeeping();
    await kept.count(2, 0);
    await kept.count(1, 1_000);
    expect(await recounted(kept)).toBe(3);
  });

  it("counts nothing more for a count below one raised at its own time", async () => {
    const kept = await setUpKeeping();
    await kept.count(2, 1_000);
    await kept.count(1, 1_000);
    expect(await recounted(kept)).toBe(2);
  });

  it("counts nothing more for a count raised by the time of the last recount", async () => {
    const kept = await setUpKeeping();
    await kept.count(1, 0);
    await kept.count(1, 1_000);
    await kept.store.raiseMark(RESTORE_RECOUNTED_MARK, {
      value: 2,
      raisedAt: at(1_000).toISOString(),
    });
    await kept.count(2, 1_000);
    expect(await recounted(kept)).toBe(2);
  });

  it("tells its own recount as no restore, so the one the ledger tells meanwhile is counted once past it", async () => {
    const { checkpointStore, store, state, watchOver, count } = await setUpKeeping();
    await checkpointStore.set(RESTORES_FOUND, 1);
    await count(1, 0);
    await count(1, 1_000);
    state.now = 2_000;
    const watch = watchOver();
    await watch.start();
    const told: Promise<Declared>[] = [];
    state.raising = async (name) => {
      if (name === RESTORE_RECOUNTED_MARK) told.push(watch.declare({ reconciled: true }));
    };
    expect(await watch.check(at(state.now))).toBeNull();
    expect(await Promise.all(told)).toEqual([{ first: true, counted: true }]);
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(3);
    expect(await highestOf(store, RESTORE_COUNT_MARK)).toBe(3);
  });

  it("finds the restore another instance counted while it recounted, which took the number recounted to", async () => {
    const { checkpointStore, state, watchOver, count } = await setUpKeeping();
    await checkpointStore.set(RESTORES_FOUND, 1);
    await count(1, 0);
    await count(1, 1_000);
    state.now = 2_000;
    const watch = watchOver();
    await watch.start();
    state.raising = async (name) => {
      if (name === RESTORE_RECOUNTED_MARK) {
        await checkpointStore.set(RESTORE_COVERED, at(1_500).getTime());
      }
    };
    expect(await watch.check(at(state.now))).toEqual({ first: false });
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(2);
    expect(await watch.check(at(state.now))).toBeNull();
  });

  it("finds nothing in a recount another instance made first", async () => {
    const { checkpointStore, state, watchOver, count } = await setUpKeeping();
    await checkpointStore.set(RESTORES_FOUND, 1);
    await count(1, 0);
    await count(1, 1_000);
    state.now = 2_000;
    const watch = watchOver();
    await watch.start();
    state.reading = async (name) => {
      if (name === RESTORE_RECOUNTED_MARK) await checkpointStore.set(RESTORES_FOUND, 2);
    };
    expect(await watch.check(at(state.now))).toBeNull();
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(2);
    expect(await watch.check(at(state.now))).toBeNull();
  });

  it("counts nothing when the ledger fails as its marks are read again, and compares them once it answers", async () => {
    const { checkpointStore, entries, state, watchOver, count } = await setUpKeeping();
    await checkpointStore.set(RESTORES_FOUND, 1);
    const watch = watchOver();
    await watch.start();
    await count(4, 1_000);
    state.now = 2_000;
    state.reading = async (name) => {
      if (name === RESTORE_RECOUNTED_MARK) throw new Error("ledger is down");
    };
    await watch.verify(at(state.now));
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(1);
    expect(entries.map(({ message }) => message)).toEqual([
      "the forget ledger's mark could not be read",
    ]);
    state.reading = async () => undefined;
    expect(await watch.check(at(state.now))).toEqual({ first: true });
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(5);
  });

  it("keeps no caller waiting on a ledger that hangs, once it failed, and waits for it again once it answers", async () => {
    const { checkpointStore, state, watchOver, count } = await setUpKeeping();
    await checkpointStore.set(RESTORES_FOUND, 1);
    const watch = watchOver();
    await watch.start();
    await count(4, 1_000);
    state.now = 2_000;
    state.down = true;
    expect(await watch.check(at(state.now))).toBeNull();
    state.down = false;
    let answer: () => void = () => undefined;
    const hung = new Promise<void>((resolve) => {
      answer = resolve;
    });
    state.reading = () => hung;
    // Neither waits for the ledger, nor asks it twice.
    const asked = state.reads.get(RESTORE_MARK) ?? 0;
    expect(await watch.check(at(state.now))).toBeNull();
    expect(await watch.check(at(state.now))).toBeNull();
    expect(state.reads.get(RESTORE_MARK)).toBe(asked + 1);
    answer();
    expect(await watch.check(at(state.now))).toEqual({ first: true });
  });

  it("raises no count a recount moved to while the ledger does not take the recount, which the next check tells again", async () => {
    const { checkpointStore, store, entries, state, watchOver, count } = await setUpKeeping();
    await checkpointStore.set(RESTORES_FOUND, 1);
    await count(1, 0);
    await count(1, 1_000);
    state.now = 2_000;
    state.refused.add(RESTORE_RECOUNTED_MARK);
    const watch = watchOver();
    await watch.start();
    expect(await watch.check(at(state.now))).toBeNull();
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(2);
    expect(entries).toEqual([
      {
        level: "error",
        message: "the forget ledger's recount of restores could not be raised",
        fields: expect.objectContaining({ errorName: "Error" }),
      },
    ]);
    expect(await highestOf(store, RESTORE_COUNT_MARK)).toBe(1);
    state.refused.clear();
    state.now += GENERATION_INTERVAL_MS;
    expect(await watch.check(at(state.now))).toBeNull();
    const recounted = { value: 2, raisedAt: at(state.now).toISOString() };
    expect(await store.readMark(RESTORE_RECOUNTED_MARK)).toEqual([recounted]);
    expect((await store.readMark(RESTORE_COUNT_MARK))[0]).toEqual(recounted);
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(2);
  });

  it("counts one restore more where two counts took one number, once, and reads the recounts only while a count since meets one before it", async () => {
    const { checkpointStore, state, watchOver, count } = await setUpKeeping();
    await checkpointStore.set(RESTORES_FOUND, 1);
    await count(1, 0);
    // Counted again, while the ledger could not say the latest count.
    await count(1, 1_000);
    state.now = 2_000;
    const watch = watchOver();
    await watch.start();
    expect(await watch.check(at(state.now))).toBeNull();
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(2);
    const read = state.reads.get(RESTORE_RECOUNTED_MARK) ?? 0;
    for (let round = 1; round <= 3; round += 1) {
      state.now += GENERATION_INTERVAL_MS;
      expect(await watch.check(at(state.now))).toBeNull();
    }
    expect(state.reads.get(RESTORE_RECOUNTED_MARK) ?? 0).toBe(read);
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(2);
    // A later instance reads the recount once, and counts nothing more.
    const later = watchOver();
    await later.start();
    const before = state.reads.get(RESTORE_RECOUNTED_MARK) ?? 0;
    for (let round = 0; round < 3; round += 1) {
      expect(await later.check(at(state.now + round * GENERATION_INTERVAL_MS))).toBeNull();
    }
    expect((state.reads.get(RESTORE_RECOUNTED_MARK) ?? 0) - before).toBe(1);
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(2);
  });

  it("leaves two counts with one number to the next check when this one counts a restore, and to one whose ledger answers", async () => {
    const { checkpointStore, store, entries, state, watchOver, count } = await setUpKeeping();
    await checkpointStore.set(RESTORES_FOUND, 1);
    await count(1, 0);
    const watch = watchOver();
    await watch.start();
    await count(1, 1_000);
    // Another instance's mark past the database: a copy, which this check counts.
    await raiseTo(store, RESTORE_MARK, 9);
    expect(await watch.check(at(state.now))).toEqual({ first: true });
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(2);
    // Down, the next check compares nothing.
    state.down = true;
    expect(await watch.check(at(state.now + GENERATION_INTERVAL_MS))).toBeNull();
    expect(entries.map(({ message }) => message)).not.toContain(
      "the database could not be checked for a restore",
    );
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(2);
    state.down = false;
    expect(await watch.check(at(state.now + 2 * GENERATION_INTERVAL_MS))).toBeNull();
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(3);
  });

  it("leaves two counts with one number to the next check when this one counts a restore by the newest event it saw gone", async () => {
    const { checkpointStore, state, watchOver, count } = await setUpKeeping();
    await checkpointStore.set(RESTORES_FOUND, 1);
    await count(1, 0);
    const watch = watchOver();
    await watch.start();
    await count(1, 1_000);
    // It committed an event the stream no longer holds: a copy took it back.
    watch.saw({ id: "gone", position: 1 });
    expect(await watch.check(at(state.now))).toEqual({ first: true });
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(2);
    expect(await watch.check(at(state.now + GENERATION_INTERVAL_MS))).toBeNull();
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(3);
  });

  it("lets the generation's values go at most once a minute, the highest at its earliest time staying, and keeps every count", async () => {
    const { checkpointStore, store, stream, state, watchOver, count } = await setUpKeeping();
    await checkpointStore.set(RESTORES_FOUND, 2);
    await count(1, 0);
    await count(2, 1);
    const watch = watchOver();
    await watch.start();
    await watch.check(at(0));
    const counts = await store.readMark(RESTORE_COUNT_MARK);
    for (let round = 1; round <= 30; round += 1) {
      stream.head += 1;
      state.now = round * GENERATION_INTERVAL_MS;
      await watch.check(at(state.now));
    }
    const values = (await store.readMark(RESTORE_MARK)).map(({ value }) => value);
    expect(values.length).toBeLessThan(15);
    expect(values[0]).toBe(await checkpointStore.get(RESTORE_GENERATION));
    expect(counts).toHaveLength(2);
    // A count raised a minute on lets none of those before go.
    state.now += 2 * 60_000;
    expect((await watch.declare()).counted).toBe(true);
    expect(await store.readMark(RESTORE_COUNT_MARK)).toEqual([
      expect.objectContaining({ value: 3 }),
      ...counts,
    ]);
  });
});

describe("createRestoreWatch, two instances counting one restore at once", () => {
  it("leaves the count in a ledger whose reads show every write, at the time it was covered by, though the first instance's raise failed", async () => {
    const { checkpointStore } = await memory().createStorage();
    const store = await memory().createForgetLedger({ tenant: DEFAULT_TENANT });
    const failing = {
      readMark: (name: string) => store.readMark(name),
      raiseMark: async (name: string, mark: ForgetLedgerMark) => {
        if (name === RESTORE_COUNT_MARK) throw new Error("ledger is down");
        await store.raiseMark(name, mark);
      },
    };
    const watchOn = (marks: Pick<ForgetLedger, "readMark" | "raiseMark">, ms: number) =>
      createRestoreWatch({
        checkpoints: checkpointStore,
        events: { lastPosition: async () => 0, readAll: async () => [] },
        marks,
        clock: { now: () => at(ms) },
        logger: silentLogger,
      });
    const first = watchOn(failing, 0);
    const joining = watchOn(store, 5);
    await first.start();
    await joining.start();
    // Both committed an event a copy took back, and look at once.
    first.saw({ id: "gone", position: 1 });
    joining.saw({ id: "gone", position: 1 });
    const found = await Promise.all([first.check(at(0)), joining.check(at(5))]);
    expect(found.filter((restored) => restored?.first === true)).toHaveLength(1);
    expect(await checkpointStore.get(RESTORES_FOUND)).toBe(1);
    const covered = await checkpointStore.get(RESTORE_COVERED);
    expect(await store.readMark(RESTORE_COUNT_MARK)).toEqual([
      { value: 1, raisedAt: new Date(covered).toISOString() },
    ]);
  });
});

describe("createRestoreWatch, joining a count another instance made a moment before", () => {
  // Another instance takes the count first, as this one's compare sees, and covers it or not; once
  // this one reads the time, a third may count another restore past it.
  const joining = async ({ covers, countsOn }: { covers: boolean; countsOn: boolean }) => {
    const { checkpointStore } = await memory().createStorage();
    const store = await memory().createForgetLedger({ tenant: DEFAULT_TENANT });
    const checkpoints: CheckpointStore = {
      ...checkpointStore,
      get: async (name) => {
        const value = await checkpointStore.get(name);
        if (
          name === RESTORE_COVERED &&
          countsOn &&
          (await checkpointStore.get(RESTORES_FOUND)) === 1
        ) {
          await checkpointStore.set(RESTORES_FOUND, 2);
          await checkpointStore.set(RESTORE_COVERED, value + 1);
        }
        return value;
      },
      compareAndSet: async (name, from, to) => {
        if (name === RESTORES_FOUND && to === 1) {
          await checkpointStore.set(RESTORES_FOUND, 1);
          if (covers) await checkpointStore.set(RESTORE_COVERED, Date.parse(at(50).toISOString()));
          return false;
        }
        return checkpointStore.compareAndSet(name, from, to);
      },
    };
    const watch = createRestoreWatch({
      checkpoints,
      events: { lastPosition: async () => 0, readAll: async () => [] },
      marks: store,
      clock: { now: () => at(100) },
      logger: silentLogger,
    });
    await watch.start();
    watch.saw({ id: "gone", position: 1 });
    expect(await watch.check(at(100))).toEqual({ first: false });
    return store.readMark(RESTORE_COUNT_MARK);
  };

  it("raises the count at the time it was covered by, and nothing before the first covered it or once another count went past it", async () => {
    expect(await joining({ covers: true, countsOn: false })).toEqual([
      { value: 1, raisedAt: at(50).toISOString() },
    ]);
    expect(await joining({ covers: false, countsOn: false })).toEqual([]);
    expect(await joining({ covers: true, countsOn: true })).toEqual([]);
  });
});
