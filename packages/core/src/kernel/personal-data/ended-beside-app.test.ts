import { describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import type { AcceptedField } from "../../adapter/storage/accepted-declaration-store.ts";
import type { ForgetLedgerEntry } from "../../adapter/storage/forget-ledger.ts";
import { memory } from "../../memory/index.ts";
import {
  address,
  type Category,
  ordersOf,
  setup,
  stoppingPast,
  unread,
} from "./moves.test-support.ts";

// An entry that names what a move ended may come from another database on the same ledger, as an
// older backup started beside this one: what this one judged of its own, it goes on keeping.

const TICK = 0.01;
const FIELD = "event:customer.Ordered:address";

// A ledger whose entries are at hand, and which refuses them while `down`, and everything it is told
// while `shut`.
const listing = () => {
  const store = memory();
  const entries: ForgetLedgerEntry[] = [];
  const told = { down: false, shut: false };
  const over: Adapter = {
    ...store,
    createForgetLedger: async (args) => {
      const ledger = await store.createForgetLedger(args);
      return {
        ...ledger,
        append: async (appended, options) => {
          if (told.down || told.shut) throw new Error("the ledger is down");
          await ledger.append(appended, options);
          entries.push(...appended);
        },
        raiseMark: async (mark, raised) => {
          if (told.shut) throw new Error("the ledger is down");
          await ledger.raiseMark(mark, raised);
        },
      };
    },
  };
  return { store: over, entries, told };
};

const naming = (entries: readonly ForgetLedgerEntry[]) =>
  entries.filter(({ endedMoves }) => endedMoves !== undefined);

const fieldIn = async (adapter: Adapter): Promise<AcceptedField | undefined> =>
  (await (await adapter.createStorage()).acceptedDeclaration.get())?.fields?.[FIELD];

describe("a database that goes on beside an older backup of it, on SQLite (node:sqlite)", () => {
  // The backup is started and stopped, with the code the database runs.
  const rehearse = async (
    deploy: ReturnType<typeof setup>["deploy"],
    backup: Adapter,
    category: Category,
  ) => {
    const rehearsal = await deploy(backup, address(category));
    await rehearsal.pass(TICK);
    await rehearsal.pass(TICK);
    const held = await ordersOf(backup);
    await rehearsal.app.stop();
    return held;
  };

  // An order on day 0, then the backup, another `active` days later, and the move `moved` days
  // after the first.
  it.each<readonly [Category, number, number]>([
    ["offers", 6, 10],
    ["offers", 1.4, 7.35],
    ["offers", 3.5, 7.35],
    ["offers", 3.5, 9.1],
    ["offers", 6.3, 7.35],
    ["offers", 6.3, 9.1],
    ["offers", 6.3, 12.6],
    ["contact", 6, 31.5],
    ["contact", 15, 31.5],
    ["contact", 15, 39],
    ["contact", 27, 31.5],
    ["contact", 27, 39],
    ["contact", 27, 54],
  ])(
    "keeps what its walk took on from `%s`, active on day %d, moved on day %d",
    async (from, active, moved) => {
      const ledger = listing();
      const { adapter, copy, deploy, stopped } = setup(ledger.store);
      let live = await deploy(adapter, address(from));
      await live.order();
      await live.pass(TICK);
      const backup = copy();
      await live.pass(active);
      await live.order();
      await live.pass(TICK);
      await live.app.stop();
      stopped(moved - active);
      live = await deploy(adapter, address("census"));
      await live.pass(TICK);
      await live.pass(TICK);
      const kept = [["census"], ["census"]];
      expect(await ordersOf(adapter)).toEqual(kept);
      expect(await rehearse(deploy, backup, "census")).toEqual([["gone"]]);
      expect(naming(ledger.entries)).not.toEqual([]);
      // Past when the key it held them under before the move falls due, in the same process and
      // in the next.
      await live.pass(31);
      expect(await ordersOf(adapter)).toEqual(kept);
      await live.app.stop();
      live = await deploy(adapter, address("census"));
      await live.pass(31);
      expect(await ordersOf(adapter)).toEqual(kept);
    },
  );

  // The retention forgets nobody restricted, so the walk took it on, past its days as it was.
  it.each<Category>(["offers", "receipts", "census"])(
    "keeps what a restriction kept as it moved, lifted since, once the field goes on to `%s`",
    async (last) => {
      const lived = async (beside: boolean) => {
        const { adapter, copy, deploy, stopped } = setup(listing().store);
        let live = await deploy(adapter, address("contact"));
        await live.order();
        await live.pass(TICK);
        const backup = copy();
        await live.app.restrict("c-1", { ground: "accuracy-contested" });
        await live.app.stop();
        stopped(366);
        live = await deploy(adapter, address("invoices"));
        await live.pass(TICK);
        await live.app.unrestrict("c-1", { notice: "given" });
        await live.app.stop();
        expect(await ordersOf(adapter)).toEqual([["invoices"]]);
        if (beside) expect(await rehearse(deploy, backup, "invoices")).toEqual([["gone"]]);
        live = await deploy(adapter, address(last));
        await live.pass(TICK);
        return ordersOf(adapter);
      };
      expect(await lived(true)).toEqual(await lived(false));
      expect(await lived(true)).not.toEqual([["gone"]]);
    },
  );

  // Its own walk judges, by what the person did up to then.
  it("keeps what it had yet to walk of a move it accepted, the person back before", async () => {
    const { adapter, copy, deploy, stopped } = setup(listing().store);
    let live = await deploy(adapter, address("offers"));
    await live.order();
    await live.pass(TICK);
    const backup = copy();
    await live.app.stop();
    stopped(10);
    live = await deploy(stoppingPast(adapter, 0), address("census"));
    expect(await rehearse(deploy, backup, "census")).toEqual([["gone"]]);
    await live.order();
    await live.app.stop();
    expect((await ordersOf(adapter))[0]).toEqual(["offers"]);
    live = await deploy(adapter, address("census"));
    await live.pass(TICK);
    expect(await ordersOf(adapter)).toEqual([["census"], ["census"]]);
    expect(JSON.stringify(await fieldIn(adapter))).not.toContain("fromLedger");
  });

  // Both backups are of one database, whose ledger was down as it moved the field.
  it("keeps in a later backup what an earlier one ended", async () => {
    const ledger = listing();
    const { adapter, copy, deploy, stopped } = setup(ledger.store);
    let live = await deploy(adapter, address("offers"));
    await live.order();
    await live.pass(TICK);
    const earlier = copy("earlier");
    ledger.told.down = true;
    await live.app.stop();
    stopped(10);
    live = await deploy(adapter, address("invoices"));
    await live.order();
    await live.pass(TICK);
    const later = copy("later");
    await live.app.stop();
    ledger.told.down = false;
    stopped(5);
    expect(await rehearse(deploy, earlier, "invoices")).toEqual([["gone"]]);
    expect(naming(ledger.entries)).not.toEqual([]);
    const restored = await deploy(later, address("invoices"));
    await restored.pass(TICK);
    await restored.pass(8);
    expect(await ordersOf(later)).toEqual([["invoices"], ["invoices"]]);
  });

  // The backup then accepts the move at a later time, which is all the ledger ever holds of it.
  it("keeps what its walk took on while the ledger took no write", async () => {
    const ledger = listing();
    const { adapter, copy, deploy, stopped } = setup(ledger.store);
    let live = await deploy(adapter, address("offers"));
    await live.order();
    await live.pass(TICK);
    const backup = copy();
    await live.pass(6);
    await live.order();
    await live.pass(TICK);
    await live.app.stop();
    stopped(4);
    ledger.told.shut = true;
    live = await deploy(adapter, address("census"));
    await live.pass(TICK);
    await live.app.stop();
    stopped(5);
    ledger.told.shut = false;
    const own = (await fieldIn(adapter))?.acceptedAt;
    expect(await rehearse(deploy, backup, "census")).toEqual([["gone"]]);
    expect(naming(ledger.entries)).not.toEqual([]);
    live = await deploy(adapter, address("census"));
    await live.pass(1);
    expect((await fieldIn(adapter))?.acceptedAt).not.toBe(own);
    expect(await ordersOf(adapter)).toEqual([["census"], ["census"]]);
  });

  // A limit: the backup accepted a move the database never did, which then takes it from the
  // ledger, and had the value past its days by then too.
  it("ends what was past its days as a move only the backup accepted was, though the person comes back", async () => {
    const lived = async (beside: boolean) => {
      const { adapter, copy, deploy, stopped } = setup(listing().store);
      let live = await deploy(adapter, address("offers"));
      await live.order();
      await live.pass(TICK);
      const backup = copy();
      await live.app.stop();
      stopped(10);
      if (beside) expect(await rehearse(deploy, backup, "census")).toEqual([["gone"]]);
      live = await deploy(adapter, address("offers"));
      await live.order();
      await live.pass(TICK);
      return ordersOf(adapter);
    };
    expect(await lived(false)).toEqual([["offers"], ["offers"]]);
    expect((await lived(true))[0]).toEqual(["gone"]);
  });
});

describe("a copy told by the ledger of a move that ended a value, on SQLite (node:sqlite)", () => {
  // The database ends the address, past its days in `offers`, as the field goes to `invoices`, and
  // moves on to `archive`. The ledger hands the copy no entry until one is applied by hand.
  const told = async () => {
    const ledger = listing();
    const { adapter, copy, deploy, stopped } = setup(ledger.store);
    let live = await deploy(adapter, address("offers"));
    await live.order();
    await live.pass(TICK);
    const before = copy();
    await live.app.stop();
    stopped(10);
    live = await deploy(adapter, address("invoices"));
    await live.pass(TICK);
    expect(await ordersOf(adapter)).toEqual([["gone"]]);
    await live.app.stop();
    live = await deploy(adapter, address("archive"));
    await live.pass(TICK);
    await live.app.stop();
    return {
      before,
      deploy,
      ledger: ledger.store,
      entries: ledger.entries.filter(({ reason }) => reason === "retention"),
    };
  };

  // Restricted in the copy, whose own walks then take it on, until the restriction is lifted.
  const takenOn = async () => {
    const { before, deploy, ledger, entries } = await told();
    const old = await deploy(before, address("offers"), memory());
    await old.app.restrict("c-1", { ground: "accuracy-contested" });
    await old.app.stop();
    const copied = await deploy(before, address("archive"), unread(ledger));
    await copied.pass(TICK);
    await copied.pass(TICK);
    await copied.app.unrestrict("c-1", { notice: "given" });
    expect(await ordersOf(before)).toEqual([["archive"]]);
    await copied.app.stop();
    return { before, deploy, ledger, entries };
  };

  it("keeps what its own walk took on, once the field moves again too", async () => {
    const { before, deploy, ledger, entries } = await takenOn();
    expect(JSON.stringify(await fieldIn(before))).not.toContain("fromLedger");
    // A move that waits, which no walk follows yet.
    const copied = await deploy(before, address("receipts"), unread(ledger));
    await copied.app.applyAgain(entries);
    // Where its field was then, until the walk.
    expect(await ordersOf(before)).toEqual([["invoices"]]);
  });

  // Its walk stopped past the first of two orders, its restriction lifted since.
  it("keeps what its own walk took on before it stopped", async () => {
    const ledger = listing();
    const { adapter, copy, deploy, stopped } = setup(ledger.store);
    let live = await deploy(adapter, address("offers"));
    await live.order();
    await live.order();
    await live.app.restrict("c-1", { ground: "accuracy-contested" });
    await live.pass(TICK);
    const before = copy();
    await live.app.unrestrict("c-1", { notice: "given" });
    await live.app.stop();
    stopped(10);
    live = await deploy(adapter, address("invoices"));
    await live.pass(TICK);
    expect(await ordersOf(adapter)).toEqual([["gone"], ["gone"]]);
    await live.app.stop();
    const cut = await deploy(stoppingPast(before, 1), address("invoices"), unread(ledger.store));
    await cut.pass(TICK).catch(() => {});
    await cut.app.unrestrict("c-1", { notice: "given" });
    await cut.app.stop();
    expect(await ordersOf(before)).toEqual([["invoices"], ["offers"]]);
    expect((await fieldIn(before))?.fromLedger).toBe(true);
    const again = await deploy(before, address("invoices"), ledger.store);
    await again.pass(TICK);
    expect((await ordersOf(before))[0]).toEqual(["invoices"]);
  });

  // A limit: nothing says which database wrote the entry, nor what its person did after the backup.
  it("ends what a later backup ended beside the database, which moved it on alive", async () => {
    const lived = async (beside: boolean) => {
      const { adapter, copy, deploy, stopped } = setup(listing().store);
      let live = await deploy(adapter, address("receipts"));
      await live.order();
      await live.pass(TICK);
      const earlier = copy("earlier");
      await live.app.stop();
      live = await deploy(adapter, address("contact"));
      await live.app.acceptPersonalDataChanges();
      await live.pass(TICK);
      const later = copy("later");
      await live.pass(12);
      await live.order();
      await live.pass(TICK);
      await live.app.stop();
      stopped(20);
      live = await deploy(adapter, address("invoices"));
      await live.pass(TICK);
      if (beside) {
        const rehearsal = await deploy(later, address("invoices"));
        await rehearsal.pass(TICK);
        await rehearsal.pass(TICK);
        await rehearsal.app.stop();
      }
      expect(await ordersOf(adapter)).toEqual([["invoices"], ["invoices"]]);
      const restored = await deploy(earlier, address("invoices"));
      await restored.pass(TICK);
      return ordersOf(earlier);
    };
    expect(await lived(false)).toEqual([["invoices"]]);
    expect(await lived(true)).toEqual([["gone"]]);
  });

  it("goes by which moves it took from the ledger, none where nothing says so", async () => {
    const { before, deploy, ledger, entries } = await takenOn();
    const storage = await before.createStorage();
    const accepted = await storage.acceptedDeclaration.get();
    const field = accepted?.fields?.[FIELD] as AcceptedField;
    await storage.transact(({ acceptedDeclaration }) =>
      acceptedDeclaration.put({
        categories: accepted?.categories ?? {},
        fields: {
          ...accepted?.fields,
          [FIELD]: {
            ...field,
            before: field.before?.map((place) => ({ ...place, fromLedger: true as const })) ?? [],
          },
        },
      }),
    );
    const copied = await deploy(before, address("receipts"), unread(ledger));
    await copied.app.applyAgain(entries);
    expect(await ordersOf(before)).toEqual([["gone"]]);
  });
});
