import { describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import type {
  AcceptedDeclaration,
  AcceptedField,
} from "../../adapter/storage/accepted-declaration-store.ts";
import type { ForgetLedgerEntry } from "../../adapter/storage/forget-ledger.ts";
import { memory } from "../../memory/index.ts";
import { acceptedFieldOf } from "./accepted-declaration.ts";
import { isSealed } from "./crypto.ts";
import { address, type Category, setup, stoppingPast } from "./moves.test-support.ts";

// A restored copy knows of a person's activity up to its backup only, by which a value may look past
// its days as it moves. It ends the value only where its database could have.

const TICK = 0.01;
const FIELD = "event:customer.Ordered:address";

const ledgerStore = () => {
  const store = memory();
  const entries: ForgetLedgerEntry[] = [];
  // `landed` is told once it took an entry.
  const told: { refuses: boolean; landed?: (() => void) | undefined } = { refuses: false };
  const over: Adapter = {
    ...store,
    createForgetLedger: async (args) => {
      const ledger = await store.createForgetLedger(args);
      return {
        ...ledger,
        append: async (appended, options) => {
          if (told.refuses) throw new Error("the ledger is down");
          await ledger.append(appended, options);
          entries.push(...appended);
          told.landed?.();
        },
      };
    },
  };
  return { store: over, entries, told };
};

const declarationIn = async (adapter: Adapter): Promise<AcceptedDeclaration | null> =>
  (await adapter.createStorage()).acceptedDeclaration.get();

// Where the address of each order of a person is, `gone` with its key.
const ordersOf = async (adapter: Adapter, person = "c-1"): Promise<readonly string[]> => {
  const { eventStore, personalKeys } = await adapter.createStorage();
  const held = new Set((await personalKeys.list(person)).map(({ key }) => key.fingerprint));
  const events = await eventStore.readAll({ afterPosition: 0, limit: 1000 });
  return events
    .filter(({ type, aggregateId }) => type === "Ordered" && aggregateId === person)
    .map(({ payload }) => {
      const { address: value } = payload as { readonly address: unknown };
      if (!isSealed(value)) return "in the clear";
      return held.has(value.$personal.key) ? (value.$personal.category ?? "default") : "gone";
    });
};

const fieldIn = async (adapter: Adapter): Promise<AcceptedField | undefined> =>
  (await declarationIn(adapter))?.fields?.[FIELD];

describe("a copy whose database moved a value on, on SQLite (node:sqlite)", () => {
  interface Move {
    readonly to: Category;
    // Days stopped before it.
    readonly after: number;
  }

  // The database is backed up in `from`, makes its moves, and the backup is then started under the
  // last code given.
  const restored = async (from: Category, moves: readonly Move[], under: Move) => {
    const { adapter, copy, deploy, stopped } = setup(ledgerStore().store);
    let live = await deploy(adapter, address(from));
    await live.order();
    await live.pass(TICK);
    const backup = copy();
    for (const { to, after } of moves) {
      await live.app.stop();
      stopped(after);
      live = await deploy(adapter, address(to));
      await live.pass(TICK);
    }
    await live.app.stop();
    stopped(under.after);
    const started = await deploy(backup, address(under.to));
    await started.pass(TICK);
    await started.pass(TICK);
    return ordersOf(backup);
  };

  it("keeps it when it was within its days at the move, though not at the one it is started for", async () => {
    expect(
      await restored("offers", [{ to: "census", after: 3 }], { to: "archive", after: 10 }),
    ).toEqual(["archive"]);
    expect(
      await restored("offers", [{ to: "contact", after: 3 }], { to: "census", after: 5 }),
    ).toEqual(["census"]);
  });

  it("keeps it when it was within its days at each of several", async () => {
    const moves: readonly Move[] = [
      { to: "archive", after: 3 },
      { to: "census", after: 31 },
    ];
    expect(await restored("offers", moves, { to: "archive", after: 3 })).toEqual(["archive"]);
    const back: readonly Move[] = [
      { to: "census", after: 29 },
      { to: "archive", after: 431 },
    ];
    expect(await restored("contact", back, { to: "census", after: 39 })).toEqual(["archive"]);
  });

  it("ends it when it was past them at one, as its database did", async () => {
    expect(
      await restored("offers", [{ to: "census", after: 8 }], { to: "archive", after: 1 }),
    ).toEqual(["gone"]);
  });

  // By what it knows of the person, the address was past its days in `offers` as it moved.
  it.each<Category>(["census", "archive"])(
    "keeps it for a person active after the backup, started under `%s`",
    async (under) => {
      const ledger = ledgerStore();
      const { adapter, copy, deploy, stopped } = setup(ledger.store);
      let live = await deploy(adapter, address("offers"));
      await live.order();
      await live.order("c-2");
      await live.pass(TICK);
      const backup = copy();
      await live.pass(5);
      await live.order();
      await live.pass(TICK);
      await live.app.stop();
      stopped(5);
      live = await deploy(adapter, address("census"));
      await live.pass(TICK);
      await live.pass(TICK);
      expect(await ordersOf(adapter)).toEqual(["census", "census"]);
      await live.app.stop();
      const started = await deploy(backup, address(under));
      await started.pass(TICK);
      await started.pass(TICK);
      expect(await ordersOf(backup)).toEqual([under]);
      // The other's, which it ended.
      expect(await ordersOf(backup, "c-2")).toEqual(["gone"]);
    },
  );

  it("ends it when the person was active in the copy alone, after the move", async () => {
    const ledger = ledgerStore();
    const { adapter, copy, deploy, stopped } = setup(ledger.store);
    let live = await deploy(adapter, address("offers"));
    await live.order();
    await live.pass(TICK);
    const backup = copy();
    await live.app.stop();
    stopped(8);
    ledger.told.refuses = true;
    live = await deploy(adapter, address("census"));
    await live.pass(TICK);
    expect(await ordersOf(adapter)).toEqual(["gone"]);
    await live.app.stop();
    ledger.told.refuses = false;
    // Stopped before its walk.
    const active = await deploy(backup, address("census"));
    await active.order();
    await active.app.stop();
    stopped(20);
    const later = await deploy(backup, address("archive"));
    await later.pass(TICK);
    expect(await ordersOf(backup)).toEqual(["gone", "archive"]);
  });

  // A limit: nothing tells the copy that its database never held the address.
  it("keeps one written in the copy alone before a move its database ended none at", async () => {
    const { adapter, copy, deploy, stopped } = setup(ledgerStore().store);
    let live = await deploy(adapter, address("offers"));
    await live.order();
    await live.pass(TICK);
    const backup = copy();
    const apart = await deploy(backup, address("offers"));
    await apart.order("c-2");
    await apart.app.stop();
    await live.pass(6);
    await live.order();
    await live.pass(TICK);
    await live.app.stop();
    stopped(3);
    live = await deploy(adapter, address("census"));
    await live.pass(TICK);
    await live.app.stop();
    const restored = await deploy(backup, address("census"));
    await restored.pass(TICK);
    expect(await ordersOf(backup, "c-2")).toEqual(["census"]);
  });

  it("keeps it for a person the retention could not reach at the move", async () => {
    const { adapter, copy, deploy, stopped } = setup(ledgerStore().store);
    let live = await deploy(adapter, address("contact"));
    await live.order();
    await live.pass(TICK);
    const backup = copy();
    await live.pass(5);
    await live.app.restrict("c-1", { ground: "accuracy-contested" });
    await live.app.stop();
    stopped(40);
    live = await deploy(adapter, address("census"));
    await live.pass(TICK);
    await live.app.unrestrict("c-1", { notice: "given" });
    await live.pass(2);
    expect(await ordersOf(adapter)).toEqual(["census"]);
    await live.app.stop();
    const started = await deploy(backup, address("census"));
    await started.pass(TICK);
    await started.pass(TICK);
    expect(await ordersOf(backup)).toEqual(["census"]);
  });
});

// A database whose process stops for good when it is told to.
const stoppable = (adapter: Adapter) => {
  const process = { stopped: false };
  const over: Adapter = {
    ...adapter,
    createStorage: async (...args) => {
      const opened = await adapter.createStorage(...args);
      return {
        ...opened,
        transact: async (work) => {
          if (process.stopped) throw new Error("the process stopped");
          return opened.transact(work);
        },
      };
    },
  };
  return { over, process };
};

describe("a copy of a database that had forgotten a value before it moved on, on SQLite (node:sqlite)", () => {
  // The walk of the last move ended nothing, as nothing was left.
  it.each([
    { again: "objected", options: { objection: true } as const },
    { again: "asked again", options: undefined },
  ])("ends it when the person asked to be forgotten and then $again", async ({ options }) => {
    const { adapter, copy, deploy, stopped } = setup(ledgerStore().store);
    let live = await deploy(adapter, address("contact"));
    await live.order();
    await live.pass(TICK);
    const backup = copy();
    await live.app.stop();
    stopped(6);
    live = await deploy(adapter, address("census"));
    await live.pass(TICK);
    await live.app.forget("c-1");
    await live.pass(TICK);
    expect(await ordersOf(adapter)).toEqual(["census"]);
    await live.app.stop();
    stopped(366);
    live = await deploy(adapter, address("contact"));
    await live.app.acceptPersonalDataChanges();
    await live.pass(TICK);
    expect(await ordersOf(adapter)).toEqual(["gone"]);
    await live.app.forget("c-1", options);
    await live.pass(TICK);
    await live.app.stop();
    stopped(1);
    live = await deploy(adapter, address("census"));
    await live.pass(TICK);
    await live.app.stop();
    const started = await deploy(backup, address("census"));
    await started.pass(TICK);
    await started.pass(TICK);
    expect(await ordersOf(backup)).toEqual(["gone"]);
    expect(await started.exports("the address")).toBe(false);
  });

  it("ends it when a process stopped as it forgot, and the person asked again after the moves", async () => {
    const ledger = ledgerStore();
    const { adapter, copy, deploy, stopped } = setup(ledger.store);
    const { over, process } = stoppable(adapter);
    let live = await deploy(over, address("contact"));
    await live.order();
    await live.pass(TICK);
    const backup = copy();
    ledger.told.landed = () => {
      process.stopped = true;
    };
    await live.app.forget("c-1").catch(() => {});
    ledger.told.landed = undefined;
    await live.app.stop().catch(() => {});
    // Out of reach until the address moved again.
    ledger.told.refuses = true;
    stopped(40);
    live = await deploy(adapter, address("contact"));
    await live.pass(TICK);
    await live.app.stop();
    live = await deploy(adapter, address("receipts"));
    await live.pass(TICK);
    await live.order();
    await live.app.stop();
    stopped(1);
    live = await deploy(adapter, address("invoices"));
    ledger.told.refuses = false;
    await live.app.forget("c-1");
    await live.pass(1);
    await live.pass(TICK);
    expect(await ordersOf(adapter)).toEqual(["gone", "invoices"]);
    await live.app.stop();
    const started = await deploy(backup, address("invoices"));
    await started.pass(TICK);
    await started.pass(TICK);
    expect(await ordersOf(backup)).toEqual(["gone"]);
    expect(await started.exports("the address")).toBe(false);
  });
});

// A database whose process stops for good once a transaction that seals an event again committed.
const stoppingOnceResealed = (adapter: Adapter): Adapter => {
  let stopped = false;
  return {
    ...adapter,
    createStorage: async (...args) => {
      const opened = await adapter.createStorage(...args);
      return {
        ...opened,
        transact: async (work) => {
          if (stopped) throw new Error("the process stopped");
          let resealed = false;
          const done = await opened.transact((transaction) =>
            work({
              ...transaction,
              eventStore: {
                ...transaction.eventStore,
                reseal: (events) => {
                  resealed = true;
                  return transaction.eventStore.reseal(events);
                },
              },
            }),
          );
          stopped = resealed;
          return done;
        },
      };
    },
  };
};

describe("what a walk tells the ledger it ended, on SQLite (node:sqlite)", () => {
  // Both orders past their days in `offers` as they move, the walk cut before the second.
  const cutHalfway = async () => {
    const { adapter, deploy, stopped } = setup(ledgerStore().store);
    const live = await deploy(adapter, address("offers"));
    await live.order();
    await live.order();
    await live.pass(TICK);
    await live.app.stop();
    stopped(8);
    const cut = await deploy(stoppingOnceResealed(adapter), address("census"));
    await cut.pass(TICK).catch(() => {});
    await cut.app.stop();
    return { adapter, deploy };
  };

  it("is told in the transaction that ends each value", async () => {
    const { adapter, deploy } = await cutHalfway();
    const first = await fieldIn(adapter);
    expect(await ordersOf(adapter)).toEqual(["gone", "offers"]);
    expect(first).toMatchObject({ own: true, ended: expect.any(Number) });
    const again = await deploy(adapter, address("census"));
    await again.pass(TICK);
    expect(await ordersOf(adapter)).toEqual(["gone", "gone"]);
    expect((await fieldIn(adapter))?.ended).not.toBe(first?.ended);
  });

  it("names the instance in the transaction that moves the first value too", async () => {
    const { adapter, deploy } = setup(ledgerStore().store);
    const live = await deploy(adapter, address("offers"));
    await live.order();
    await live.order();
    await live.pass(TICK);
    await live.app.stop();
    const cut = await deploy(stoppingOnceResealed(adapter), address("census"));
    await cut.pass(TICK).catch(() => {});
    await cut.app.stop();
    expect(await ordersOf(adapter)).toEqual(["census", "offers"]);
    expect(await fieldIn(adapter)).toMatchObject({ begun: expect.any(String) });
    const again = await deploy(adapter, address("census"));
    await again.pass(TICK);
    // Another instance ended the walk, which then claims nothing of it.
    const field = await fieldIn(adapter);
    expect(field).not.toHaveProperty("begun");
    expect(field).not.toHaveProperty("whole");
  });

  // The first value ended by code that told nothing of it, as an upgrade stops it halfway.
  it("claims nothing of a move that code which counted none had accepted", async () => {
    const { adapter, copy, deploy, stopped } = setup(ledgerStore().store);
    let live = await deploy(adapter, address("offers"));
    await live.order();
    await live.order("c-2");
    await live.pass(TICK);
    const backup = copy();
    await live.pass(5);
    await live.order("c-2");
    await live.pass(TICK);
    await live.app.stop();
    stopped(3);
    const cut = await deploy(stoppingOnceResealed(adapter), address("census"));
    await cut.pass(TICK).catch(() => {});
    await cut.app.stop();
    const { transact, acceptedDeclaration } = await adapter.createStorage();
    const accepted = (await acceptedDeclaration.get()) as AcceptedDeclaration;
    const counted = acceptedFieldOf(accepted, FIELD) as AcceptedField;
    const { ended: _, own: __, begun: ___, ...field } = counted;
    await transact((transaction) =>
      transaction.acceptedDeclaration.put({ ...accepted, fields: { [FIELD]: field } }),
    );
    live = await deploy(adapter, address("census"));
    await live.pass(TICK);
    expect(await ordersOf(adapter)).toEqual(["gone"]);
    expect(await ordersOf(adapter, "c-2")).toEqual(["census", "census"]);
    expect(await fieldIn(adapter)).not.toHaveProperty("whole");
    await live.app.stop();
    const restored = await deploy(backup, address("census"));
    await restored.pass(TICK);
    expect(await ordersOf(backup)).toEqual(["gone"]);
  });

  it("says it went whole when one instance walked it from its first event to its last", async () => {
    const ledger = ledgerStore();
    const { adapter, deploy, stopped } = setup(ledger.store);
    let live = await deploy(adapter, address("offers"));
    await live.order();
    await live.pass(TICK);
    await live.app.stop();
    stopped(8);
    live = await deploy(adapter, address("census"));
    await live.pass(TICK);
    expect(await fieldIn(adapter)).toMatchObject({ whole: true, own: true });
    await live.app.stop();
    live = await deploy(adapter, address("archive"));
    await live.pass(TICK);
    const field = await fieldIn(adapter);
    expect(field).toMatchObject({ whole: true });
    expect(field).not.toHaveProperty("own");
    expect(field?.before?.at(-1)).toMatchObject({ whole: true, own: true });
  });
});

describe("a copy of a database whose walk was under way, on SQLite (node:sqlite)", () => {
  // A person's first order moves with them restricted, so their address stays; a copy is taken, and
  // the restriction is lifted before the database gets to the rest, which it then ends.
  const underWay = async (people: readonly string[]) => {
    const ledger = ledgerStore();
    const { adapter, copy, deploy, stopped } = setup(ledger.store);
    const live = await deploy(adapter, address("offers"));
    await live.order("c-0");
    for (const person of people) await live.order(person);
    await live.pass(TICK);
    const older = copy("older");
    await live.app.restrict("c-1", { ground: "accuracy-contested" });
    await live.pass(TICK);
    await live.app.stop();
    stopped(8);
    const dying = await deploy(stoppingPast(adapter, 1), address("census"));
    await dying.pass(TICK).catch(() => {});
    await dying.app.stop();
    const midWalk = copy("mid-walk");
    const beside = async () => {
      const app = await deploy(midWalk, address("census"));
      await app.pass(TICK);
      await app.pass(TICK);
      await app.app.stop();
    };
    const restored = async () => {
      const app = await deploy(older, address("census"));
      await app.pass(TICK);
      await app.pass(TICK);
      return ordersOf(older);
    };
    return { ledger, adapter, copy, deploy, beside, restored };
  };

  it.each([
    ["whose entry the ledger refused", true],
    ["whose entry it holds", false],
  ] as const)(
    "makes an older one take none of the values it names for one of its database, %s",
    async (_, refuses) => {
      const { ledger, adapter, deploy, beside, restored } = await underWay(["c-1", "c-2"]);
      const live = await deploy(adapter, address("census"));
      await live.order("c-2");
      await beside();
      await live.app.unrestrict("c-1", { notice: "given" });
      ledger.told.refuses = refuses;
      await live.pass(TICK).catch(() => {});
      ledger.told.refuses = false;
      expect(await ordersOf(adapter)).toEqual(["gone"]);
      await live.app.stop();
      expect(await restored()).toEqual(["gone"]);
    },
  );

  it("says nothing whole of a walk its database began and never ended", async () => {
    const { adapter, deploy, beside, restored } = await underWay(["c-1", "c-1"]);
    const live = await deploy(stoppingPast(adapter, 2), address("census"));
    await beside();
    await live.app.unrestrict("c-1", { notice: "given" });
    await live.pass(TICK).catch(() => {});
    await live.app.stop();
    expect((await ordersOf(adapter))[0]).toBe("gone");
    expect(await restored()).toEqual(["gone", "gone"]);
  });

  // The walk of an older backup ends none, as it lacks what its database ended.
  it("says nothing of one another backup learned of from the ledger", async () => {
    const { adapter, copy, deploy, stopped } = setup(ledgerStore().store);
    const live = await deploy(adapter, address("offers"));
    await live.order("c-2");
    await live.pass(TICK);
    const older = copy("older");
    await live.order();
    await live.order();
    await live.pass(TICK);
    const newer = copy("newer");
    await live.app.stop();
    stopped(8);
    const cut = await deploy(stoppingPast(adapter, 2), address("census"));
    await cut.pass(TICK).catch(() => {});
    await cut.app.stop();
    expect((await ordersOf(adapter))[0]).toBe("gone");
    const first = await deploy(older, address("census"));
    await first.pass(TICK);
    expect(await fieldIn(older)).not.toHaveProperty("whole");
    await first.app.stop();
    const restored = await deploy(newer, address("census"));
    await restored.pass(TICK);
    expect(await ordersOf(newer)).toEqual(["gone", "gone"]);
  });

  // A limit: nothing in the copy says its database had begun, for the walk had moved nothing.
  it("says it of one its database had accepted and not begun", async () => {
    const { adapter, copy, deploy, stopped } = setup(ledgerStore().store);
    let live = await deploy(adapter, address("offers"));
    await live.order();
    await live.order();
    await live.pass(TICK);
    const older = copy("older");
    await live.app.restrict("c-1", { ground: "accuracy-contested" });
    await live.pass(TICK);
    await live.app.stop();
    stopped(8);
    await (await deploy(adapter, address("census"))).app.stop();
    const between = copy("between");
    live = await deploy(stoppingPast(adapter, 1), address("census"));
    const beside = await deploy(between, address("census"));
    await beside.pass(TICK);
    await beside.app.stop();
    await live.app.unrestrict("c-1", { notice: "given" });
    await live.pass(TICK).catch(() => {});
    await live.app.stop();
    expect((await ordersOf(adapter))[0]).toBe("gone");
    const restored = await deploy(older, address("census"));
    await restored.pass(TICK);
    expect(await ordersOf(older)).toEqual(["census", "census"]);
  });

  it("is told by two instances that end one walk together", async () => {
    const { adapter, copy, deploy, stopped } = setup(ledgerStore().store);
    let live = await deploy(adapter, address("offers"));
    for (const person of ["c-2", "c-1", "c-2", "c-1"]) await live.order(person);
    await live.pass(TICK);
    const older = copy("older");
    await live.app.stop();
    stopped(8);
    live = await deploy(adapter, address("census"));
    const other = await deploy(adapter, address("census"));
    for (const _ of [1, 2]) await Promise.allSettled([live.pass(TICK), other.pass(TICK)]);
    expect(await ordersOf(adapter)).toEqual(["gone", "gone"]);
    expect(await ordersOf(adapter, "c-2")).toEqual(["gone", "gone"]);
    await Promise.all([live.app.stop(), other.app.stop()]);
    const restored = await deploy(older, address("census"));
    await restored.pass(TICK);
    expect(await ordersOf(older)).toEqual(["gone", "gone"]);
  });
});
