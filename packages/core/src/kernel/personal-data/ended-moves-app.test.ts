import { describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import type { ForgetLedgerEntry } from "../../adapter/storage/forget-ledger.ts";
import { memory } from "../../memory/index.ts";
import { PERSONAL_DATA_FORGOTTEN_EVENT } from "../../modules/bounda-events.ts";
import { isSealed } from "./crypto.ts";
import {
  address,
  type Category,
  type deployment,
  ordersOf,
  type Shape,
  setup,
  stoppingPast,
  unread,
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

// What the walk notes of the address c-1 ordered with, ended as it left the category, `contact`
// where not said: the move by when the database accepted it, and the event.
const endedOf = async (adapter: Adapter, category: Category = "contact") => {
  const { acceptedDeclaration, eventStore } = await adapter.createStorage();
  const accepted = (await acceptedDeclaration.get())?.fields?.["event:customer.Ordered:address"];
  const events = await eventStore.readAll({ afterPosition: 0, limit: 100 });
  const records = events.filter(({ type }) => type === "Ordered").map(({ id }) => id);
  return [{ acceptedAt: accepted?.acceptedAt, category, records }];
};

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
    const endedMoves = await endedOf(adapter);
    const noted = [{ category: "contact", endedMoves }];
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
      endedMoves,
    });
    expect(new Set(ledger.entries.map(({ eventId }) => eventId)).size).toBe(1);
    await live.app.stop();
    expect(await restored()).toEqual({ address: null });
  });

  it.each([
    ["that ran", false],
    ["another took the place of", true],
  ])("tells nothing of a command %s before the walk wrote it again", async (_, replaced) => {
    const ledger = ledgerStore();
    const { adapter, deploy, stopped } = setup(ledger.store);
    const reminding = (category: Category): Shape => ({
      ...address(category),
      reminding: category,
    });
    const live = await deploy(adapter, reminding("contact"));
    await live.order();
    await live.pass(TICK);
    await (
      live.app.commands as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>
    ).remind?.({ customerId: "c-1", address: "the address" }, { delay: "9000d" });
    await live.app.stop();
    stopped(40);
    const running: Adapter = {
      ...adapter,
      createStorage: async (...args) => {
        const opened = await adapter.createStorage(...args);
        return {
          ...opened,
          transact: (work) =>
            opened.transact((transaction) =>
              work({
                ...transaction,
                scheduler: {
                  ...transaction.scheduler,
                  reseal: async (args) => {
                    const held = await transaction.scheduler.get(args.dedupeKey);
                    await transaction.scheduler.cancel(args.dedupeKey);
                    if (replaced && held !== null) {
                      const { command, executeAt, context } = held;
                      await transaction.scheduler.schedule({
                        dedupeKey: args.dedupeKey,
                        command: { ...command, payload: { customerId: "c-2" } },
                        executeAt: new Date(executeAt),
                        scheduledAt: new Date(executeAt),
                        context,
                      });
                    }
                    await transaction.scheduler.reseal(args);
                  },
                },
              }),
            ),
        };
      },
    };
    ledger.told.down = true;
    await (await deploy(running, reminding("census"))).pass(TICK).catch(() => {});
    const { personalKeys, scheduler } = await adapter.createStorage();
    expect(await scheduler.list()).toHaveLength(replaced ? 1 : 0);
    expect((await personalKeys.list("c-1")).map(({ category }) => category)).toContain("contact");
    // The event it ended all the same.
    expect(await notedOf(adapter)).toEqual([
      { category: "contact", endedMoves: await endedOf(adapter) },
    ]);
  });

  // Told in the transaction that ends the value: a process stopped right after it left both, and
  // one stopped before its commit neither.
  it.each([
    ["is told by a process that stopped once the walk was in", true],
    ["is still there, told of by nothing, when the commit of the walk failed", false],
  ])("%s", async (_, committed) => {
    const { adapter, deploy, restored } = await overdue();
    let walked = false;
    const refusing = async (): Promise<never> => {
      throw new Error("the process stopped");
    };
    const stopping: Adapter = {
      ...adapter,
      createStorage: async (...args) => {
        const opened = await adapter.createStorage(...args);
        return {
          ...opened,
          personalKeys: {
            ...opened.personalKeys,
            noteEnded: (...noted) =>
              walked ? refusing() : opened.personalKeys.noteEnded(...noted),
          },
          transact: async (work) => {
            if (walked) return refusing();
            return opened.transact(async (transaction) => {
              let resealed = false;
              const result = await work({
                ...transaction,
                eventStore: {
                  ...transaction.eventStore,
                  reseal: async (events) => {
                    resealed = true;
                    return transaction.eventStore.reseal(events);
                  },
                },
              });
              if (resealed) {
                walked = true;
                if (!committed) return refusing();
              }
              return result;
            });
          },
        };
      },
    };
    const cut = await deploy(stopping, address("census"));
    await cut.pass(TICK).catch(() => {});
    await cut.app.stop();
    expect(walked).toBe(true);
    expect(await notedOf(adapter)).toEqual(
      committed ? [{ category: "contact", endedMoves: await endedOf(adapter) }] : [],
    );
    const live = await deploy(adapter, address("census"));
    await live.pass(TICK);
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
    const endedMoves = await endedOf(adapter);
    const intention = { committed: false, endedMoves };
    expect(ledger.entries).toMatchObject([intention]);
    expect(await notedOf(adapter)).toEqual([{ category: "contact", endedMoves }]);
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
      endedMoves: await endedOf(adapter),
    });
    await live.app.stop();
    expect(await restored()).toEqual({ address: null });
  });

  // The person back before asking, the law keeps the key past the request, and what it tells of.
  it("is told by the forgetting that keeps its key past a request, and on the key until it goes", async () => {
    const ledger = ledgerStore();
    const { copy, adapter, deploy, stopped } = setup(ledger.store);
    const exempt = (category: Category): Shape => ({ ...address(category), exempt: "receipts" });
    let live = await deploy(adapter, exempt("receipts"));
    await live.order();
    await live.pass(TICK);
    const before = copy();
    await live.app.stop();
    stopped(400);
    ledger.told.down = true;
    live = await deploy(adapter, exempt("invoices"));
    await live.pass(TICK).catch(() => {});
    ledger.told.down = false;
    const endedMoves = await endedOf(adapter, "receipts");
    await live.order();
    await live.forget("c-1");
    expect(ledger.entries[0]).toMatchObject({ reason: "requested", endedMoves });
    expect(await notedOf(adapter)).toEqual([{ category: "receipts", endedMoves }]);
    const kept = [["gone"], ["invoices, kept"]];
    expect(await ordersOf(adapter)).toEqual(kept);
    const restored = await deploy(before, exempt("invoices"));
    await restored.pass(TICK);
    expect(await ordersOf(before)).toEqual(kept.slice(0, 1));
    await restored.app.stop();
    ledger.entries.length = 0;
    await live.pass(400);
    expect(await notedOf(adapter)).toEqual([]);
    expect(await ordersOf(adapter)).toEqual(kept);
    expect(ledger.entries[0]).toMatchObject({ reason: "retention", endedMoves });
  });

  // Another instance walks between the intention and its commit.
  it("takes an intention that names it when it ends between one and its commit", async () => {
    const { ledger, adapter, deploy } = await overdue();
    const live = await deploy(adapter, address("contact"));
    const { personalKeys, eventStore } = await adapter.createStorage();
    const [key] = await personalKeys.list("c-1");
    const move = { acceptedAt: "2026-03-11T00:00:00.000Z", category: "contact", records: ["e-1"] };
    ledger.told.after = () => personalKeys.noteEnded("c-1", key?.key.fingerprint ?? "", [move]);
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
    const endedMoves = await endedOf(adapter);
    const committed = new Set(
      ledger.entries.filter(({ committed }) => committed !== false).map(({ eventId }) => eventId),
    );
    expect(committed.size).toBe(1);
    const told = ledger.entries.find(({ eventId }) => committed.has(eventId));
    expect(told).toMatchObject({ committed: false, endedMoves });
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
    const endedMoves = await endedOf(adapter);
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
      endedMoves,
    });
  });
});

// A database whose process stops for good once `stop` is called.
const stoppable = (adapter: Adapter) => {
  let stopped = false;
  const stop = async () => {
    stopped = true;
  };
  const stopping: Adapter = {
    ...adapter,
    createStorage: async (...args) => {
      const opened = await adapter.createStorage(...args);
      return {
        ...opened,
        transact: (work) =>
          stopped ? Promise.reject(new Error("the process stopped")) : opened.transact(work),
      };
    },
  };
  return { adapter: stopping, stop };
};

describe("what a move took on beside a value it ended, on SQLite (node:sqlite)", () => {
  const next: Shape = { fields: { email: "census", address: "census" } };

  // One deploy moves both to `census`: the address, past its days in `offers`, ends, and the email,
  // within those of `contact`, goes there, which the law keeps through a request.
  const moved = async () => {
    const ledger = ledgerStore();
    const { copy, adapter, deploy, stopped } = setup(ledger.store);
    const live = await deploy(adapter, { fields: { email: "contact", address: "offers" } });
    await live.order();
    await live.pass(TICK);
    const before = copy();
    await live.app.stop();
    stopped(10);
    return { ledger, adapter, before, deploy };
  };
  const KEPT = [["census, kept", "gone"]];

  it("stays in a copy, though one forgetting of the person took both keys", async () => {
    const { adapter, before, deploy } = await moved();
    const live = await deploy(adapter, next);
    await live.forget("c-1");
    await live.pass(TICK);
    expect(await ordersOf(adapter)).toEqual(KEPT);
    await live.app.stop();
    const restored = await deploy(before, next);
    await restored.pass(TICK);
    expect(await ordersOf(before)).toEqual(KEPT);
  });

  it("stays in the database that commits its own intention after a process stopped", async () => {
    const { ledger, adapter, deploy } = await moved();
    const stopping = stoppable(adapter);
    const cut = await deploy(stopping.adapter, next);
    ledger.told.after = stopping.stop;
    await expect(cut.forget("c-1")).rejects.toThrow("the process stopped");
    await cut.app.stop();
    const live = await deploy(adapter, next);
    await live.pass(TICK);
    expect(await ordersOf(adapter)).toEqual(KEPT);
  });

  // The address of the first of two orders ended by a walk that stops there, and that of the second
  // moved on alive by the next, the person active since.
  const activeBetween = async () => {
    const ledger = ledgerStore();
    const { copy, adapter, deploy, stopped } = setup(ledger.store);
    let live = await deploy(adapter, address("census"));
    await live.order();
    await live.order();
    await live.pass(TICK);
    const before = copy();
    await live.app.stop();
    live = await deploy(adapter, address("contact"));
    await live.app.acceptPersonalDataChanges();
    await live.pass(TICK);
    await live.pass(TICK);
    await live.app.stop();
    stopped(400);
    const cut = await deploy(stoppingPast(adapter, 1), address("census"));
    await cut.pass(TICK).catch(() => {});
    await cut.app.stop();
    live = await deploy(adapter, address("census"));
    await live.order();
    await live.pass(TICK);
    expect(await ordersOf(adapter)).toEqual([["gone"], ["census"], ["census"]]);
    return { ledger, adapter, before, deploy, live };
  };

  it("stays in a copy when the person was active between two batches of the walk", async () => {
    const { adapter, before, deploy, live } = await activeBetween();
    await live.pass(31);
    await live.pass(TICK);
    expect(await notedOf(adapter)).toEqual([]);
    expect(await ordersOf(adapter)).toEqual([["gone"], ["census"], ["census"]]);
    await live.app.stop();
    const restored = await deploy(before, address("census"));
    await restored.pass(TICK);
    expect(await ordersOf(before)).toEqual([["gone"], ["census"]]);
  });

  it("stays in the database that commits its own intention later", async () => {
    const { ledger, adapter, deploy, live } = await activeBetween();
    await live.app.stop();
    const stopping = stoppable(adapter);
    const cut = await deploy(stopping.adapter, address("census"));
    ledger.told.after = stopping.stop;
    await expect(cut.forget("c-1", "contact")).rejects.toThrow("the process stopped");
    await cut.app.stop();
    const again = await deploy(adapter, address("census"));
    await again.pass(TICK);
    expect(await notedOf(adapter)).toEqual([]);
    expect(await ordersOf(adapter)).toEqual([["gone"], ["census"], ["census"]]);
  });

  // A retention's intention its database leaves, which says nothing of what a move ended since: the
  // next reconciliation commits it as it is.
  const leftBehind = async () => {
    const ledger = ledgerStore();
    const { adapter, deploy, stopped } = setup(ledger.store);
    const live = await deploy(adapter, address("offers"));
    await live.order();
    await live.pass(TICK);
    ledger.entries.length = 0;
    const { personalKeys } = await adapter.createStorage();
    const [key] = await personalKeys.list("c-1");
    const endedMoves = [
      { acceptedAt: "2026-03-02T00:00:00.000Z", category: "offers", records: ["e-1"] },
    ];
    ledger.told.after = () => personalKeys.noteEnded("c-1", key?.key.fingerprint ?? "", endedMoves);
    await live.pass(8);
    expect(ledger.entries[0]).not.toHaveProperty("endedMoves");
    expect(await personalKeys.list("c-1")).toHaveLength(1);
    return { ledger, adapter, deploy, stopped, live, personalKeys, endedMoves };
  };

  it("is told apart in an entry of its own when an intention that says nothing of it is committed", async () => {
    const { ledger, adapter, deploy, live, personalKeys, endedMoves } = await leftBehind();
    await live.app.stop();
    const [intention] = ledger.entries;
    // Told, and stopped before the commit, which the next process tells again.
    const stopping = stoppable(adapter);
    ledger.told.after = stopping.stop;
    const cut = await deploy(stopping.adapter, address("offers"));
    await cut.pass(TICK).catch(() => {});
    await cut.app.stop();
    expect(await personalKeys.list("c-1")).toHaveLength(1);
    const again = await deploy(adapter, address("offers"));
    await again.pass(TICK);
    expect(await again.held()).toEqual({ address: null });
    expect(await personalKeys.list("c-1")).toEqual([]);
    const told = ledger.entries.filter(
      ({ endedMoves: named, forgottenAt }) =>
        named !== undefined && forgottenAt === intention?.forgottenAt,
    );
    expect(told).toHaveLength(2);
    expect(new Set(told.map(({ eventId }) => eventId)).size).toBe(1);
    expect(told[0]).toMatchObject({
      personId: "c-1",
      fingerprints: intention?.fingerprints,
      endedMoves,
    });
  });

  it("holds back neither that forgetting nor the start while the ledger takes no entry", async () => {
    const { ledger, adapter, deploy, stopped, live, personalKeys } = await leftBehind();
    await live.app.stop();
    stopped(1);
    ledger.told.down = true;
    const again = await deploy(adapter, address("offers"));
    expect(await again.held()).toEqual({ address: null });
    expect(await personalKeys.list("c-1")).toEqual([]);
  });

  it("holds back neither that forgetting nor the freeze of its tenant", async () => {
    const { live, personalKeys } = await leftBehind();
    await live.app.freezeTenant("default");
    expect(await personalKeys.list("c-1")).toEqual([]);
  });

  // Applied by hand once the person was active in the copy, whose own retention then keeps it.
  it("stays in a copy whose person is active, what the move ended included", async () => {
    const ledger = ledgerStore();
    const { copy, adapter, deploy, stopped } = setup(ledger.store);
    const at = (email: Category, address: Category): Shape => ({ fields: { email, address } });
    let live = await deploy(adapter, at("census", "census"));
    await live.order();
    await live.pass(TICK);
    const before = copy();
    await live.app.stop();
    live = await deploy(adapter, at("contact", "contact"));
    await live.app.acceptPersonalDataChanges();
    await live.pass(TICK);
    await live.app.stop();
    stopped(400);
    live = await deploy(adapter, at("contact", "census"));
    await live.pass(TICK);
    expect(await ordersOf(adapter)).toEqual([["gone", "gone"]]);
    await live.app.stop();
    const entry = ledger.entries.find(({ endedMoves }) => endedMoves !== undefined);
    const restored = await deploy(before, at("contact", "census"), unread(ledger.store));
    await restored.order();
    await restored.pass(TICK);
    await restored.app.applyAgain([entry as ForgetLedgerEntry]);
    expect(await ordersOf(before)).toEqual([
      ["contact", "census"],
      ["contact", "census"],
    ]);
  });

  // The forgetting of the phone puts both addresses in the copy under one key of `contact`, where
  // they were then: the walk of the database ended the first there, and took the second on.
  it("stays in a copy where one key seals both by the time the entry is applied", async () => {
    const ledger = ledgerStore();
    const { copy, adapter, deploy, stopped } = setup(ledger.store);
    const at = (category: Category): Shape => ({ fields: { address: category, phone: "offers" } });
    let live = await deploy(adapter, at("census"));
    await live.order();
    await live.order();
    await live.pass(TICK);
    const before = copy();
    await live.app.stop();
    live = await deploy(adapter, at("contact"));
    await live.app.acceptPersonalDataChanges();
    await live.pass(TICK);
    await live.pass(TICK);
    await live.forget("c-1", "offers");
    await live.pass(TICK);
    await live.app.stop();
    stopped(400);
    const cut = await deploy(stoppingPast(adapter, 1), at("census"));
    await cut.pass(TICK).catch(() => {});
    await cut.app.stop();
    live = await deploy(adapter, at("census"));
    await live.order();
    await live.pass(TICK);
    await live.pass(31);
    await live.pass(TICK);
    const [first, second] = await ordersOf(adapter);
    expect([first, second]).toEqual([
      ["gone", "gone"],
      ["census", "gone"],
    ]);
    await live.app.stop();
    const restored = await deploy(before, at("census"), unread(ledger.store));
    await restored.pass(TICK);
    await restored.app.applyAgain(ledger.entries.filter(({ committed }) => committed === false));
    await restored.pass(TICK);
    expect((await ordersOf(before)).slice(0, 2)).toEqual([first, second]);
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
      copied: { reads: 65, writes: 5 },
      rows: 15,
    });
  });
});

describe("what a copy still ends otherwise than its database, on SQLite (node:sqlite)", () => {
  // Written by code that names neither, as every ledger so far is.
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
              entries.map(({ endedMoves: _, origins: __, ...entry }) => entry),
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
