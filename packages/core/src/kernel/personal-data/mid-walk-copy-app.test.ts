import { describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import type {
  AcceptedDeclaration,
  AcceptedField,
} from "../../adapter/storage/accepted-declaration-store.ts";
import type { ForgetLedger } from "../../adapter/storage/forget-ledger.ts";
import { memory } from "../../memory/index.ts";
import { readDeclarationLedger } from "./declaration-ledger.ts";
import {
  address,
  CATEGORIES,
  type Category,
  deployment,
  files,
  onceAllRead,
  type Shape,
  stoppingPast,
} from "./moves.test-support.ts";

// A backup taken while the walk of a move ran, restored once the database it was taken from had
// finished that walk: the forget ledger tells the walk went further than the copy holds.

const FIELD = "event:customer.Ordered:address";
const CUSTOMERS = ["c-1", "c-2", "c-3"] as const;
type Deployed = Awaited<ReturnType<ReturnType<typeof deployment>>>;

const shapeIn = (category: Category, email: Category = "contact"): Shape => ({
  fields: { email, address: category },
});
const shaped = (shape: Category | Shape): Shape =>
  typeof shape === "string" ? shapeIn(shape) : shape;

// Without the instance that walks, which every process names anew.
const declarationIn = async (adapter: Adapter): Promise<AcceptedDeclaration | null> =>
  JSON.parse(
    JSON.stringify(await (await adapter.createStorage()).acceptedDeclaration.get()),
    (name, value) => (name === "begun" ? undefined : value),
  );

const fieldIn = async (adapter: Adapter): Promise<AcceptedField | undefined> =>
  (await declarationIn(adapter))?.fields?.[FIELD];

const seen = async ({ held, exports, asked }: Deployed) => ({
  orders: await Promise.all(
    CUSTOMERS.map(async (person) => ({
      ...(await held(person)),
      read: await exports("the address", person),
    })),
  ),
  asks: await asked(),
});

const followed = async (deployed: Deployed) => {
  const steps = [await seen(deployed)];
  await deployed.pass(31);
  steps.push(await seen(deployed));
  await deployed.pass(400);
  steps.push(await seen(deployed));
  await deployed.app.acceptPersonalDataChanges();
  await deployed.pass(0.01);
  steps.push(await seen(deployed));
  return steps;
};

// Under the code that marks the address in `contact`, once its first pass ran.
const passed = async (deploy: ReturnType<typeof deployment>, database: Adapter) => {
  const deployed = await deploy(database, shapeIn("contact"));
  await deployed.pass(0.01);
  return deployed;
};

// The ledger's store, with what it tells of the field, the marks of the fields read of it, and
// no mark of how far a walk went while `dropping`, as code from before those marks.
const ledgerStore = (dropping = false) => {
  const store = memory();
  let opened: ForgetLedger | undefined;
  let reads: string[] = [];
  const over: Adapter = {
    ...store,
    createForgetLedger: async (args) => {
      const ledger = await store.createForgetLedger(args);
      opened = ledger;
      return {
        ...ledger,
        readMark: (name) => {
          const [, mark] = /^personal-data:declaration:\d+:(.+:event:.+)$/.exec(name) ?? [];
          if (mark !== undefined) reads.push(mark);
          return ledger.readMark(name);
        },
        raiseMark: async (name, mark) => {
          if (!(dropping && name.includes(":walked:"))) await ledger.raiseMark(name, mark);
        },
      };
    },
  };
  return {
    store: over,
    told: async (): Promise<AcceptedField | undefined> =>
      (
        await (
          await readDeclarationLedger({ ledger: opened as ForgetLedger })
        ).fields([FIELD], Object.keys(CATEGORIES))
      ).get(FIELD),
    readSince: (): readonly string[] => {
      const since = reads;
      reads = [];
      return since;
    },
  };
};

// Three orders with the address in `from`, the field moved `to`, and a copy taken once the walk
// of that move took the first order's, before the database finished it.
const halfWay = async (from: Category | Shape, to: Category | Shape, ledger = ledgerStore()) => {
  const { adapter, copy } = files();
  const deploy = deployment(ledger.store);
  const first = await deploy(adapter, shaped(from));
  for (const customer of CUSTOMERS) await first.order(customer);
  await first.pass(0.01);
  const positions = await Promise.all(
    CUSTOMERS.map(async (customer) => (await first.ordered(customer)).position),
  );
  await first.app.stop();
  const cut = await deploy(stoppingPast(adapter, positions[0] as number), shaped(to));
  await cut.pass(0.01).catch(() => {});
  const before = copy("half-way");
  await cut.app.stop();
  const live = await deploy(adapter, shaped(to));
  await live.pass(0.01);
  await live.app.stop();
  return { adapter, before, deploy, positions, ledger };
};

describe("a copy taken while the last walk ran, which the database then finished, on SQLite (node:sqlite)", () => {
  it.each([
    ["offers", "census", "contact", "census->contact"],
    ["census", "archive", "offers", "archive->offers"],
  ] as const)(
    "holds and asks what the database does, %s to %s then %s",
    async (from, to, next, asks) => {
      const on = async (database: "adapter" | "before") => {
        const { deploy, ...databases } = await halfWay(from, to);
        const deployed = await deploy(databases[database], shapeIn(next));
        await deployed.pass(0.01);
        return followed(deployed);
      };
      const live = await on("adapter");
      const held = { address: to, read: true };
      expect(live[0]).toMatchObject({ orders: [held, held, held], asks: [asks] });
      expect(await on("before")).toEqual(live);
    },
  );

  // What the database that finished the walk from `offers` to `census` holds and asks under the
  // next code, in a world of its own: a copy started beside it would write to its ledger.
  const database = async (next: Category) => {
    const { adapter, deploy } = await halfWay("offers", "census");
    const live = await deploy(adapter, shapeIn(next));
    await live.pass(0.01);
    return followed(live);
  };

  it("brings what that walk took on once, however many starts come before its own ends", async () => {
    const { before, deploy, positions } = await halfWay("offers", "census");
    const starts: (AcceptedField | undefined)[] = [];
    for (const _ of [1, 2, 3]) {
      const cut = await deploy(stoppingPast(before, positions[1] as number), shapeIn("contact"));
      await cut.pass(0.01).catch(() => {});
      starts.push(await fieldIn(before));
      await cut.app.stop();
    }
    const [settled] = starts;
    expect(settled).toMatchObject({ categories: ["census", "contact"], walked: positions[1] });
    expect(starts).toEqual([settled, settled, settled]);
    const restored = await deploy(before, shapeIn("contact"));
    await restored.pass(0.01);
    expect(await followed(restored)).toEqual(await database("contact"));
  });

  it("goes on with its own walk at every start under the code it was taken with", async () => {
    const { before, deploy, positions } = await halfWay("offers", "census");
    const starts: (AcceptedField | undefined)[] = [];
    for (const _ of [1, 2, 3]) {
      const cut = await deploy(stoppingPast(before, positions[1] as number), shapeIn("census"));
      await cut.pass(0.01).catch(() => {});
      starts.push(await fieldIn(before));
      await cut.app.stop();
    }
    const [walking] = starts;
    expect(walking).toMatchObject({
      categories: ["census"],
      walked: positions[1],
      behind: { offers: "census" },
    });
    expect(starts).toEqual([walking, walking, walking]);
    const restored = await deploy(before, shapeIn("census"));
    await restored.pass(0.01);
    expect(await followed(restored)).toEqual(await database("census"));
  });

  it("holds and asks what the database does when the ledger holds a later change of another field too", async () => {
    const later = (address: Category): Shape => ({ fields: { email: "census", address } });
    const on = async (database: "adapter" | "before") => {
      const { deploy, ...databases } = await halfWay("offers", "census");
      const moving = await deploy(databases.adapter, later("census"));
      await moving.pass(0.01);
      await moving.app.stop();
      const deployed = await deploy(databases[database], later("contact"));
      await deployed.pass(0.01);
      return followed(deployed);
    };
    const live = await on("adapter");
    const held = { address: "census", email: "census", read: true };
    expect(live[0]).toMatchObject({ orders: [held, held, held], asks: ["census->contact"] });
    expect(await on("before")).toEqual(live);
  });

  it("holds and asks what the database does, taken once the walk had left events in an older shape it went through since", async () => {
    const noted: Shape["upcast"] = (payload) => ({ ...payload, note: "n" });
    // The address moves and its events take a new shape, while the email's move waits.
    const next: Shape = {
      fields: { email: "contact", address: "census", note: null },
      upcast: noted,
    };
    const on = async (database: "adapter" | "before") => {
      const { adapter, copy } = files();
      const deploy = deployment();
      const first = await deploy(adapter, { fields: { email: "census", address: "offers" } });
      await first.order();
      await first.pass(0.01);
      await first.app.stop();
      const live = await deploy(adapter, next);
      await live.pass(0.01);
      // Recorded whole while the walk has yet to rewrite those events.
      await live.app.acceptPersonalDataChanges();
      expect(await fieldIn(adapter)).toHaveProperty("skipped");
      const databases = { adapter, before: copy("left") };
      await live.pass(0.01);
      await live.pass(1);
      expect(await fieldIn(adapter)).not.toHaveProperty("skipped");
      await live.app.stop();
      const deployed = await deploy(databases[database], {
        ...next,
        fields: { ...next.fields, address: "contact" },
      });
      await deployed.pass(0.01);
      await deployed.pass(31);
      return { read: await deployed.exports("the address"), asks: await deployed.asked() };
    };
    const live = await on("adapter");
    expect(live).toEqual({ read: true, asks: ["census->contact"] });
    expect(await on("before")).toEqual(live);
  });

  const asking: Pick<Shape, "as"> = { as: { invoices: "receipts" } };
  it.each([
    [
      "another field's move was deployed",
      shapeIn("census", "invoices"),
      shapeIn("census", "books"),
      shapeIn("contact", "books"),
      async () => {},
    ],
    [
      "another category's change was accepted",
      { ...shapeIn("census", "invoices"), ...asking },
      { ...shapeIn("census", "invoices"), ...asking },
      { ...shapeIn("contact", "invoices"), ...asking },
      async ({ app }: Deployed) => app.acceptPersonalDataChanges(),
    ],
  ] as const)(
    "holds and asks what the database does once %s before its field moves on",
    async (_, to, other, next, happens) => {
      const on = async (database: "adapter" | "before") => {
        const { deploy, positions, ...databases } = await halfWay(
          shapeIn("offers", "invoices"),
          to,
        );
        // With its own walk cut again, as the ledger takes the change.
        const changed = await deploy(
          stoppingPast(databases[database], positions[0] as number),
          other,
        );
        await changed.pass(0.01).catch(() => {});
        await happens(changed);
        await changed.app.stop();
        const deployed = await deploy(databases[database], next);
        await deployed.pass(0.01);
        return followed(deployed);
      };
      const live = await on("adapter");
      const held = { address: "census", read: true };
      expect(live[1]).toMatchObject({ orders: [held, held, held], asks: ["census->contact"] });
      expect(await on("before")).toEqual(live);
    },
  );

  it("takes its values from where it holds them, as before, under a ledger never told how far a walk went", async () => {
    const { before, deploy } = await halfWay("offers", "census", ledgerStore(true));
    const restored = await deploy(before, shapeIn("contact"));
    await restored.pass(0.01);
    expect(await seen(restored)).toMatchObject({
      orders: [{ address: "census" }, { address: "contact" }, { address: "contact" }],
    });
  });

  it("reads of the ledger at a start how far the walk of the field went, and the field once that says it is a copy", async () => {
    const { adapter, before, deploy, positions, ledger } = await halfWay("offers", "census");
    ledger.readSince();
    // The database, whose walk ended.
    await (await deploy(adapter, shapeIn("census"))).app.stop();
    expect(ledger.readSince()).toEqual([]);
    const cut = await deploy(stoppingPast(before, positions[1] as number), shapeIn("census"));
    // Settled twice, as the start of a copy restored is.
    const read = ledger.readSince();
    const once = read.slice(0, read.length / 2);
    expect(read.slice(read.length / 2)).toEqual(once);
    expect(once.slice(0, 4)).toEqual([
      `walked:${FIELD}:1`,
      ...["first", "last", "version"].map((each) => `skipped:${FIELD}:1:${each}`),
    ]);
    expect(once.filter((mark) => !mark.includes(FIELD))).toEqual([]);
    expect(once).toHaveLength(20);
    // As long as its own walk is cut short of the database's.
    await cut.pass(0.01).catch(() => {});
    await cut.app.stop();
    ledger.readSince();
    await (
      await deploy(stoppingPast(before, positions[1] as number), shapeIn("census"))
    ).app.stop();
    expect(ledger.readSince()).toEqual(once);
    const restored = await deploy(before, shapeIn("census"));
    ledger.readSince();
    await restored.pass(0.01);
    await restored.app.stop();
    ledger.readSince();
    await (await deploy(before, shapeIn("census"))).app.stop();
    expect(ledger.readSince()).toEqual([]);
  });

  it("reads no mark of a name the code dropped while its walk was cut", async () => {
    const ledger = ledgerStore();
    const { adapter } = files();
    const deploy = deployment(ledger.store);
    const first = await deploy(adapter, shapeIn("offers"));
    for (const customer of CUSTOMERS) await first.order(customer);
    await first.pass(0.01);
    const { position } = await first.ordered("c-1");
    await first.app.stop();
    const cut = await deploy(stoppingPast(adapter, position), shapeIn("census"));
    await cut.pass(0.01).catch(() => {});
    await cut.app.stop();
    expect(await fieldIn(adapter)).toHaveProperty("behind");
    const renamed: Shape = {
      fields: { email: "contact", street: "census" },
      upcast: ({ address, ...rest }) => ({ ...rest, street: address }),
    };
    const walking = await deploy(adapter, renamed);
    await walking.pass(0.01);
    await walking.app.stop();
    ledger.readSince();
    await (await deploy(adapter, renamed)).app.stop();
    expect(await fieldIn(adapter)).toHaveProperty("behind");
    expect(ledger.readSince()).toEqual([]);
  });
});

// A start with the code its database ran settles such a copy where the ledger has the field, its
// values yet to be brought: stopped there, it is as one taken while that walk ran.
describe("a copy from before the last move, first started with the code its database ran, on SQLite (node:sqlite)", () => {
  it.each([
    ["before its own walk began", false, false],
    ["with its own walk half way", true, false],
    ["before its own walk began, and restored a second time", false, true],
    ["with its own walk half way, and restored a second time", true, true],
  ] as const)(
    "holds and asks what the database does under the next code, stopped %s",
    async (_, walks, twice) => {
      const on = async (database: "the database" | "the copy") => {
        const { adapter, copy } = files();
        const deploy = deployment();
        const first = await deploy(adapter, shapeIn("offers"));
        for (const customer of CUSTOMERS) await first.order(customer);
        await first.pass(0.01);
        const { position } = await first.ordered("c-1");
        const copies = [copy("first"), copy("second")].slice(0, twice ? 2 : 1);
        await first.app.stop();
        const live = await deploy(adapter, shapeIn("census"));
        await live.pass(0.01);
        await live.app.stop();
        if (database === "the database") return followed(await passed(deploy, adapter));
        for (const restored of copies) {
          const started = await deploy(stoppingPast(restored, position), shapeIn("census"));
          if (walks) await started.pass(0.01).catch(() => {});
          await started.app.stop();
        }
        return followed(await passed(deploy, copies.at(-1) as Adapter));
      };
      const live = await on("the database");
      const held = { address: "census", read: true };
      expect(live[0]).toMatchObject({ orders: [held, held, held], asks: ["census->contact"] });
      expect(await on("the copy")).toEqual(live);
    },
  );
});

// A copy that brings what the database's walks took on ends a walk of its own, which the ledger
// is told of: a backup of it holds where its values go already, whatever that walk went through.
describe("a backup of a restored copy, taken while it brought what the database's walk took on, on SQLite (node:sqlite)", () => {
  it("holds and asks what that copy does once it ended its walk, under the next code", async () => {
    const on = async (database: "the copy" | "its backup") => {
      const { adapter, copy } = files();
      const deploy = deployment();
      const first = await deploy(adapter, address("offers"));
      for (const customer of CUSTOMERS) await first.order(customer);
      await first.pass(0.01);
      const { position } = await first.ordered("c-1");
      await first.app.stop();
      // The database goes on in a file of its own: `adapter` is the copy from before its move.
      const live = await deploy(copy("database"), address("census"));
      await live.pass(0.01);
      await live.app.stop();
      const bringing = await deploy(stoppingPast(adapter, position), address("contact"));
      await bringing.pass(0.01).catch(() => {});
      const backup = copy("bringing");
      await bringing.app.stop();
      const ended = await deploy(adapter, address("contact"));
      await ended.pass(0.01);
      await ended.app.stop();
      const deployed = await deploy(database === "the copy" ? adapter : backup, address("offers"));
      await deployed.pass(0.01);
      return followed(deployed);
    };
    const restored = await on("the copy");
    expect(restored[0]).toMatchObject({ asks: ["census->offers"] });
    expect(await on("its backup")).toEqual(restored);
  });
});

// A field that began twice, in a database whose ledger refused its first place and in a backup
// from before the field, restored: the two hold the place its last move took it to with another
// number of places before.
describe("a copy whose ledger numbers the places of its field otherwise, on SQLite (node:sqlite)", () => {
  const OTHERS = ["o-1", "o-2", "o-3", "o-4", "o-5"] as const;
  const without: Shape = { fields: { email: "census" } };
  const marked = (category: Category, email: Category = "census"): Shape =>
    shapeIn(category, email);
  // The ledger's store, which takes no declaration while refusing.
  const refusing = () => {
    const store = memory();
    let refuses = false;
    const over: Adapter = {
      ...store,
      createForgetLedger: async (args) => {
        const ledger = await store.createForgetLedger(args);
        return {
          ...ledger,
          raiseMark: async (name, mark) => {
            if (refuses && name.startsWith("personal-data:declaration")) throw new Error("refused");
            await ledger.raiseMark(name, mark);
          },
        };
      },
    };
    return {
      store: over,
      refuse: (now: boolean) => {
        refuses = now;
      },
    };
  };
  // Two databases from before the field: `first`, which marks it while the ledger refuses, and
  // `second`, where it begins again, each with the orders of its own customers.
  const begunTwice = async (people: {
    readonly first: readonly string[];
    readonly second: readonly string[];
  }) => {
    const { adapter: second, copy } = files();
    const ledger = refusing();
    const deploy = deployment(ledger.store);
    const zero = await deploy(second, without);
    await zero.pass(0.01);
    const first = copy("first");
    await zero.app.stop();
    // Where the first order of each is.
    const positions: number[] = [];
    for (const [database, customers] of [
      [first, people.first],
      [second, people.second],
    ] as const) {
      ledger.refuse(database === first);
      const begun = await deploy(database, marked("offers"));
      for (const customer of customers) await begun.order(customer);
      await begun.pass(0.01);
      positions.push((await begun.ordered(customers[0])).position);
      await begun.app.stop();
    }
    const walk = async (database: Adapter, shape: Shape, past?: number) => {
      const walking = await deploy(
        past === undefined ? database : stoppingPast(database, past),
        shape,
      );
      await walking.pass(0.01).catch(() => {});
      await walking.app.stop();
    };
    return { first, second, positions, copy, deploy, walk };
  };
  const kept = { address: "census", read: true };
  const asked = { orders: [kept, kept, kept], asks: ["census->contact"] };

  it("holds and asks what the database does, where it holds a place the ledger never took", async () => {
    const { first, second, positions, deploy, walk } = await begunTwice({
      first: CUSTOMERS,
      second: OTHERS,
    });
    const [position] = positions;
    // The other's walk ends past every event of this one, which then takes that move, cut.
    await walk(second, marked("census"));
    await walk(first, marked("census"), position);
    expect(await fieldIn(first)).toMatchObject({ walked: position, before: [{}, {}] });
    const deployed = await deploy(first, marked("contact"));
    await deployed.pass(0.01);
    expect((await followed(deployed)).slice(0, 3)).toMatchObject([asked, asked, asked]);
  });

  it("holds and asks what the database does, where the ledger took a place it never held", async () => {
    const { first, second, positions, copy, deploy, walk } = await begunTwice({
      first: OTHERS,
      second: CUSTOMERS,
    });
    const [, position] = positions;
    await walk(second, marked("census"), position);
    const half = copy("half");
    await walk(second, marked("census"));
    // The first takes that move after its own place, and records another field's with both.
    await walk(first, marked("census"));
    await walk(first, marked("census", "archive"));
    await walk(half, marked("census", "archive"), position);
    expect(await fieldIn(half)).toMatchObject({ walked: position, before: [{}] });
    const deployed = await deploy(half, marked("contact", "archive"));
    await deployed.pass(0.01);
    expect((await followed(deployed)).slice(0, 3)).toMatchObject([asked, asked, asked]);
  });
});

// The database tells the ledger how far a walk went only once it noted as much itself, and nothing
// takes that back: what the ledger tells of a place is never past what its database holds.
describe("a database that went on, stopped with a walk cut half way, on SQLite (node:sqlite)", () => {
  const CHANGES = "personal-data:declaration";
  const asking: Pick<Shape, "as"> = { as: { invoices: "receipts" } };
  const billed = (address: Category, as: Pick<Shape, "as"> = {}): Shape => ({
    fields: { email: "invoices", address },
    ...as,
  });
  // The address in a category under a new shape of its event, while the email's move waits.
  const older = (address: Category): Shape => ({
    fields: { email: "contact", address, note: null },
    upcast: (payload) => ({ ...payload, note: "n" }),
  });
  // The database with two orders under `from`, and what stops its walk past the first.
  const ordered = async (from: Shape, ledger = ledgerStore()) => {
    const { adapter } = files();
    const deploy = deployment(ledger.store);
    const first = await deploy(adapter, from);
    await first.order("c-1");
    await first.order("c-2");
    await first.pass(0.01);
    const { position } = await first.ordered("c-1");
    const { timestamp } = await first.ordered("c-2");
    await first.app.stop();
    return { adapter, cutting: stoppingPast(adapter, position), deploy, ledger, timestamp };
  };
  type World = Awaited<ReturnType<typeof ordered>>;

  it.each<readonly [string, Shape, Shape, Shape, (world: World) => Promise<Deployed>]>([
    [
      "by a process that stopped",
      shapeIn("offers"),
      shapeIn("census"),
      shapeIn("contact"),
      async ({ cutting, deploy }) => {
        const cut = await deploy(cutting, shapeIn("census"));
        await cut.pass(0.01).catch(() => {});
        return cut;
      },
    ],
    [
      "once another category's change was accepted",
      billed("offers"),
      billed("census", asking),
      billed("contact", asking),
      async ({ cutting, deploy }) => {
        const cut = await deploy(cutting, billed("census", asking));
        await cut.pass(0.01).catch(() => {});
        await cut.app.acceptPersonalDataChanges();
        return cut;
      },
    ],
    [
      "once an acceptance failed that the ledger had taken",
      billed("offers"),
      billed("census", asking),
      billed("contact", asking),
      async ({ cutting, deploy, ledger }) => {
        const cut = await deploy(cutting, billed("census", asking));
        await cut.pass(0.01).catch(() => {});
        const failing: Adapter = {
          ...ledger.store,
          createForgetLedger: async (args) => {
            const opened = await ledger.store.createForgetLedger(args);
            return {
              ...opened,
              raiseMark: async (name, mark) => {
                await opened.raiseMark(name, mark);
                if (name === CHANGES) throw new Error("the answer was lost");
              },
            };
          },
        };
        const operator = await deploy(cutting, billed("census", asking), failing);
        await expect(operator.app.acceptPersonalDataChanges()).rejects.toThrow();
        await operator.app.stop();
        return cut;
      },
    ],
    [
      "with events left in an older shape, as an acceptance told the ledger",
      { fields: { email: "census", address: "offers" } },
      older("census"),
      older("contact"),
      async ({ adapter, deploy }) => {
        const left = await deploy(adapter, older("census"));
        await left.pass(0.01);
        await left.app.acceptPersonalDataChanges();
        return left;
      },
    ],
    [
      "as it came back to the first event for a move accepted since",
      shapeIn("census"),
      shapeIn("contact"),
      shapeIn("offers"),
      async ({ cutting, deploy }) => {
        const cut = await deploy(cutting, shapeIn("contact"));
        await cut.pass(0.01);
        await cut.app.acceptPersonalDataChanges();
        await cut.pass(0.01).catch(() => {});
        return cut;
      },
    ],
    [
      "with values a forgetting applied again put back as it ended",
      shapeIn("invoices"),
      shapeIn("books"),
      shapeIn("contact"),
      async ({ adapter, deploy, timestamp }) => {
        const operator = await deploy(adapter, shapeIn("books"));
        const entry = {
          personId: "c-2",
          eventId: "forgotten-1",
          forgottenAt: timestamp,
          reason: "requested",
        } as const;
        const walking = await deploy(
          onceAllRead(adapter, () => operator.app.forgetAgain([entry])),
          shapeIn("books"),
        );
        await walking.pass();
        await operator.app.stop();
        return walking;
      },
    ],
  ])("is not taken for a copy when it starts again, %s", async (_, from, next, onward, stopped) => {
    // What it stores as it stops, once started again, and once started with the field moved on.
    const lived = async (ledger = ledgerStore()) => {
      const world = await ordered(from, ledger);
      const { adapter, deploy } = world;
      await (await stopped(world)).app.stop();
      const stored = [await declarationIn(adapter)];
      const told = await ledger.told();
      for (const shape of [next, onward]) {
        await (await deploy(adapter, shape)).app.stop();
        stored.push(await declarationIn(adapter));
      }
      return { stored, told };
    };
    const { stored, told } = await lived();
    const [held, again, moved] = stored.map((declaration) => declaration?.fields?.[FIELD]);
    expect(held?.behind ?? held?.skipped).toBeDefined();
    if (told?.acceptedAt === held?.acceptedAt) {
      expect(told?.walked ?? 0).toBeLessThanOrEqual(held?.walked ?? 0);
    }
    expect(again).toEqual(held);
    // Nor under code that moves the field on, where a copy would bring what the ledger tells.
    expect(moved?.acceptedAt).not.toBe(held?.acceptedAt);
    expect(moved?.brought).toBeUndefined();
    // All as under a ledger never told how far a walk went, which no database is a copy by.
    expect(stored).toEqual((await lived(ledgerStore(true))).stored);
    // Every place is one it accepted itself.
    expect(JSON.stringify(stored)).not.toContain("fromLedger");
  });

  it("reads no mark of the ledger for the place a deploy moves a field to", async () => {
    const { adapter, cutting, deploy, ledger } = await ordered(billed("offers"));
    ledger.readSince();
    // The ledger holds no declaration with a place accepted since its latest.
    const cut = await deploy(cutting, billed("census"));
    expect(ledger.readSince()).toEqual([]);
    await cut.pass(0.01).catch(() => {});
    await cut.app.stop();
    ledger.readSince();
    // The place its walk is cut in, as at any start, and none for the one it moves on to.
    await (await deploy(adapter, billed("archive"))).app.stop();
    expect(ledger.readSince()).toEqual([
      `walked:${FIELD}:1`,
      `before:${FIELD}:1:0`,
      `before:${FIELD}:0:0`,
    ]);
  });

  it("reads of the ledger one to three marks of a field whose walk is cut, at a start and at an acceptance", async () => {
    const { cutting, deploy, ledger } = await ordered(billed("offers"));
    const cut = await deploy(cutting, billed("census", asking));
    await cut.pass(0.01).catch(() => {});
    await cut.app.stop();
    ledger.readSince();
    // How far its walk went, which the ledger was not told, and that it has one place before.
    const untold = [`walked:${FIELD}:1`, `before:${FIELD}:1:0`, `before:${FIELD}:0:0`];
    const again = await deploy(cutting, billed("census", asking));
    expect(ledger.readSince()).toEqual(untold);
    await again.app.acceptPersonalDataChanges();
    expect(ledger.readSince()).toEqual(untold);
    await again.app.stop();
    // Told as far as the database holds by that acceptance.
    await (await deploy(cutting, billed("census", asking))).app.stop();
    expect(ledger.readSince()).toEqual([`walked:${FIELD}:1`]);
  });

  // The field of a command that waits tells how far its walk went only at the end, and may hold
  // events left in an older shape before.
  it("is not taken for a copy when it starts again, with events left in an older shape before the walk of a waiting command's field told how far it went", async () => {
    const REMINDED = "command:customer.Remind:address";
    const noted = (reminding: Category): Shape => ({
      fields: { address: "census", note: null },
      upcast: (payload) => ({ ...payload, note: "n" }),
      reminding,
    });
    const lived = async (ledger = ledgerStore()) => {
      const { adapter } = files();
      const deploy = deployment(ledger.store);
      const first = await deploy(adapter, { fields: { address: "census" }, reminding: "offers" });
      await first.order("c-1");
      await first.order("c-2");
      await (
        first.app.commands as unknown as Record<string, (...args: object[]) => Promise<unknown>>
      ).remind?.({ customerId: "c-1", address: "the address" }, { delay: "9000d" });
      await first.pass(0.01);
      await first.app.stop();
      const walking = await deploy(adapter, noted("census"));
      await walking.pass(0.0001);
      await walking.app.stop();
      const stored = [await declarationIn(adapter)];
      for (const reminding of ["census", "contact"] as const) {
        await (await deploy(adapter, noted(reminding))).app.stop();
        stored.push(await declarationIn(adapter));
      }
      return stored;
    };
    const stored = await lived();
    const [held, again, moved] = stored.map((declaration) => declaration?.fields?.[REMINDED]);
    expect(held).toMatchObject({ behind: { offers: "census" } });
    expect(held).toHaveProperty("skipped");
    expect(held).not.toHaveProperty("walked");
    expect(again).toEqual(held);
    expect(moved?.before?.at(-1)).toHaveProperty("skipped", held?.skipped);
    expect(moved?.brought).toBeUndefined();
    expect(stored).toEqual(await lived(ledgerStore(true)));
  });
});
