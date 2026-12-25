import { describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import type { ForgetLedgerEntry } from "../../adapter/storage/forget-ledger.ts";
import { memory } from "../../memory/index.ts";
import { PERSONAL_DATA_FORGOTTEN_EVENT } from "../../modules/bounda-events.ts";
import { isSealed } from "./crypto.ts";
import {
  address,
  type Category,
  DAY,
  deployment,
  files,
  runningClock,
  type Shape,
  stoppingPast,
} from "./moves.test-support.ts";

// A value past its days when the database accepted its field elsewhere is ended by the walk, which
// writes no entry: the forgetting of the key it left does, naming the move, so a copy restored from
// before ends it too, wherever the field is by then.

const TICK = 0.01;

// A ledger that counts what is asked of it, refuses what it is to append while `down`, and has
// something happen once, right after an append.
const ledgerStore = () => {
  const store = memory();
  const calls = { reads: 0, writes: 0 };
  const entries: ForgetLedgerEntry[] = [];
  const told = { down: false, after: null as (() => Promise<unknown>) | null };
  const counted: Adapter = {
    ...store,
    createForgetLedger: async (args) => {
      const ledger = await store.createForgetLedger(args);
      return {
        ...ledger,
        read: (asked) => {
          calls.reads += 1;
          return ledger.read(asked);
        },
        readLanded: (asked) => {
          calls.reads += 1;
          return ledger.readLanded(asked);
        },
        readMark: (name) => {
          calls.reads += 1;
          return ledger.readMark(name);
        },
        raiseMark: (name, mark) => {
          calls.writes += 1;
          return ledger.raiseMark(name, mark);
        },
        append: async (appended, options) => {
          calls.writes += 1;
          if (told.down) throw new Error("the ledger is down");
          await ledger.append(appended, options);
          entries.push(...appended);
          const { after } = told;
          told.after = null;
          await after?.();
        },
      };
    },
  };
  return {
    store: counted,
    entries,
    told,
    // What the work asks of the ledger.
    asking: async (work: () => Promise<unknown>) => {
      const before = { ...calls };
      await work();
      return { reads: calls.reads - before.reads, writes: calls.writes - before.writes };
    },
  };
};

const setup = (ledger: Adapter = memory()) => {
  const { adapter, copy } = files();
  const clock = runningClock();
  const deploy = deployment(ledger, clock);
  return {
    adapter,
    copy,
    deploy,
    // Days with no process running.
    stopped: (days: number) => {
      clock.set(new Date(clock.now().getTime() + days * DAY));
    },
  };
};

type Deployed = Awaited<ReturnType<ReturnType<typeof deployment>>>;

const seen = async ({ held, exports, asked }: Deployed) => ({
  held: await held(),
  read: await exports("the address"),
  asks: await asked(),
});

const GONE = { held: { address: null }, read: false, asks: [] };

const notedOf = async (adapter: Adapter, person = "c-1") =>
  (await (await adapter.createStorage()).personalKeys.list(person)).flatMap(
    ({ category, endedMoves }) => (endedMoves === undefined ? [] : [{ category, endedMoves }]),
  );

const acceptedAtOf = async (adapter: Adapter): Promise<string | undefined> =>
  (await (await adapter.createStorage()).acceptedDeclaration.get())?.fields?.[
    "event:customer.Ordered:address"
  ]?.acceptedAt;

describe("a copy from before a move that ended a value past its days, on SQLite (node:sqlite)", () => {
  // The address of c-1 through each category in turn, whose days end meanwhile, a copy taken
  // before the first move.
  const through = async (
    from: Category,
    moves: readonly { readonly to: Category; readonly stopped?: number }[],
    next: Category,
  ) => {
    const { copy, adapter, deploy, stopped } = setup();
    let live = await deploy(adapter, address(from));
    await live.order();
    await live.pass(TICK);
    const before = copy();
    for (const { to, stopped: days = 0 } of [...moves, { to: next }]) {
      await live.app.stop();
      stopped(days);
      live = await deploy(adapter, address(to));
      await live.app.acceptPersonalDataChanges();
      await live.pass(TICK);
    }
    const ofLive = await seen(live);
    await live.app.stop();
    const restored = await deploy(before, address(next));
    await restored.app.acceptPersonalDataChanges();
    await restored.pass(TICK);
    return { live: ofLive, copy: await seen(restored) };
  };

  it.each([
    [
      "the field back where the copy holds it",
      "census",
      [{ to: "contact" }, { to: "census", stopped: 400 }],
      "census",
    ],
    ["the field moved on since", "offers", [{ to: "census", stopped: 10 }], "archive"],
    [
      "two moves that each ended what the days of the last had",
      "census",
      [
        { to: "contact" },
        { to: "census", stopped: 31 },
        { to: "contact" },
        { to: "census", stopped: 31 },
      ],
      "archive",
    ],
  ] as const)("ends it with %s", async (_, from, moves, next) => {
    expect(await through(from, moves, next)).toEqual({ live: GONE, copy: GONE });
  });

  it("ends the scheduled command and the dead letter that hold it", async () => {
    const everywhere = (category: Category): Shape => ({
      ...address(category),
      reminding: category,
    });
    const { copy, adapter, deploy, stopped } = setup();
    const remind = ({ app }: Deployed, delay: string) =>
      (
        app.commands as unknown as Record<string, (payload: object, options: object) => unknown>
      ).remind?.({ customerId: "c-1", address: "the address" }, { delay });
    const sealed = async (database: Adapter) => {
      const { scheduler, deadLetterStore, personalKeys } = await database.createStorage();
      const keys = (await personalKeys.list("c-1")).map(({ key }) => key.fingerprint);
      return [
        ...(await scheduler.list({ limit: 10 })).map(({ command }) => command.payload),
        ...(await deadLetterStore.list({ limit: 10 })).map(({ payload }) => payload),
      ].map((payload) => {
        const { address: value } = payload as { readonly address: unknown };
        if (!isSealed(value)) return "in the clear";
        return keys.includes(value.$personal.key) ? "readable" : "gone";
      });
    };
    let live = await deploy(adapter, everywhere("census"));
    await live.order();
    await remind(live, "1s");
    for (let tries = 0; (await sealed(adapter)).length === 0 && tries < 9; tries += 1) {
      await live.pass(1);
    }
    await remind(live, "9000d");
    await live.pass(TICK);
    expect(await sealed(adapter)).toEqual(["readable", "readable"]);
    const before = copy();
    await live.app.stop();
    live = await deploy(adapter, everywhere("contact"));
    await live.app.acceptPersonalDataChanges();
    await live.pass(TICK);
    await live.app.stop();
    stopped(400);
    live = await deploy(adapter, everywhere("census"));
    await live.pass(TICK);
    const ended = await sealed(adapter);
    await live.app.stop();
    const restored = await deploy(before, everywhere("census"));
    await restored.pass(TICK);
    expect(ended).toEqual([]);
    expect(await sealed(before)).toEqual([]);
    expect(await restored.exports("the address")).toBe(false);
  });

  it("is told of the person whose value it ended, not of one whose activity kept theirs", async () => {
    const ledger = ledgerStore();
    const { copy, adapter, deploy, stopped } = setup(ledger.store);
    let live = await deploy(adapter, address("offers"));
    await live.order("c-1");
    await live.order("c-2");
    await live.pass(TICK);
    const before = copy();
    await live.pass(5);
    await live.order("c-2");
    await live.pass(TICK);
    await live.app.stop();
    stopped(4);
    live = await deploy(adapter, address("census"));
    await live.pass(TICK);
    const holds = async ({ held }: Deployed) => [await held("c-1"), await held("c-2")];
    const expected = [{ address: null }, { address: "census" }];
    expect(await holds(live)).toEqual(expected);
    await live.app.stop();
    expect(
      new Set(
        ledger.entries
          .filter(({ endedMoves }) => endedMoves !== undefined)
          .map(({ personId }) => personId),
      ),
    ).toEqual(new Set(["c-1"]));
    const restored = await deploy(before, address("contact"));
    await restored.pass(TICK);
    expect(await restored.held("c-1")).toEqual({ address: null });
  });
});

describe("a value a move ended, until its key is forgotten, on SQLite (node:sqlite)", () => {
  // The address accepted from `census` into `contact`, past its days there, and code that marks it
  // in `census` again, not yet run. A copy from before the two moves holds it in `census`, within
  // its days: nothing but the forget ledger ends it there.
  const overdue = async () => {
    const ledger = ledgerStore();
    const { copy, adapter, deploy, stopped } = setup(ledger.store);
    let first = await deploy(adapter, address("census"));
    await first.order();
    await first.pass(TICK);
    const before = copy();
    await first.app.stop();
    first = await deploy(adapter, address("contact"));
    await first.app.acceptPersonalDataChanges();
    await first.pass(TICK);
    await first.pass(1);
    expect(await first.held()).toEqual({ address: "contact" });
    await first.app.stop();
    stopped(400);
    ledger.entries.length = 0;
    const restored = async () => {
      const deployed = await deploy(before, address("census"));
      await deployed.pass(TICK);
      return deployed.held();
    };
    return { ledger, copy, before, adapter, deploy, restored };
  };

  it("is told on its key as it ends, and once the ledger takes the forgetting, in its entry", async () => {
    const { ledger, adapter, deploy, restored } = await overdue();
    ledger.told.down = true;
    const refused = await deploy(adapter, address("census"));
    await refused.pass(TICK).catch(() => {});
    const acceptedAt = await acceptedAtOf(adapter);
    const noted = [{ category: "contact", endedMoves: [acceptedAt] }];
    expect(await refused.held()).toEqual({ address: null });
    expect(await refused.exports("the address")).toBe(false);
    expect(await notedOf(adapter)).toEqual(noted);
    // Another process, once the ledger is back.
    await refused.app.stop();
    ledger.told.down = false;
    const live = await deploy(adapter, address("census"));
    await live.pass(1);
    expect(await notedOf(adapter)).toEqual([]);
    expect(ledger.entries[0]).toMatchObject({
      reason: "retention",
      committed: false,
      endedMoves: [acceptedAt],
    });
    expect(new Set(ledger.entries.map(({ eventId }) => eventId)).size).toBe(1);
    await live.app.stop();
    expect(await restored()).toEqual({ address: null });
  });

  it("tells nothing of a walk whose transaction the process never ended", async () => {
    const { adapter, deploy, restored } = await overdue();
    const cut = await deploy(stoppingPast(adapter, 0), address("census"));
    await cut.pass(TICK).catch(() => {});
    expect(await notedOf(adapter)).toEqual([]);
    await cut.app.stop();
    const live = await deploy(adapter, address("census"));
    await live.pass(TICK);
    expect(await live.held()).toEqual({ address: null });
    await live.app.stop();
    expect(await restored()).toEqual({ address: null });
  });

  // The process stops once the ledger has the intention: the database keeps the key and what it
  // tells, and the copy applies the intention.
  it("ends in the copy by an intention the database never committed, and in the entry it writes next", async () => {
    const { ledger, copy, adapter, deploy, restored } = await overdue();
    let stops = false;
    ledger.told.after = async () => {
      stops = true;
    };
    const stopping: Adapter = {
      ...adapter,
      createStorage: async (...args) => {
        const opened = await adapter.createStorage(...args);
        return {
          ...opened,
          transact: (work) =>
            stops ? Promise.reject(new Error("the process stopped")) : opened.transact(work),
        };
      },
    };
    const cut = await deploy(stopping, address("census"));
    await cut.pass(TICK).catch(() => {});
    await cut.app.stop();
    const acceptedAt = await acceptedAtOf(adapter);
    const intention = { committed: false, endedMoves: [acceptedAt] };
    expect(ledger.entries).toMatchObject([intention]);
    expect(await notedOf(adapter)).toEqual([{ category: "contact", endedMoves: [acceptedAt] }]);
    expect(await restored()).toEqual({ address: null });
    // A copy taken now holds the key, and what it tells, as the database does.
    const since = copy("since");
    for (const database of [adapter, since]) {
      const live = await deploy(database, address("census"));
      await live.pass(1);
      expect(await notedOf(database)).toEqual([]);
      await live.app.stop();
    }
  });

  it("is told by the forgetting the person asks for before the retention comes", async () => {
    const { ledger, adapter, deploy, restored } = await overdue();
    ledger.told.down = true;
    const live = await deploy(adapter, address("census"));
    await live.pass(TICK).catch(() => {});
    ledger.told.down = false;
    await live.forget("c-1");
    expect(ledger.entries[0]).toMatchObject({
      reason: "requested",
      endedMoves: [await acceptedAtOf(adapter)],
    });
    await live.app.stop();
    expect(await restored()).toEqual({ address: null });
  });

  // Another instance walks between the intention and its commit.
  it("takes an intention that names it when it ends between one and its commit", async () => {
    const { ledger, adapter, deploy } = await overdue();
    const live = await deploy(adapter, address("contact"));
    const { personalKeys, eventStore } = await adapter.createStorage();
    const [key] = await personalKeys.list("c-1");
    const move = "2026-03-11T00:00:00.000Z";
    ledger.told.after = () => personalKeys.noteEnded("c-1", key?.key.fingerprint ?? "", move);
    await live.forget("c-1");
    const events = await eventStore.readAll({ afterPosition: 0, limit: 100 });
    const forgettings = events.filter(({ type }) => type === PERSONAL_DATA_FORGOTTEN_EVENT);
    expect(forgettings).toHaveLength(1);
    const [first, second] = ledger.entries;
    expect(first).not.toHaveProperty("endedMoves");
    expect(second).toMatchObject({ eventId: forgettings[0]?.id, endedMoves: [move] });
  });

  // Two instances of the same code, each with its own worker.
  it("ends once, told in one forgetting, with two instances at work", async () => {
    const { ledger, adapter, deploy, restored } = await overdue();
    const instances = [
      await deploy(adapter, address("census")),
      await deploy(adapter, address("census")),
    ];
    await Promise.all(instances.map(({ pass }) => pass(TICK)));
    await Promise.all(instances.map(({ pass }) => pass(TICK)));
    const acceptedAt = await acceptedAtOf(adapter);
    const committed = new Set(
      ledger.entries.filter(({ committed }) => committed !== false).map(({ eventId }) => eventId),
    );
    expect(committed.size).toBe(1);
    const told = ledger.entries.find(({ eventId }) => committed.has(eventId));
    expect(told).toMatchObject({ committed: false, endedMoves: [acceptedAt] });
    expect(await notedOf(adapter)).toEqual([]);
    for (const { app } of instances) await app.stop();
    expect(await restored()).toEqual({ address: null });
  });

  // A limit: until the forgetting that follows the walk is in the ledger, nothing tells a copy.
  it("stays in a copy restored before the ledger takes that forgetting", async () => {
    const { ledger, adapter, deploy, restored } = await overdue();
    ledger.told.down = true;
    const live = await deploy(adapter, address("census"));
    await live.pass(TICK).catch(() => {});
    await live.app.stop();
    ledger.told.down = false;
    expect(await restored()).toEqual({ address: "census" });
  });

  it("ends in a database its entry is applied to by hand, and is told in that record too", async () => {
    const { ledger, adapter, deploy, before } = await overdue();
    const live = await deploy(adapter, address("census"));
    await live.pass(TICK);
    const acceptedAt = await acceptedAtOf(adapter);
    await live.app.stop();
    const [intention] = ledger.entries;
    // The ledger the copy runs with tells where the field went, and has lost the entry.
    ledger.entries.length = 0;
    const lost: Adapter = {
      ...ledger.store,
      createForgetLedger: async (args) => ({
        ...(await ledger.store.createForgetLedger(args)),
        readLanded: async () => [],
        read: async () => [],
      }),
    };
    const restored = await deploy(before, address("census"), lost);
    await restored.pass(TICK);
    expect(await restored.held()).toEqual({ address: "census" });
    await restored.app.applyAgain([intention as ForgetLedgerEntry]);
    expect(await restored.held()).toEqual({ address: null });
    expect(ledger.entries[0]).toMatchObject({
      appliedAgain: { eventId: intention?.eventId },
      endedMoves: [acceptedAt],
    });
  });
});

describe("the forget ledger of a database whose moves end values, on SQLite (node:sqlite)", () => {
  // What it is asked with no move told: what a walk ended goes with the key, in the entry of its
  // forgetting, and leaves no row.
  it("is asked no more for telling them", async () => {
    const ledger = ledgerStore();
    const { copy, adapter, deploy, stopped } = setup(ledger.store);
    const first = await deploy(adapter, address("offers"));
    await first.order();
    await first.pass(TICK);
    const before = copy();
    await first.app.stop();
    stopped(10);
    let live = first;
    const start = await ledger.asking(async () => {
      live = await deploy(adapter, address("census"));
    });
    const walk = await ledger.asking(() => live.pass(TICK));
    await live.pass(TICK);
    const idle = await ledger.asking(() => live.pass(TICK));
    const rows = (await (await adapter.createStorage()).checkpointStore.list()).length;
    await live.app.stop();
    const copied = await ledger.asking(() => deploy(before, address("census")));
    expect({ start, walk, idle, copied, rows }).toEqual({
      start: { reads: 8, writes: 13 },
      walk: { reads: 30, writes: 6 },
      idle: { reads: 6, writes: 0 },
      copied: { reads: 55, writes: 5 },
      rows: 15,
    });
  });
});

describe("what a copy still ends otherwise than its database, on SQLite (node:sqlite)", () => {
  // Written by code that names no move, as every ledger so far is.
  it("keeps what a move ended when its entry does not say so", async () => {
    const store = memory();
    const unnamed: Adapter = {
      ...store,
      createForgetLedger: async (args) => {
        const ledger = await store.createForgetLedger(args);
        return {
          ...ledger,
          append: (entries, options) =>
            ledger.append(
              entries.map(({ endedMoves: _, ...entry }) => entry),
              options,
            ),
        };
      },
    };
    const { copy, adapter, deploy, stopped } = setup(unnamed);
    let live = await deploy(adapter, address("census"));
    await live.order();
    await live.pass(TICK);
    const before = copy();
    await live.app.stop();
    live = await deploy(adapter, address("contact"));
    await live.app.acceptPersonalDataChanges();
    await live.pass(TICK);
    await live.app.stop();
    stopped(400);
    live = await deploy(adapter, address("census"));
    await live.pass(TICK);
    await live.app.stop();
    const restored = await deploy(before, address("census"));
    await restored.pass(TICK);
    expect(await restored.held()).toEqual({ address: "census" });
  });

  // Nobody had judged it when the copy was restored, so nothing tells the copy it was past its days.
  it("keeps what was past its days while no database ran, when the code then keeps it longer", async () => {
    const { copy, adapter, deploy, stopped } = setup();
    let live = await deploy(adapter, address("census"));
    await live.order();
    await live.pass(TICK);
    const before = copy();
    await live.app.stop();
    live = await deploy(adapter, address("contact"));
    await live.app.acceptPersonalDataChanges();
    await live.pass(TICK);
    await live.app.stop();
    stopped(31);
    const restored = await deploy(before, address("archive"));
    await restored.pass(TICK);
    expect(await restored.held()).toEqual({ address: "archive" });
    await restored.app.stop();
    live = await deploy(adapter, address("archive"));
    await live.pass(TICK);
    expect(await live.held()).toEqual({ address: null });
  });

  // The database has nothing left to move, and the copy, whose value went before its start noted
  // the move, asks as if it had.
  it("asks to move on a field whose values are all gone, when the database never ran that code", async () => {
    const { copy, adapter, deploy, stopped } = setup();
    let live = await deploy(adapter, address("offers"));
    await live.order();
    await live.pass(TICK);
    const before = copy();
    await live.app.stop();
    stopped(10);
    live = await deploy(adapter, address("census"));
    await live.pass(TICK);
    await live.app.stop();
    const restored = await deploy(before, address("contact"));
    await restored.pass(TICK);
    expect(await seen(restored)).toEqual({ ...GONE, asks: ["census->contact"] });
    await restored.app.stop();
    live = await deploy(adapter, address("contact"));
    await live.pass(TICK);
    expect(await seen(live)).toEqual(GONE);
  });

  it("ends what an activity after the backup kept, the field back where its days are few", async () => {
    const { copy, adapter, deploy } = setup();
    const live = await deploy(adapter, address("offers"));
    await live.order();
    await live.pass(3);
    const before = copy();
    await live.pass(2);
    await live.order();
    await live.pass(3);
    expect(await live.held()).toEqual({ address: "offers" });
    await live.app.stop();
    const restored = await deploy(before, address("offers"));
    await restored.pass(TICK);
    expect(await restored.held()).toEqual({ address: null });
  });
});
