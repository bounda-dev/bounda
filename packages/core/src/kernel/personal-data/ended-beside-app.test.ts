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

// Only the database that accepted a move tells what it ended: an older backup started beside it, on
// its ledger, knows nothing of what its people did since. Should an entry name a value it moved on
// all the same, it goes on keeping it.

const TICK = 0.01;
// The last mark the ledger is given of what the database accepted.
const CHANGES = "personal-data:declaration";
const FIELD = "event:customer.Ordered:address";

// A ledger whose entries are at hand, and which refuses them while `down`, and everything it is told
// while `shut`.
const listing = () => {
  const store = memory();
  const entries: ForgetLedgerEntry[] = [];
  const told = { down: false, shut: false, after: null as ((mark: string) => void) | null };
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
          told.after?.(mark);
        },
      };
    },
  };
  return { store: over, entries, told };
};

const naming = (entries: readonly ForgetLedgerEntry[]) =>
  entries.filter(({ endedMoves }) => endedMoves !== undefined);

// The entries of a backup beside the database, as they would read had it told what its walk ended of
// the first order.
const asToldBy = async (
  backup: Adapter,
  category: Category,
  entries: readonly ForgetLedgerEntry[],
): Promise<readonly ForgetLedgerEntry[]> => {
  const { acceptedAt = "" } = (await fieldIn(backup)) ?? {};
  const events = await (await backup.createStorage()).eventStore.readAll({
    afterPosition: 0,
    limit: 100,
  });
  const records = events.filter(({ type }) => type === "Ordered").map(({ id }) => id);
  return entries
    .filter(({ reason }) => reason === "retention")
    .map((entry) => ({ ...entry, endedMoves: [{ acceptedAt, category, records }] }));
};

const fieldIn = async (adapter: Adapter): Promise<AcceptedField | undefined> =>
  (await (await adapter.createStorage()).acceptedDeclaration.get())?.fields?.[FIELD];

// The ledger as one told of the database's walks by code that says nothing of what they ended, by
// which a backup judges for itself what they moved on.
const unclaimed = (store: Adapter): Adapter => ({
  ...store,
  createForgetLedger: async (args) => {
    const ledger = await store.createForgetLedger(args);
    return {
      ...ledger,
      readMark: async (name) =>
        (await ledger.readMark(name)).map(({ value, raisedAt }) => ({ value, raisedAt })),
    };
  },
});

// The backup is started and stopped, with the code the database runs.
const rehearse = async (
  deploy: ReturnType<typeof setup>["deploy"],
  backup: Adapter,
  category: Category,
  ledger: Adapter,
) => {
  const rehearsal = await deploy(backup, address(category), unclaimed(ledger));
  await rehearsal.pass(TICK);
  await rehearsal.pass(TICK);
  const held = await ordersOf(backup);
  await rehearsal.app.stop();
  return held;
};

describe("a database that goes on beside an older backup of it, on SQLite (node:sqlite)", () => {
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
      expect(await rehearse(deploy, backup, "census", ledger.store)).toEqual([["gone"]]);
      expect(naming(ledger.entries)).toEqual([]);
      const told = await asToldBy(backup, from, ledger.entries);
      expect(told).not.toEqual([]);
      await live.app.applyAgain(told);
      expect(await ordersOf(adapter)).toEqual(kept);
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
        const ledger = listing();
        const { adapter, copy, deploy, stopped } = setup(ledger.store);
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
        if (beside)
          expect(await rehearse(deploy, backup, "invoices", ledger.store)).toEqual([["gone"]]);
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
    const ledger = listing();
    const { adapter, copy, deploy, stopped } = setup(ledger.store);
    let live = await deploy(adapter, address("offers"));
    await live.order();
    await live.pass(TICK);
    const backup = copy();
    await live.app.stop();
    stopped(10);
    live = await deploy(stoppingPast(adapter, 0), address("census"));
    expect(await rehearse(deploy, backup, "census", ledger.store)).toEqual([["gone"]]);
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
    expect(await rehearse(deploy, earlier, "invoices", ledger.store)).toEqual([["gone"]]);
    expect(naming(ledger.entries)).toEqual([]);
    const told = await asToldBy(earlier, "offers", ledger.entries);
    expect(told).not.toEqual([]);
    const restored = await deploy(later, address("invoices"));
    await restored.app.applyAgain(told);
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
    expect(await rehearse(deploy, backup, "census", ledger.store)).toEqual([["gone"]]);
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
      const ledger = listing();
      const { adapter, copy, deploy, stopped } = setup(ledger.store);
      let live = await deploy(adapter, address("offers"));
      await live.order();
      await live.pass(TICK);
      const backup = copy();
      await live.app.stop();
      stopped(10);
      if (beside)
        expect(await rehearse(deploy, backup, "census", ledger.store)).toEqual([["gone"]]);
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

  // The operator accepts that the address, overdue in `receipts`, goes to `contact`, and the process
  // stops once the ledger has it: the next one takes the move in as if another database had made
  // it. Its walk ends the value all the same, telling nothing of it, and so does a copy.
  it.each([
    { first: "receipts", stops: false },
    { first: "receipts", stops: true },
    { first: "census", stops: false },
    { first: "census", stops: true },
  ] as const)(
    "ends what a move it accepted ended, and so does a copy that holds it in `$first`, the acceptance stopped half way: $stops",
    async ({ first, stops }) => {
      const ledger = listing();
      const { adapter, copy, deploy, stopped } = setup(ledger.store);
      let live = await deploy(adapter, address(first));
      await live.order();
      await live.pass(TICK);
      const before = copy();
      await live.app.stop();
      live = await deploy(adapter, address("receipts"));
      await live.app.acceptPersonalDataChanges();
      await live.pass(TICK);
      await live.app.stop();
      stopped(400);
      let told = false;
      const stopping: Adapter = {
        ...adapter,
        createStorage: async (...args) => {
          const opened = await adapter.createStorage(...args);
          return {
            ...opened,
            transact: (work) =>
              told ? Promise.reject(new Error("the process stopped")) : opened.transact(work),
          };
        },
      };
      live = await deploy(stops ? stopping : adapter, address("contact"));
      if (stops) {
        ledger.told.after = (mark) => {
          told ||= mark === CHANGES;
        };
        await expect(live.app.acceptPersonalDataChanges()).rejects.toThrow("the process stopped");
        ledger.told.after = null;
        expect((await fieldIn(adapter))?.categories).toEqual(["receipts", "contact"]);
        await live.app.stop();
        live = await deploy(adapter, address("contact"));
      } else {
        await live.app.acceptPersonalDataChanges();
      }
      const { categories, fromLedger } = (await fieldIn(adapter)) as AcceptedField;
      expect({ categories, fromLedger }).toEqual({
        categories: ["contact"],
        ...(stops ? { fromLedger: true } : {}),
      });
      await live.pass(TICK);
      await live.pass(TICK);
      expect(await ordersOf(adapter)).toEqual([["gone"]]);
      expect(naming(ledger.entries).length > 0).toBe(!stops);
      await live.app.stop();
      live = await deploy(adapter, address("archive"));
      await live.pass(TICK);
      await live.app.stop();
      const restored = await deploy(before, address("archive"));
      await restored.pass(TICK);
      expect(await ordersOf(before)).toEqual([["gone"]]);
    },
  );

  // The database moves the address of an active person from `contact` to `invoices`, and a later
  // backup beside it ends it there. The earlier one, from before `contact`, is then restored.
  const restoredAfter = async (beside: boolean, unwritten = false) => {
    const ledger = listing();
    const { adapter, copy, deploy, stopped } = setup(ledger.store);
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
    ledger.told.shut = unwritten;
    live = await deploy(adapter, address("invoices"));
    await live.pass(TICK);
    await live.app.stop();
    ledger.told.shut = false;
    if (beside) expect(await rehearse(deploy, later, "invoices", ledger.store)).toEqual([["gone"]]);
    expect(await ordersOf(adapter)).toEqual([["invoices"], ["invoices"]]);
    const restored = await deploy(earlier, address("invoices"));
    await restored.pass(TICK);
    return { held: await ordersOf(earlier), named: naming(ledger.entries).length > 0 };
  };

  it("keeps what a later backup ended beside the database, which moved it on alive", async () => {
    expect(await restoredAfter(false)).toEqual({ held: [["invoices"]], named: false });
    expect(await restoredAfter(true)).toEqual({ held: [["invoices"]], named: false });
  });

  // A limit: with the ledger down as the database moved the field, the backup accepts the move, and
  // tells what it ended as the database would. Nothing says which of the two wrote the entry.
  it("ends what a later backup ended by a move it accepted itself", async () => {
    expect(await restoredAfter(false, true)).toEqual({ held: [["invoices"]], named: false });
    expect(await restoredAfter(true, true)).toEqual({ held: [["gone"]], named: true });
  });

  // The backup is started beside the database once the field is in `archive`, and restored once it
  // is back in `invoices`.
  it.each<Category>(["invoices", "contact"])(
    "keeps in a backup taken in `%s` what the same one ended beside the database",
    async (taken) => {
      const ledger = listing();
      const { adapter, copy, deploy, stopped } = setup(ledger.store);
      let live = await deploy(adapter, address("invoices"));
      await live.order();
      await live.pass(TICK);
      const backups = () => [copy("beside"), copy("again")] as const;
      const before = taken === "invoices" ? backups() : null;
      await live.app.stop();
      live = await deploy(adapter, address("contact"));
      await live.app.acceptPersonalDataChanges();
      await live.pass(TICK);
      const [beside, again] = before ?? backups();
      // With the code of then, and stopped, as the database goes on.
      expect(await rehearse(deploy, beside, "contact", ledger.store)).toEqual([["contact"]]);
      await live.pass(12);
      await live.order();
      await live.pass(TICK);
      await live.app.stop();
      stopped(19);
      live = await deploy(adapter, address("archive"));
      await live.pass(TICK);
      expect(await rehearse(deploy, beside, "archive", ledger.store)).toEqual([["gone"]]);
      await live.app.stop();
      stopped(20);
      live = await deploy(adapter, address("invoices"));
      await live.app.acceptPersonalDataChanges();
      await live.pass(TICK);
      expect(await ordersOf(adapter)).toEqual([["invoices"], ["invoices"]]);
      await live.app.stop();
      const restored = await deploy(again, address("invoices"));
      await restored.pass(TICK);
      expect(await ordersOf(again)).toEqual([["invoices"]]);
      expect(naming(ledger.entries)).toEqual([]);
    },
  );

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
