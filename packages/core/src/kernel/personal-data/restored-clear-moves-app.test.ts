import { describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { type Logger, silentLogger } from "../../contracts/logger.ts";
import { isSealed } from "./crypto.ts";
import {
  type Category,
  deployment,
  files,
  type Shape,
  stoppingPast,
} from "./moves.test-support.ts";

// What a copy from before the code marked a field holds of it, against the database it was taken
// from, which sealed it where each deploy since marked it.

type Place = Category | null;

const everywhere = (category: Place): Shape => ({
  fields: { email: "contact", address: category },
  reminding: category,
  noting: category,
});

// Where the address is in every event, process state, scheduled command and dead letter: its
// category, `gone` once no key opens it.
const holding = async (adapter: Adapter) => {
  const { eventStore, scheduler, deadLetterStore, personalKeys } = await adapter.createStorage();
  const held = [...(await personalKeys.list("c-1")), ...(await personalKeys.list("c-2"))];
  const keys = new Set(held.map(({ key }) => key.fingerprint));
  const placesOf = (stored: readonly unknown[]): readonly string[] =>
    stored.flatMap((each) => {
      const { address = null } = (each ?? {}) as { readonly address?: unknown };
      if (address === null) return [];
      if (!isSealed(address)) return ["in the clear"];
      const { key, category } = address.$personal;
      return [keys.has(key) ? (category ?? "default") : "gone"];
    });
  const events = await eventStore.readAll({ afterPosition: 0, limit: 1000 });
  return {
    events: placesOf(events.map(({ payload }) => payload)),
    // The one it started with: its deadline writes another, where the code of then marks it.
    states: placesOf(
      events.map(({ payload }) => (payload as { readonly state?: unknown }).state),
    ).slice(0, 1),
    scheduled: placesOf(
      (await scheduler.list({ limit: 10 })).map(({ command }) => command.payload),
    ),
    letters: placesOf((await deadLetterStore.list({ limit: 10 })).map(({ payload }) => payload)),
  };
};

// A database that fails once it wrote dead letters again so many times, as a walk that never ends
// would hold the process past any timeout.
const writingLetters = (adapter: Adapter, limit: number) => {
  let written = 0;
  const limited: Adapter = {
    ...adapter,
    createStorage: async (...args) => {
      const opened = await adapter.createStorage(...args);
      return {
        ...opened,
        transact: (work) =>
          opened.transact((transaction) =>
            work({
              ...transaction,
              deadLetterStore: {
                ...transaction.deadLetterStore,
                reseal: (...letter) => {
                  written += 1;
                  return written > limit
                    ? Promise.reject(new Error("the walk never ends"))
                    : transaction.deadLetterStore.reseal(...letter);
                },
              },
            }),
          ),
      };
    },
  };
  return { limited, written: () => written };
};

const all = (place: string) => ({
  events: [place],
  states: [place],
  scheduled: [place],
  letters: [place],
});

describe("a copy that holds in the clear what the database marked since, on SQLite (node:sqlite)", () => {
  type Deployed = Awaited<ReturnType<ReturnType<typeof deployment>>>;
  const remind = async ({ app }: Deployed, delay: string) => {
    const commands = app.commands as unknown as Record<
      string,
      (payload: object, options: object) => Promise<unknown>
    >;
    await commands.remind?.({ customerId: "c-1", address: "the addr" }, { delay });
  };

  // The database, and a copy of it taken once everything was stored where the first deploy had it.
  const deployed = async (path: readonly Place[], copiedAt = 0, logger: Logger = silentLogger) => {
    const { adapter, copy } = files();
    const deploy = deployment(undefined, undefined, undefined, logger);
    let live = await deploy(adapter, everywhere(path[0] as Place));
    await live.order();
    await remind(live, "1s");
    for (let tries = 0; (await holding(adapter)).letters.length === 0 && tries < 9; tries += 1) {
      await live.pass(1);
    }
    await remind(live, "9000d");
    await live.pass(0.01);
    let before = copiedAt === 0 ? copy() : undefined;
    for (const [at, category] of path.slice(1).entries()) {
      await live.app.stop();
      live = await deploy(adapter, everywhere(category));
      await live.pass(0.01);
      if (at + 1 === copiedAt) before = copy();
    }
    return { deploy, adapter, live, before: before as Adapter, last: path.at(-1) as Place };
  };

  it.each([
    [[null, "archive", "offers"], 0, "archive"],
    [[null, "invoices", "contact"], 0, "invoices"],
    [[null, "contact", "archive", "offers"], 0, "archive"],
    [["contact", null, "archive", "offers"], 1, "contact"],
  ] as const)(
    "takes it where the database had it, through %j, copied at %i, and waits there",
    async (path, copiedAt, place) => {
      const { deploy, adapter, live, before, last } = await deployed(path, copiedAt);
      const held = await holding(adapter);
      const asked = await live.asked();
      if (path[0] === null) expect(held).toEqual(all(place));
      await live.app.stop();
      const restored = await deploy(before, everywhere(last));
      await restored.pass(0.01);
      expect(await holding(before)).toEqual(held);
      expect(await restored.asked()).toEqual(asked);
      await restored.pass(31);
      if (place !== "contact") expect(await holding(before)).toEqual(held);
      await restored.app.acceptPersonalDataChanges();
      await restored.pass(0.01);
      expect(await restored.asked()).toEqual([]);
    },
  );

  // Where the database is told values of the address of an order are yet to be taken first.
  const bringing = async (adapter: Adapter) => {
    const declaration = await (await adapter.createStorage()).acceptedDeclaration.get();
    return declaration?.fields?.["event:customer.Ordered:address"]?.brought;
  };

  it("goes on from where a start left it, and tells nothing once the walk ends", async () => {
    const { deploy, live, before } = await deployed([null, "archive", "offers"]);
    await live.app.stop();
    const started = await deploy(before, everywhere("offers"));
    expect(await started.asked()).toEqual(["archive->offers"]);
    await started.app.stop();
    expect(await bringing(before)).toEqual({});
    const again = await deploy(before, everywhere("offers"));
    await again.pass(0.01);
    expect(await holding(before)).toEqual(all("archive"));
    expect(await bringing(before)).toBeUndefined();
    expect(await again.asked()).toEqual(["archive->offers"]);
  });

  it.each([
    ["the one the database had", ["archive", "offers"], ["archive"], "archive"],
    ["none but the one that moves it on", ["archive"], [], "archive"],
    ["one that has it back for a while", ["archive", "offers"], ["offers", "archive"], "archive"],
    ["where the database had walked it last", ["contact", "invoices"], ["invoices"], "invoices"],
  ] as const)(
    "waits there whatever deploys come before its walk: %s",
    async (_, path, deploys, place) => {
      const { deploy, live, before } = await deployed([null, ...path]);
      await live.app.stop();
      for (const category of deploys) {
        await (await deploy(before, everywhere(category))).app.stop();
      }
      const last = await deploy(before, everywhere("offers"));
      await last.pass(0.01);
      expect(await holding(before)).toEqual(all(place));
      expect(await last.asked()).toContain(`${place}->offers`);
      expect(await bringing(before)).toBeUndefined();
    },
  );

  it("is not where a deploy the database never walked for had it", async () => {
    const { deploy, adapter, live, before } = await deployed([null, "offers"]);
    await live.app.stop();
    await (await deploy(adapter, everywhere("contact"))).app.stop();
    const back = await deploy(adapter, everywhere("offers"));
    await back.pass(0.01);
    expect(await holding(adapter)).toMatchObject({ events: ["offers"], states: ["offers"] });
    await back.app.stop();
    const restored = await deploy(before, everywhere("offers"));
    await restored.pass(0.01);
    expect(await holding(before)).toEqual(all("offers"));
    expect(await restored.asked()).toEqual([]);
  });

  it("asks nothing when it holds nothing", async () => {
    const { adapter, copy } = files();
    const deploy = deployment();
    await (await deploy(adapter, everywhere(null))).app.stop();
    const before = copy();
    const marked = await deploy(adapter, everywhere("archive"));
    await marked.order();
    await marked.app.stop();
    const restored = await deploy(before, everywhere("offers"));
    expect(await restored.asked()).toEqual([]);
    expect(await bringing(before)).toBeUndefined();
  });

  it.each([
    ["a scheduled command", "scheduled", "9000d"],
    ["a dead letter", "letters", "1s"],
  ] as const)("takes it there when all it holds is %s", async (_, store, delay) => {
    const { adapter, copy } = files();
    const deploy = deployment();
    const unmarked = await deploy(adapter, everywhere(null));
    await remind(unmarked, delay);
    const held = async () => (await holding(adapter))[store];
    for (let tries = 0; (await held()).length === 0 && tries < 9; tries += 1) {
      await unmarked.pass(1);
    }
    await unmarked.app.stop();
    const before = copy();
    for (const category of ["archive", "offers"] as const) {
      const live = await deploy(adapter, everywhere(category));
      await live.pass(0.01);
      await live.app.stop();
    }
    const restored = await deploy(before, everywhere("offers"));
    await restored.pass(0.01);
    expect(await holding(before)).toEqual({
      ...{ events: [], states: [], scheduled: [], letters: [] },
      [store]: ["archive"],
    });
    expect(await restored.asked()).toEqual(["archive->offers"]);
  });

  it("does not start with code that dropped the category the database had it in", async () => {
    const { deploy, live, before } = await deployed([null, "archive", "offers"]);
    await live.app.stop();
    await expect(deploy(before, { ...everywhere("offers"), dropped: "archive" })).rejects.toThrow(
      'categories the forget ledger names in entries the database has yet to read: "archive"',
    );
  });

  it("is never taken where nothing of it would wait, a category the code may have dropped", async () => {
    const { deploy, live, before } = await deployed([null, "offers"]);
    await live.app.stop();
    for (const _ of ["walks", "starts again"]) {
      const restored = await deploy(before, { ...everywhere("contact"), dropped: "offers" });
      await restored.pass(0.01);
      expect(await holding(before)).toEqual(all("contact"));
      expect(await restored.asked()).toEqual([]);
      await restored.app.stop();
    }
  });

  it("is counted among what the walk sealed", async () => {
    const sealed: unknown[] = [];
    const { deploy, live, before } = await deployed([null, "archive", "offers"], 0, {
      ...silentLogger,
      info: (message, fields) => {
        if (message === "personal data written before its marks is sealed") sealed.push(fields);
      },
    });
    await live.app.stop();
    sealed.length = 0;
    const restored = await deploy(before, everywhere("offers"));
    await restored.pass(0.01);
    expect(sealed).toEqual([expect.objectContaining({ events: 2, scheduledCommands: 1 })]);
  });

  it("is sealed where the code marks it when nothing was marked before, which waits for nothing", async () => {
    const { deploy, live, before } = await deployed([null]);
    await live.app.stop();
    const marked = await deploy(before, everywhere("offers"));
    expect(await bringing(before)).toBeUndefined();
    await marked.pass(0.01);
    expect(await holding(before)).toEqual(all("offers"));
    expect(await marked.asked()).toEqual([]);
  });

  it.each(["archive", "contact", "offers"] as const)(
    "keeps and ends of a person whose %s was forgotten since what the database did",
    async (category) => {
      const { deploy, adapter, live, before } = await deployed([null, "archive", "offers"]);
      await live.forget("c-1", category);
      await live.pass(0.01);
      const { events, states } = await holding(adapter);
      const read = await live.exports("the addr");
      await live.app.stop();
      const restored = await deploy(before, everywhere("offers"));
      await restored.pass(0.01);
      expect(await holding(before)).toMatchObject({ events, states });
      expect(await restored.exports("the addr")).toBe(read);
    },
  );

  // The database as `contact` ended for both persons, the copy taken then and never marked.
  const endedBefore = async () => {
    const { adapter, copy } = files();
    const deploy = deployment();
    const unmarked = await deploy(adapter, everywhere(null));
    await unmarked.order("c-1");
    await unmarked.order("c-2");
    await remind(unmarked, "1s");
    for (let tries = 0; (await holding(adapter)).letters.length === 0 && tries < 9; tries += 1) {
      await unmarked.pass(1);
    }
    await remind(unmarked, "9000d");
    await unmarked.pass(31);
    await unmarked.pass(0.01);
    await unmarked.app.stop();
    const before = copy();
    const marked = await deploy(adapter, everywhere("contact"));
    await marked.pass(0.01);
    expect((await holding(adapter)).events).toEqual(["gone", "gone"]);
    return { deploy, adapter, before, marked };
  };

  const ended = { email: null, address: null };

  it("throws away what the database did as it first marked it, in a category forgotten by then, and took on since", async () => {
    const { deploy, adapter, before, marked } = await endedBefore();
    await marked.pass(31);
    await marked.app.stop();
    const moved = await deploy(adapter, everywhere("census"));
    await moved.pass(0.01);
    await moved.app.acceptPersonalDataChanges();
    await moved.forget("c-1");
    await moved.pass(31);
    await moved.app.stop();
    const restored = await deploy(before, everywhere("contact"));
    await restored.pass(0.01);
    expect(await holding(before)).toEqual({
      events: ["gone", "gone"],
      states: ["gone"],
      scheduled: ["gone"],
      letters: ["gone"],
    });
    await restored.forget("c-1", "contact");
    await restored.pass(0.01);
    expect(await restored.held("c-1")).toEqual(ended);
    expect(await restored.held("c-2")).toEqual(ended);
  });

  it("throws it away though the walk of the copy stops half way", async () => {
    const { deploy, adapter, before, marked } = await endedBefore();
    const { position } = await marked.ordered("c-1");
    await marked.app.stop();
    const moved = await deploy(adapter, everywhere("archive"));
    await moved.pass(0.01);
    await moved.app.stop();
    const stopped = await deploy(stoppingPast(before, position), everywhere("offers"));
    await stopped.pass(0.01).catch(() => {});
    await stopped.forget("c-1", "offers");
    expect(await stopped.held("c-1")).toEqual(ended);
    await expect(stopped.held("c-2")).rejects.toThrow("address is in the clear");
    await stopped.app.stop();
    const restored = await deploy(before, everywhere("offers"));
    await restored.pass(0.01);
    expect(await holding(before)).toMatchObject({
      events: ["gone", "gone"],
      states: ["gone"],
      scheduled: ["gone"],
    });
    expect(await restored.held("c-2")).toEqual(ended);
  });

  // Sealed for good, each is under a key no store keeps in the category it was marked in first.
  it.each([
    ["the database itself", [null], ["invoices", "archive"]],
    ["a copy that had them in the clear", [null, "archive", "offers"], ["offers"]],
  ] as const)(
    "ends its walk over the values of a person forgotten, in %s",
    async (_, path, deploys) => {
      const { deploy, adapter, live, before } = await deployed(path);
      await live.forget("c-1");
      await live.app.stop();
      const on = path.length === 1 ? adapter : before;
      const { events, states } = await holding(adapter);
      for (const category of deploys) {
        const { limited, written } = writingLetters(on, 9);
        const next = await deploy(limited, everywhere(category));
        await next.pass(0.01);
        // A copy keeps what the forgetting kept in the database.
        expect(await holding(on)).toEqual({
          ...all("gone"),
          ...(path.length === 1 ? {} : { events, states }),
        });
        expect(written()).toBeLessThan(9);
        await next.app.stop();
      }
    },
  );
});
