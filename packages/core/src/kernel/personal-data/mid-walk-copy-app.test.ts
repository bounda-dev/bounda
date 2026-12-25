import { describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import type { AcceptedField } from "../../adapter/storage/accepted-declaration-store.ts";
import type { ForgetLedger } from "../../adapter/storage/forget-ledger.ts";
import { memory } from "../../memory/index.ts";
import { readDeclarationLedger } from "./declaration-ledger.ts";
import {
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

const fieldIn = async (adapter: Adapter): Promise<AcceptedField | undefined> =>
  (await (await adapter.createStorage()).acceptedDeclaration.get())?.fields?.[FIELD];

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

// The ledger's store, with what it tells of the field, how often its marks of the field were read,
// and no mark of how far a walk went while `dropping`, as code from before those marks.
const ledgerStore = (dropping = false) => {
  const store = memory();
  let opened: ForgetLedger | undefined;
  let reads = 0;
  const over: Adapter = {
    ...store,
    createForgetLedger: async (args) => {
      const ledger = await store.createForgetLedger(args);
      opened = ledger;
      return {
        ...ledger,
        readMark: (name) => {
          if (name.includes(FIELD)) reads += 1;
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
    readSince: (): number => {
      const since = reads;
      reads = 0;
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

  it("reads the ledger's marks of a field at a start only while its walk is cut half way", async () => {
    const { adapter, before, deploy, positions, ledger } = await halfWay("offers", "census");
    ledger.readSince();
    // The database, whose walk ended.
    await (await deploy(adapter, shapeIn("census"))).app.stop();
    expect(ledger.readSince()).toBe(0);
    const cut = await deploy(stoppingPast(before, positions[1] as number), shapeIn("census"));
    expect(ledger.readSince()).toBeGreaterThan(0);
    await cut.app.stop();
    const restored = await deploy(before, shapeIn("census"));
    ledger.readSince();
    await restored.pass(0.01);
    await restored.app.stop();
    ledger.readSince();
    await (await deploy(before, shapeIn("census"))).app.stop();
    expect(ledger.readSince()).toBe(0);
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
    expect(ledger.readSince()).toBe(0);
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
    const world = await ordered(from);
    const { adapter, deploy, ledger } = world;
    await (await stopped(world)).app.stop();
    const held = await fieldIn(adapter);
    const told = await ledger.told();
    expect(held?.behind ?? held?.skipped).toBeDefined();
    if (told?.acceptedAt === held?.acceptedAt) {
      expect(told?.walked ?? 0).toBeLessThanOrEqual(held?.walked ?? 0);
    }
    await (await deploy(adapter, next)).app.stop();
    expect(await fieldIn(adapter)).toEqual(held);
    // Nor under code that moves the field on, where a copy would bring what the ledger tells.
    await (await deploy(adapter, onward)).app.stop();
    const moved = await fieldIn(adapter);
    expect(moved?.acceptedAt).not.toBe(held?.acceptedAt);
    expect(moved?.brought).toBeUndefined();
  });
});
