import { describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import { isSealed } from "./crypto.ts";
import {
  type Category,
  deployment,
  files,
  type Shape,
  stoppingPast,
} from "./moves.test-support.ts";

// What a copy from before several moves holds and asks, against the database it was taken from: the
// same from the first pass on, whatever waits there, was forgotten and is accepted since.

type Forgets = "nothing" | "the person" | "the first category";

interface Case {
  readonly path: readonly [Category, ...Category[]];
  // The deploy the address takes its name in, having been `addr` until then.
  readonly renamedIn?: number;
  readonly forgets: Forgets;
  // The days that pass between the last deploy and the restore.
  readonly late: number;
}

const shapeAt = ({ path, renamedIn = 0 }: Case, at: number): Shape => {
  const category = path[at] as Category;
  if (renamedIn === 0) return { fields: { email: "contact", address: category } };
  return at < renamedIn
    ? { fields: { email: "contact", addr: category } }
    : {
        fields: { email: "contact", address: category },
        upcast: ({ addr, ...rest }) => ({ ...rest, address: addr }),
      };
};

const histories = (
  paths: readonly (readonly [Case["path"], renamedIn: number])[],
): readonly Case[] =>
  paths.flatMap(([path, renamedIn]) =>
    (["nothing", "the person", "the first category"] as const).flatMap((forgets) =>
      [0, 31].map((late) => ({ path, renamedIn, forgets, late })),
    ),
  );

describe("a copy from before the moves the database made since, on SQLite (node:sqlite)", () => {
  // What each of them holds, exports and asks, now and after each of the steps that follow.
  const told = async (history: Case, { accepted = false } = {}) => {
    const { path, forgets, late } = history;
    const { adapter, copy } = files();
    const deploy = deployment();
    let live = await deploy(adapter, shapeAt(history, 0));
    await live.order("c-1");
    await live.order("c-2");
    await live.pass(0.01);
    const before = copy();
    const restoredBefore = copy("restored");
    for (let at = 1; at < path.length; at += 1) {
      await live.app.stop();
      live = await deploy(adapter, shapeAt(history, at));
      await live.pass(0.01);
      if (at === 1 && forgets !== "nothing") {
        await live.forget("c-1", ...(forgets === "the person" ? [] : [path[0]]));
        await live.pass(0.01);
      }
    }
    if (accepted) {
      await live.app.acceptPersonalDataChanges();
      await live.pass(0.01);
    }
    if (late > 0) await live.pass(late);
    await live.app.stop();
    return { deploy, adapter, before, restoredBefore, last: shapeAt(history, path.length - 1) };
  };
  type Deploy = ReturnType<typeof deployment>;
  type Deployed = Awaited<ReturnType<Deploy>>;
  const seen = async ({ held, exports, asked }: Deployed) => {
    const of = async (person: string) => {
      const { email, ...rest } = await held(person);
      // Under whichever name its event still stores it.
      return { email, address: Object.values(rest)[0], read: await exports("the addr", person) };
    };
    return { orders: [await of("c-1"), await of("c-2")], asks: await asked() };
  };
  // The days of one do not count for the other, whose clock they share.
  const followed = async (deployed: Deployed) => {
    const steps = [await seen(deployed)];
    await deployed.pass(31);
    steps.push(await seen(deployed));
    await deployed.app.acceptPersonalDataChanges();
    await deployed.pass(0.01);
    steps.push(await seen(deployed));
    return steps;
  };

  it.each(
    histories([
      [["contact", "archive"], 1],
      [["contact", "archive", "offers"], 0],
      [["contact", "archive", "offers"], 2],
      [["contact", "archive", "contact"], 0],
      [["receipts", "archive", "invoices"], 1],
      [["contact", "receipts", "archive", "offers"], 0],
      [["contact", "receipts", "archive", "offers"], 3],
    ]),
  )(
    "holds and asks what the database does, $path, renamed in $renamedIn, $forgets forgotten, $late days late",
    async (history) => {
      const ofLive = await told(history);
      const live = await ofLive.deploy(ofLive.adapter, ofLive.last);
      await live.pass(0.01);
      const ofCopy = await told(history);
      const restored = await ofCopy.deploy(ofCopy.before, ofCopy.last);
      await restored.pass(0.01);
      expect(await followed(restored)).toEqual(await followed(live));
    },
  );

  it("is the same in one restored after another", async () => {
    const history: Case = {
      path: ["contact", "archive", "offers"],
      forgets: "the person",
      late: 31,
    };
    const { deploy, adapter, before, restoredBefore, last } = await told(history);
    const held = [];
    for (const database of [adapter, before, restoredBefore]) {
      const deployed = await deploy(database, last);
      await deployed.pass(0.01);
      held.push(await seen(deployed));
      await deployed.app.stop();
    }
    const [live, first, second] = held;
    expect(live).toMatchObject({
      orders: [{ address: "archive" }, { address: "archive", read: true }],
      asks: ["archive->offers"],
    });
    expect(first).toEqual(live);
    expect(second).toEqual(live);
  });

  describe("from before a move the database walked only half way", () => {
    // What each order is in, and what is asked, on the database and on a copy of it restored, the
    // first order having been walked to `archive` and the second left where it was.
    const halfWay = async (
      on: "the database" | "the copy",
      taken: "before the move" | "half way",
      then: (live: Deployed) => Promise<unknown>,
    ) => {
      const { adapter, copy } = files();
      const deploy = deployment();
      const shapeIn = (category: Category): Shape => ({
        fields: { email: "contact", address: category },
      });
      const first = await deploy(adapter, shapeIn("contact"));
      await first.order("c-1");
      await first.order("c-2");
      await first.pass(0.01);
      const { position } = await first.ordered("c-1");
      let copied = copy("before");
      await first.app.stop();
      const stopping = await deploy(stoppingPast(adapter, position), shapeIn("archive"));
      await stopping.pass(0.01).catch(() => {});
      expect(await stopping.held("c-1")).toMatchObject({ address: "archive" });
      expect(await stopping.held("c-2")).toMatchObject({ address: "contact" });
      if (taken === "half way") copied = copy("half-way");
      await stopping.app.stop();
      const live = await deploy(adapter, shapeIn("offers"));
      await live.pass(0.01);
      await then(live);
      await live.app.stop();
      const restored = await deploy(on === "the copy" ? copied : adapter, shapeIn("offers"));
      await restored.pass(0.01);
      return restored;
    };

    it.each([
      ["before the move", "nothing", async () => undefined],
      ["half way", "nothing", async () => undefined],
      [
        "before the move",
        "the second forgotten",
        (live: Deployed) => live.forget("c-2", "contact"),
      ],
      ["before the move", "the first forgotten", (live: Deployed) => live.forget("c-1", "contact")],
      ["half way", "the first forgotten", (live: Deployed) => live.forget("c-1")],
    ] as const)(
      "holds and asks what the database does, taken %s, %s since",
      async (taken, _, then) => {
        const live = await halfWay("the database", taken, then);
        expect((await seen(live)).orders[0]).toMatchObject({ address: "archive", read: true });
        const restored = await halfWay("the copy", taken, then);
        expect(await followed(restored)).toEqual(await followed(live));
      },
    );

    it("ends only what it had left in the category whose days end", async () => {
      const late = (live: Deployed) => live.pass(31);
      const [live, restored] = [
        await halfWay("the database", "before the move", late),
        await halfWay("the copy", "before the move", late),
      ];
      const { orders } = await seen(live);
      expect(orders).toMatchObject([{ address: "archive", read: true }, { address: null }]);
      expect((await seen(restored)).orders).toEqual(orders);
    });
  });

  it.each(["nothing", "the first category", "the person"] as const)(
    "holds what the database does of one that went, came back and left again, %s forgotten then",
    async (forgets) => {
      const { adapter, copy } = files();
      const deploy = deployment();
      const shapeIn = (category: Category): Shape => ({
        fields: { email: "contact", address: category },
      });
      let live = await deploy(adapter, shapeIn("contact"));
      await live.order();
      const before = copy();
      for (const category of ["receipts", "contact", "offers"] as const) {
        await live.app.stop();
        live = await deploy(adapter, shapeIn(category));
        await live.pass(0.01);
      }
      if (forgets !== "nothing") {
        await live.forget("c-1", ...(forgets === "the person" ? [] : (["contact"] as const)));
        await live.pass(0.01);
      }
      const held = await live.held();
      expect(held).toMatchObject({ address: "receipts" });
      expect(await live.exports("the addr")).toBe(true);
      await live.app.stop();
      const restored = await deploy(before, shapeIn("offers"));
      await restored.pass(0.01);
      expect(await restored.held()).toEqual(held);
      expect(await restored.exports("the addr")).toBe(true);
    },
  );

  it("takes a value renamed since where the database had walked it under its former name", async () => {
    const { adapter, copy } = files();
    const deploy = deployment();
    const named: Case = {
      path: ["contact", "archive", "invoices"],
      renamedIn: 2,
      forgets: "nothing",
      late: 0,
    };
    const first = await deploy(adapter, shapeAt(named, 0));
    await first.order();
    await first.app.stop();
    const second = await deploy(adapter, shapeAt(named, 1));
    const before = copy();
    await second.pass(0.01);
    await second.app.stop();
    // Its event stays in the shape it was stored in until the move is accepted.
    const waiting = { email: "contact", addr: "archive" };
    for (const database of [adapter, before]) {
      const deployed = await deploy(database, shapeAt(named, 2));
      await deployed.pass(0.01);
      expect(await deployed.held()).toEqual(waiting);
      expect(await deployed.asked()).toEqual(["archive->invoices"]);
      await deployed.app.stop();
    }
  });

  describe("until the walk has gone through it", () => {
    const history: Case = {
      path: ["contact", "archive", "offers"],
      forgets: "nothing",
      late: 31,
    };
    // Where the database is told the address of an order is yet to be taken first.
    const bringing = async (adapter: Adapter) => {
      const declaration = await (await adapter.createStorage()).acceptedDeclaration.get();
      return declaration?.fields?.["event:customer.Ordered:address"]?.brought;
    };
    const waiting = {
      orders: [
        { email: null, address: "archive", read: true },
        { email: null, address: "archive", read: true },
      ],
      asks: ["archive->offers"],
    };

    it.each([
      ["with its ledger", false],
      ["with a ledger that holds nothing", true],
    ])("goes on from where a start left it, %s", async (_, another) => {
      const { deploy, before, last } = await told(history);
      const first = await deploy(before, last);
      expect(await bringing(before)).toEqual({ contact: ["archive"] });
      expect(await first.asked()).toEqual(["archive->offers"]);
      await first.app.stop();
      const second = await (another ? deploy(before, last, memory()) : deploy(before, last));
      expect(await bringing(before)).toEqual({ contact: ["archive"] });
      await second.pass(0.01);
      expect(await bringing(before)).toBeUndefined();
      expect(await seen(second)).toEqual(waiting);
      await second.pass(31);
      expect(await seen(second)).toEqual(waiting);
    });

    it("keeps it through a walk that stops half way", async () => {
      // Before the retention of where they were ends, which brings them itself.
      const { deploy, before, last } = await told({ ...history, late: 0 });
      const deployed = await deploy(before, last);
      const { position } = await deployed.ordered("c-1");
      await deployed.app.stop();
      const stopping = await deploy(stoppingPast(before, position), last);
      await stopping.pass(0.01).catch(() => {});
      expect(await stopping.held("c-1")).toMatchObject({ address: "archive" });
      expect(await stopping.held("c-2")).toMatchObject({ address: "contact" });
      expect(await bringing(before)).toEqual({ contact: ["archive"] });
      await stopping.app.stop();
      const again = await deploy(before, last);
      await again.pass(0.01);
      expect(await bringing(before)).toBeUndefined();
      await again.pass(31);
      expect(await seen(again)).toEqual(waiting);
    });

    // As one restored by the code before, which left its values to the move since.
    it("takes nothing anywhere in a database as far as its ledger that is told nothing", async () => {
      const { deploy, adapter, last } = await told(history);
      const live = await deploy(adapter, last);
      expect(await bringing(adapter)).toBeUndefined();
      await live.pass(0.01);
      expect(await bringing(adapter)).toBeUndefined();
      expect(await seen(live)).toEqual(waiting);
    });
  });

  // What was accepted before the restore has nothing left to ask, and by day 31 the new category
  // keeps the values no longer: the copy ends them as it starts, the database on its next pass.
  it("ends at once what was accepted and is past its days, which the database ends a pass later", async () => {
    const history: Case = { path: ["contact", "archive", "offers"], forgets: "nothing", late: 31 };
    const { deploy, adapter, before, last } = await told(history, { accepted: true });
    const gone = { email: null, address: null, read: false };
    for (const database of [before, adapter]) {
      const deployed = await deploy(database, last);
      await deployed.pass(0.01);
      expect(await seen(deployed)).toEqual({ orders: [gone, gone], asks: [] });
      await deployed.app.stop();
    }
  });

  // Nothing would say how long to keep them there.
  it("refuses, as the database does, code without the category it had brought them to, unless retired", async () => {
    const history: Case = { path: ["contact", "archive", "offers"], forgets: "nothing", late: 31 };
    const { deploy, adapter, before, last } = await told(history);
    for (const database of [adapter, before]) {
      await expect(deploy(database, { ...last, dropped: "archive" })).rejects.toThrow(
        /neither declares nor retires categories .*"archive"/,
      );
      const deployed = await deploy(database, { ...last, retired: "archive" });
      await deployed.pass(0.01);
      expect(await seen(deployed)).toEqual({
        orders: [
          { email: null, address: "archive", read: true },
          { email: null, address: "archive", read: true },
        ],
        asks: ["archive->offers"],
      });
      await deployed.app.stop();
    }
  });

  describe("with commands scheduled and left dead", () => {
    const reminding = (category: Category): Shape => ({
      fields: { email: "contact" },
      reminding: category,
    });
    // The category each scheduled command and dead letter holds its address in, `null` once no key
    // opens it.
    const waiting = async (adapter: Adapter) => {
      const { scheduler, deadLetterStore, personalKeys } = await adapter.createStorage();
      const keys = await personalKeys.list("c-1");
      const categoryIn = (payload: unknown): string | null => {
        const { address: held } = payload as { readonly address: unknown };
        if (!isSealed(held)) throw new Error("in the clear");
        const { key, category } = held.$personal;
        return keys.some((each) => each.key.fingerprint === key) ? (category ?? null) : null;
      };
      const scheduled = await scheduler.list({ limit: 10 });
      const letters = await deadLetterStore.list({ limit: 10 });
      return {
        scheduled: scheduled.map(({ command }) => categoryIn(command.payload)),
        letters: letters.map(({ payload }) => categoryIn(payload)),
      };
    };

    const remind = async ({ app }: Deployed, delay: string) => {
      const commands = app.commands as unknown as Record<
        string,
        (payload: object, options: object) => Promise<unknown>
      >;
      await commands.remind?.({ customerId: "c-1", address: "the addr" }, { delay });
    };

    it.each([
      [["contact", "archive"], "nothing"],
      [["contact", "archive"], "before the worker"],
      [["contact", "archive"], "after the worker"],
      [["contact", "archive", "offers"], "nothing"],
      [["contact", "archive", "offers"], "before the worker"],
      [["contact", "archive", "contact"], "after the worker"],
    ] as const)(
      "keeps them where the database does, through %j, contact forgotten: %s",
      async (path, forgotten) => {
        const { adapter, copy } = files();
        const deploy = deployment();
        let live = await deploy(adapter, reminding(path[0]));
        await live.order();
        await remind(live, "1s");
        // Until it has failed as often as it may.
        for (
          let tries = 0;
          (await waiting(adapter)).letters.length === 0 && tries < 9;
          tries += 1
        ) {
          await live.pass(1);
        }
        await remind(live, "900d");
        expect(await waiting(adapter)).toEqual({ scheduled: ["contact"], letters: ["contact"] });
        const before = copy();
        for (const [at, category] of path.slice(1).entries()) {
          await live.app.stop();
          live = await deploy(adapter, reminding(category));
          if (at === 0 && forgotten === "before the worker") await live.forget("c-1", "contact");
          await live.pass(0.01);
          if (at === 0 && forgotten === "after the worker") await live.forget("c-1", "contact");
        }
        await live.pass(31);
        expect(await waiting(adapter)).toEqual({ scheduled: ["archive"], letters: ["archive"] });
        const asked = await live.asked();
        await live.app.stop();
        const restored = await deploy(before, reminding(path.at(-1) as Category));
        await restored.pass(0.01);
        await restored.pass(31);
        expect(await waiting(before)).toEqual({ scheduled: ["archive"], letters: ["archive"] });
        expect(await restored.asked()).toEqual(asked);
      },
    );

    it.each(["nothing", "contact"] as const)(
      "leaves them where a walk that stopped short of them did, %s forgotten since",
      async (forgotten) => {
        const { adapter, copy } = files();
        const deploy = deployment();
        const shapeIn = (category: Category): Shape => ({
          fields: { address: category },
          reminding: category,
        });
        const first = await deploy(adapter, shapeIn("contact"));
        await first.order("c-1");
        await first.order("c-2");
        await remind(first, "900d");
        const { position } = await first.ordered("c-1");
        const before = copy();
        await first.app.stop();
        const stopping = await deploy(stoppingPast(adapter, position), shapeIn("archive"));
        await stopping.pass(0.01).catch(() => {});
        await stopping.app.stop();
        const live = await deploy(adapter, shapeIn("offers"));
        await live.pass(0.01);
        expect(await waiting(adapter)).toEqual({ scheduled: ["contact"], letters: [] });
        if (forgotten === "contact") await live.forget("c-1", "contact");
        await live.pass(0.01);
        const held = await waiting(adapter);
        const asked = await live.asked();
        await live.app.stop();
        const restored = await deploy(before, shapeIn("offers"));
        await restored.pass(0.01);
        expect(await waiting(before)).toEqual(held);
        expect(await restored.asked()).toEqual(asked);
        expect(await restored.held("c-1")).toEqual({ address: "archive" });
      },
    );

    it("brings on one of a database that holds no event", async () => {
      const { adapter, copy } = files();
      const deploy = deployment();
      const first = await deploy(adapter, reminding("contact"));
      await remind(first, "900d");
      const before = copy();
      for (const category of ["archive", "offers"] as const) {
        const live = await deploy(adapter, reminding(category));
        await live.pass(0.01);
        await live.app.stop();
      }
      const restored = await deploy(before, reminding("offers"));
      await restored.pass(0.01);
      for (const database of [adapter, before]) {
        expect(await waiting(database)).toEqual({ scheduled: ["archive"], letters: [] });
      }
      expect(await restored.asked()).toEqual(["archive->offers"]);
    });

    it("forgets again one it moved before it read the ledger that tells so", async () => {
      const { adapter, copy } = files();
      const deploy = deployment();
      const first = await deploy(adapter, reminding("contact"));
      await first.order();
      await remind(first, "900d");
      const before = copy();
      await first.forget("c-1", "contact");
      await first.app.stop();
      const live = await deploy(adapter, reminding("archive"));
      await live.pass(0.01);
      await live.app.stop();
      const unled = await deploy(before, reminding("archive"), memory());
      await unled.pass(0.01);
      await unled.pass(31);
      expect(await waiting(before)).toEqual({ scheduled: ["archive"], letters: [] });
      // Nothing is left in the category it was asked of.
      expect(await unled.held()).toEqual({ email: null });
      await unled.app.stop();
      const restored = await deploy(before, reminding("archive"));
      await restored.pass(0.01);
      expect((await waiting(before)).scheduled).not.toContain("archive");
      expect(await restored.exports("the addr")).toBe(false);
    });

    // What an order, a scheduled command and a dead letter hold of the address, once the days of
    // the category it was accepted in ended it and it moved on, in the database or the copy.
    const ended = async (by: "offers" | "receipts", last: Shape) => {
      const { adapter, copy } = files();
      const deploy = deployment();
      const shapeIn = (category: Category): Shape => ({
        fields: { address: category },
        reminding: category,
      });
      let live = await deploy(adapter, shapeIn("archive"));
      await live.order();
      await remind(live, "1s");
      for (let tries = 0; (await waiting(adapter)).letters.length === 0 && tries < 9; tries += 1) {
        await live.pass(1);
      }
      await remind(live, "900d");
      const before = copy();
      await live.app.stop();
      live = await deploy(adapter, shapeIn(by));
      await live.pass(0.01);
      await live.app.acceptPersonalDataChanges();
      await live.pass(0.01);
      await live.pass(by === "offers" ? 31 : 400);
      await live.app.stop();
      const holds = async (database: Adapter) => {
        const deployed = await deploy(database, { ...shapeIn("census"), ...last });
        await deployed.pass(0.01);
        await deployed.app.acceptPersonalDataChanges();
        await deployed.pass(0.01);
        const held = { ...(await deployed.held()), ...(await waiting(database)) };
        const read = await deployed.exports("the addr");
        await deployed.app.stop();
        return { ...held, read };
      };
      return { live: await holds(adapter), copy: await holds(before) };
    };

    it.each(["offers", "receipts"] as const)(
      "ends again what the days of %s ended, where none of them was yet",
      async (by) => {
        const { live, copy } = await ended(by, { fields: { address: "census" } });
        expect(live).toEqual({ address: null, scheduled: [], letters: [], read: false });
        expect(copy).toEqual(live);
      },
    );

    it("keeps what the days of that category, longer since, would not end now", async () => {
      const { live, copy } = await ended("offers", {
        fields: { address: "census" },
        as: { offers: "archive" },
      });
      expect(live).toMatchObject({ address: null, read: false });
      expect(copy).toEqual({
        address: "census",
        scheduled: ["census"],
        letters: ["census"],
        read: true,
      });
    });
  });

  describe("restored once the days of a category, or a forgetting, ended what it holds elsewhere", () => {
    type Step =
      | Partial<Record<"to" | "half" | "email", Category>>
      | { readonly days: number }
      | { readonly forget: Category; readonly objection?: true }
      | "accept"
      | "copied";
    // Where the database and the copy hold each order's values and the command that waits, once the
    // steps were taken and the copy, taken among them, restored.
    const restoredAfter = async (from: Shape["fields"], steps: readonly Step[]) => {
      const { adapter, copy } = files();
      const deploy = deployment();
      let shape: Shape = { fields: from, reminding: from.address as Category };
      let live = await deploy(adapter, shape);
      await live.order("c-1");
      await live.order("c-2");
      const commands = live.app.commands as unknown as Record<
        string,
        (payload: object, options: object) => Promise<unknown>
      >;
      await commands.remind?.({ customerId: "c-1", address: "the addr" }, { delay: "3000d" });
      await live.pass(0.01);
      const { position } = await live.ordered("c-1");
      let before: Adapter | undefined;
      for (const step of steps) {
        if (step === "copied") before = copy();
        else if (step === "accept") {
          await live.app.acceptPersonalDataChanges();
          await live.pass(0.01);
        } else if ("days" in step) await live.pass(step.days);
        else if ("forget" in step) {
          const { forget, objection = false } = step;
          await live.app.forget("c-1", { categories: [forget] as never, objection });
          await live.pass(0.01);
        } else {
          const { address, email } = shape.fields;
          const to = (step.to ?? step.half ?? address) as Category;
          const mail = step.email ?? email;
          shape = {
            fields: { address: to, ...(mail === undefined ? {} : { email: mail }) },
            reminding: to,
          };
          await live.app.stop();
          live = await deploy(step.half ? stoppingPast(adapter, position) : adapter, shape);
          await live.pass(0.01).catch(() => {});
        }
      }
      await live.app.stop();
      const holds = async (database: Adapter) => {
        const deployed = await deploy(database, shape);
        await deployed.pass(0.01);
        const { scheduler, personalKeys } = await database.createStorage();
        const keys = await personalKeys.list("c-1");
        const scheduled = (await scheduler.list({ limit: 10 })).map(({ command }) => {
          const { address: held } = command.payload as { readonly address: unknown };
          if (!isSealed(held)) throw new Error("in the clear");
          const { key, category } = held.$personal;
          return keys.some((each) => each.key.fingerprint === key) ? category : null;
        });
        const of = async (person: string) => Object.values(await deployed.held(person));
        const held = [...(await of("c-1")), ...(await of("c-2")), ...scheduled];
        await deployed.app.stop();
        return held;
      };
      return { live: await holds(adapter), copy: await holds(before as Adapter) };
    };

    it.each<readonly [Shape["fields"], readonly Step[]]>([
      [
        { address: "archive" },
        ["copied", { to: "offers" }, "accept", { days: 31 }, { to: "census" }, "accept"],
      ],
      [
        { address: "census" },
        [{ to: "offers" }, "copied", "accept", { days: 400 }, { to: "archive" }, "accept"],
      ],
      [
        { address: "archive" },
        [{ to: "offers" }, "copied", "accept", { days: 8 }, { to: "contact" }, "accept"],
      ],
      [
        { address: "census" },
        [
          { to: "offers" },
          "copied",
          "accept",
          { forget: "contact" },
          { days: 31 },
          { to: "census" },
        ],
      ],
      [
        { address: "contact" },
        [
          { to: "archive" },
          { days: 8 },
          { to: "offers" },
          "copied",
          "accept",
          { forget: "offers" },
          { to: "archive" },
          { days: 16 },
        ],
      ],
      [
        { address: "census", email: "census" },
        [
          { to: "archive" },
          { days: 400 },
          { to: "contact" },
          { forget: "census" },
          { email: "offers" },
          "copied",
          "accept",
          { days: 31 },
        ],
      ],
    ])("ends it in the copy too, from %j through %j", async (from, steps) => {
      const { live, copy } = await restoredAfter(from, steps);
      expect(live.filter((category) => category !== null)).toEqual([]);
      expect(copy).toEqual(live);
    });

    it("leaves what an objection did not reach where the database has it, its field back there since", async () => {
      const { live, copy } = await restoredAfter({ address: "archive" }, [
        { to: "census" },
        "accept",
        "copied",
        { half: "archive" },
        { forget: "census", objection: true },
        { days: 8 },
        { to: "contact" },
        { days: 31 },
      ]);
      expect(live).toEqual(["archive", "census", "archive"]);
      expect(copy).toEqual(live);
    });
  });

  describe("restored once what a forgetting kept ended before its field moved", () => {
    // `default` keeps for ever, so what waits to go there is never past its days.
    const shapeIn = (category: string): Shape => ({
      fields: { email: "contact", address: category as Category },
    });
    interface Kept {
      readonly from: Category;
      // Where the field moved, with nothing to ask, before those days passed.
      readonly through?: Category;
      readonly forgets: readonly (readonly Category[])[];
      // Whether the backup came once the retention had recorded the order.
      readonly recorded: boolean;
      readonly days: number;
    }
    const restoredAfter = async (kept: Kept) => {
      const { adapter, copy } = files();
      const deploy = deployment();
      let live = await deploy(adapter, shapeIn(kept.from));
      await live.order();
      if (kept.recorded) await live.pass(0.01);
      const before = copy();
      for (const categories of kept.forgets) await live.forget("c-1", ...categories);
      await live.pass(0.01);
      for (const category of [kept.through ?? kept.from, "default"]) {
        await live.app.stop();
        live = await deploy(adapter, shapeIn(category));
        await live.pass(0.01);
        if (category !== "default") await live.pass(kept.days);
      }
      const seen = async ({ held, exports, asked }: Awaited<ReturnType<typeof deploy>>) => ({
        address: (await held()).address,
        read: await exports("the address"),
        asks: await asked(),
      });
      const ofLive = await seen(live);
      await live.app.stop();
      const restored = await deploy(before, shapeIn("default"));
      await restored.pass(0.01);
      return { live: ofLive, copy: await seen(restored) };
    };

    it.each<Kept>([
      { from: "invoices", forgets: [[]], recorded: true, days: 2300 },
      { from: "invoices", forgets: [[]], recorded: false, days: 2300 },
      { from: "invoices", forgets: [["contact"], ["invoices"]], recorded: false, days: 2300 },
      { from: "receipts", through: "archive", forgets: [[]], recorded: true, days: 3700 },
      { from: "receipts", through: "archive", forgets: [[]], recorded: false, days: 3700 },
    ])("destroys it in the copy too, and asks nobody about it, %j", async (kept) => {
      const { live, copy } = await restoredAfter(kept);
      expect(live).toEqual({ address: null, read: false, asks: [] });
      expect(copy).toEqual(live);
    });

    // What waits of the second person's keeps the old category standing, linked to the new one.
    it.each([true, false])(
      "destroys it too while what another person gave later waits there, recorded: %s",
      async (recorded) => {
        const { adapter, copy } = files();
        const deploy = deployment();
        let live = await deploy(adapter, shapeIn("invoices"));
        await live.order("c-1");
        await live.pass(1000);
        await live.order("c-2");
        if (recorded) await live.pass(0.01);
        const before = copy();
        await live.forget("c-1");
        await live.pass(1400);
        await live.app.stop();
        live = await deploy(adapter, shapeIn("default"));
        await live.pass(0.01);
        const seen = async ({ held, exports, asked }: Awaited<ReturnType<typeof deploy>>) => ({
          address: (await held("c-1")).address,
          read: await exports("the address", "c-1"),
          other: (await held("c-2")).address,
          asks: await asked(),
        });
        const ofLive = await seen(live);
        await live.app.stop();
        const restored = await deploy(before, shapeIn("default"));
        await restored.pass(0.01);
        expect(ofLive).toEqual({
          address: null,
          read: false,
          other: "invoices",
          asks: ["invoices->default"],
        });
        expect(await seen(restored)).toEqual(ofLive);
      },
    );

    it("destroys what nobody asked to forget, in a copy from before its retention recorded it", async () => {
      const { live, copy } = await restoredAfter({
        from: "invoices",
        forgets: [],
        recorded: false,
        days: 2300,
      });
      expect(live).toEqual({ address: null, read: false, asks: [] });
      expect(copy).toEqual(live);
    });

    it("goes on asking about what was within its days as its field moved", async () => {
      const { live, copy } = await restoredAfter({
        from: "invoices",
        forgets: [[]],
        recorded: true,
        days: 2000,
      });
      expect(live).toEqual({ address: "invoices", read: true, asks: ["invoices->default"] });
      expect(copy).toEqual(live);
    });
  });

  // The walk throws it away as it takes it to a category that keeps less, and no entry of the
  // ledger tells so: without one for what a walk destroys, the copy keeps it as its law says.
  it("keeps what a forgetting kept and a move since let go in the database", async () => {
    const { adapter, copy } = files();
    const deploy = deployment();
    const shapeIn = (category: Category): Shape => ({ fields: { address: category } });
    let live = await deploy(adapter, shapeIn("archive"));
    await live.order();
    const before = copy();
    await live.forget("c-1");
    for (const category of ["offers", "archive"] as const) {
      await live.app.stop();
      live = await deploy(adapter, shapeIn(category));
      await live.pass(0.01);
      await live.app.acceptPersonalDataChanges();
      await live.pass(0.01);
    }
    expect(await live.held()).toEqual({ address: null });
    await live.app.stop();
    const restored = await deploy(before, shapeIn("archive"));
    await restored.pass(0.01);
    expect(await restored.held()).toEqual({ address: "archive" });
    await restored.pass(3653);
    expect(await restored.held()).toEqual({ address: null });
  });
});

// How far each walk went is told to the forget ledger as it ends, not with the next change of the
// declaration: a copy from before the last move takes its values where the database had them.
describe("a copy from before the last move the database walked, started with code that moves the field again, on SQLite (node:sqlite)", () => {
  type Deployed = Awaited<ReturnType<ReturnType<typeof deployment>>>;
  const shapeIn = (category: Category): Shape => ({
    fields: { email: "contact", address: category },
  });
  const seen = async ({ held, exports, asked }: Deployed) => {
    const of = async (person: string) => ({
      ...(await held(person)),
      read: await exports("the address", person),
    });
    return { orders: [await of("c-1"), await of("c-2")], asks: await asked() };
  };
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
  // The ledger's store, which takes no mark of how far a walk went while `refusing` says so:
  // rejecting it, or dropping it as code from before those marks never raised it.
  const ledgerStore = (refusing: () => "rejecting" | "dropping" | false) => {
    const store = memory();
    const walks: string[] = [];
    const over: Adapter = {
      ...store,
      createForgetLedger: async (args) => {
        const ledger = await store.createForgetLedger(args);
        return {
          ...ledger,
          raiseMark: async (name, mark) => {
            if (!name.includes(":walked:")) return ledger.raiseMark(name, mark);
            const refused = refusing();
            if (refused === "rejecting") throw new Error("the ledger is down");
            if (refused === "dropping") return;
            walks.push(name);
            return ledger.raiseMark(name, mark);
          },
        };
      },
    };
    return { store: over, walks };
  };
  // The address through each category of `path`, each move walked to its end, with a copy from
  // before the first.
  const moved = async (path: readonly [Category, ...Category[]], ledger?: Adapter) => {
    const { adapter, copy } = files();
    const deploy = deployment(ledger);
    let live = await deploy(adapter, shapeIn(path[0]));
    await live.order("c-1");
    await live.order("c-2");
    await live.pass(0.01);
    const before = copy();
    for (const category of path.slice(1)) {
      await live.app.stop();
      live = await deploy(adapter, shapeIn(category));
      await live.pass(0.01);
    }
    return { adapter, before, deploy, live };
  };

  it.each([
    [["offers", "census"], "contact", "census->contact"],
    [["census", "archive"], "offers", "archive->offers"],
    [["contact", "census", "archive"], "offers", "archive->offers"],
  ] as const)("holds and asks what the database does, %s then %s", async (path, next, asks) => {
    const on = async (database: "adapter" | "before") => {
      const { deploy, live, ...databases } = await moved(path);
      await live.app.stop();
      const deployed = await deploy(databases[database], shapeIn(next));
      await deployed.pass(0.01);
      return followed(deployed);
    };
    const live = await on("adapter");
    const held = { address: path.at(-1), read: true };
    expect(live[0]).toMatchObject({ orders: [held, held], asks: [asks] });
    expect(await on("before")).toEqual(live);
  });

  it("tells a ledger that was down as the walk ended on a later pass, and says so once", async () => {
    let refusing: "rejecting" | false = false;
    const { store, walks } = ledgerStore(() => refusing);
    const entries: string[] = [];
    const logger = { ...silentLogger, error: (message: string) => void entries.push(message) };
    const { adapter, copy } = files();
    const deploy = deployment(store, undefined, undefined, logger);
    let live = await deploy(adapter, shapeIn("census"));
    await live.order("c-1");
    await live.order("c-2");
    await live.pass(0.01);
    const before = copy();
    await live.app.stop();
    live = await deploy(adapter, shapeIn("contact"));
    // The move waits, so this process finds no walk that ended before one does.
    await live.pass(0.01);
    refusing = "rejecting";
    await live.app.acceptPersonalDataChanges();
    await live.pass(0.01);
    await live.pass(0.01);
    expect(await live.held()).toMatchObject({ address: "contact" });
    expect(walks).toEqual([]);
    expect(entries).toEqual([expect.stringContaining("how far the walk of personal data went")]);
    refusing = false;
    await live.pass(0.01);
    await live.pass(0.01);
    // Once, however many passes follow.
    expect(walks).toHaveLength(1);
    await live.app.stop();
    const again = await deploy(adapter, shapeIn("offers"));
    await again.pass(0.01);
    const ofLive = await seen(again);
    expect(ofLive).toMatchObject({ asks: ["contact->offers"] });
    await again.app.stop();
    const restored = await deploy(before, shapeIn("offers"));
    await restored.pass(0.01);
    expect(await seen(restored)).toEqual(ofLive);
  });

  it("tells it at the next start of a process that stopped once the database had noted the end", async () => {
    let refusing: "rejecting" | false = "rejecting";
    const { store, walks } = ledgerStore(() => refusing);
    const { adapter, before, deploy, live } = await moved(["offers", "census"], store);
    await live.app.stop();
    refusing = false;
    const again = await deploy(adapter, shapeIn("census"));
    await again.pass(0.01);
    expect(walks).toHaveLength(1);
    await again.app.stop();
    const restored = await deploy(before, shapeIn("contact"));
    await restored.pass(0.01);
    expect(await seen(restored)).toMatchObject({
      orders: [{ address: "census" }, { address: "census" }],
      asks: ["census->contact"],
    });
  });

  it.each([
    [true, { orders: [{ address: "census" }, { address: "census" }], asks: ["census->contact"] }],
    // As before: that ledger tells of no walk, so the copy takes them where its code says.
    [false, { orders: [{ address: "contact" }, { address: "contact" }], asks: [] }],
  ])(
    "is told by a ledger written before those marks once the database ran again: %s",
    async (ranAgain, told) => {
      let refusing: "dropping" | false = "dropping";
      const { store } = ledgerStore(() => refusing);
      const { adapter, before, deploy, live } = await moved(["offers", "census"], store);
      await live.app.stop();
      refusing = false;
      if (ranAgain) {
        const again = await deploy(adapter, shapeIn("census"));
        await again.pass(0.01);
        await again.app.stop();
      }
      const restored = await deploy(before, shapeIn("contact"));
      await restored.pass(0.01);
      expect(await seen(restored)).toMatchObject(told);
    },
  );

  it("is told the end of a walk the ledger knew to have left events in an older shape", async () => {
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
      const databases = { adapter, before: copy() };
      await first.app.stop();
      const live = await deploy(adapter, next);
      await live.pass(0.01);
      // Recorded whole while the walk has yet to rewrite those events.
      await live.app.acceptPersonalDataChanges();
      await live.pass(0.01);
      await live.pass(1);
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

  it("takes one mark for each field that moved, and none for a database that moves nothing", async () => {
    const still = ledgerStore(() => false);
    const {
      live: unmoved,
      deploy: onStill,
      adapter: stillAt,
    } = await moved(["census"], still.store);
    await unmoved.pass(31);
    await unmoved.app.stop();
    await (await onStill(stillAt, shapeIn("census"))).pass(0.01);
    expect(still.walks).toEqual([]);
    const { store, walks } = ledgerStore(() => false);
    const { adapter, deploy, live } = await moved(["offers", "census"], store);
    expect(walks).toEqual([expect.stringContaining("event:customer.Ordered:address")]);
    await live.pass(31);
    await live.app.stop();
    await (await deploy(adapter, shapeIn("census"))).pass(0.01);
    expect(walks).toHaveLength(1);
  });

  // The acceptance read the declaration before the walk ended, and tells the ledger of its change
  // after: whether its own write then takes or not, it ends by telling how far the walks went.
  it.each([
    ["whose answer was lost once the ledger took its change", "the ledger"],
    ["that the database did not take", "the database"],
    ["that took, in a process stopped before its next pass", null],
  ] as const)("is told the end of a walk that ended during an acceptance %s", async (_, fails) => {
    const billed = (address: Category): Shape => ({
      fields: { email: "invoices", address },
      as: { invoices: "receipts" },
    });
    const { adapter, copy } = files();
    const store = memory();
    let armed = false;
    let raced = false;
    let pass: () => Promise<unknown> = async () => {};
    const operators: Adapter = {
      ...store,
      createForgetLedger: async (args) => {
        const ledger = await store.createForgetLedger(args);
        return {
          ...ledger,
          raiseMark: async (name, mark) => {
            if (armed && !raced && /^personal-data:declaration:\d+$/.test(name)) {
              raced = true;
              await pass();
            }
            await ledger.raiseMark(name, mark);
            if (armed && fails === "the ledger" && name === "personal-data:declaration") {
              throw new Error("the answer was lost");
            }
          },
        };
      },
    };
    const refusing: Adapter = {
      ...adapter,
      createStorage: async (...args) => {
        const opened = await adapter.createStorage(...args);
        return {
          ...opened,
          transact: (work) =>
            opened.transact((transaction) =>
              work({
                ...transaction,
                acceptedDeclaration: {
                  ...transaction.acceptedDeclaration,
                  put: (declaration) =>
                    armed && fails === "the database"
                      ? Promise.reject(new Error("the database is down"))
                      : transaction.acceptedDeclaration.put(declaration),
                },
              }),
            ),
        };
      },
    };
    const deploy = deployment(store);
    const first = await deploy(adapter, { fields: { email: "invoices", address: "offers" } });
    await first.order("c-1");
    await first.order("c-2");
    await first.pass(0.01);
    const before = copy();
    await first.app.stop();
    const walking = await deploy(adapter, billed("census"));
    pass = () => walking.pass(0.01);
    const operator = await deploy(refusing, billed("census"), operators);
    armed = true;
    const accepted = operator.app.acceptPersonalDataChanges();
    await (fails === null ? accepted : expect(accepted).rejects.toThrow());
    expect(raced).toBe(true);
    armed = false;
    await operator.app.stop();
    await walking.app.stop();
    const restored = await deploy(before, billed("contact"));
    await restored.pass(0.01);
    expect(await seen(restored)).toMatchObject({
      orders: [{ address: "census" }, { address: "census" }],
      asks: ["census->contact"],
    });
  });

  it("gives the mark to a store that replaced the ledger's, though it refused the start", async () => {
    const { adapter, before, deploy, live } = await moved(["offers", "census"]);
    await live.app.stop();
    let refusing = true;
    const replacement = memory();
    const down: Adapter = {
      ...replacement,
      createForgetLedger: async (args) => {
        const ledger = await replacement.createForgetLedger(args);
        return {
          ...ledger,
          raiseMark: (name, mark) =>
            refusing
              ? Promise.reject(new Error("the ledger is down"))
              : ledger.raiseMark(name, mark),
        };
      },
    };
    const again = await deploy(adapter, shapeIn("census"), down);
    await again.pass(0.01);
    refusing = false;
    await again.pass(0.01);
    await again.app.stop();
    const restored = await deploy(before, shapeIn("contact"), replacement);
    await restored.pass(0.01);
    expect(await seen(restored)).toMatchObject({
      orders: [{ address: "census" }, { address: "census" }],
      asks: ["census->contact"],
    });
  });
});
