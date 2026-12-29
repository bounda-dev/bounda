import { describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import {
  type Category,
  type Copy,
  type deployment,
  type Held,
  ordersOf,
  type Shape,
  setup,
} from "./moves.test-support.ts";

// What a copy restored from before its code marked any field of an event does with what was redacted
// in the event since: it names nobody there, so nothing but the marks tells whose it is.

type Deployed = Awaited<ReturnType<ReturnType<typeof deployment>>>;

const read = async ({ app }: Deployed): Promise<readonly unknown[]> =>
  (await app.exportPersonalData("c-1")).events
    .filter(({ type }) => type === "Ordered")
    .map(({ data }) => data);

const redactionsIn = async (adapter: Adapter): Promise<readonly string[]> =>
  (await (await adapter.createStorage()).eventStore.readAll({ afterPosition: 0, limit: 100 }))
    .filter(({ type }) => type === "PersonalDataRedacted")
    .map(({ id }) => id)
    .sort();

const unmarked: Shape = { fields: { address: null, email: null } };
const marked: Shape = { fields: { address: "contact", email: "contact" } };
const renamed: Shape = {
  fields: { street: "contact", mail: "contact" },
  upcast: ({ address: street, email: mail }: Held) => ({ street, mail }),
};

// A database that writes events in place once, as the redaction does, and never again.
const stoppingAfterOne = (adapter: Adapter): Adapter => {
  let written = false;
  return {
    ...adapter,
    createStorage: async (...args) => {
      const opened = await adapter.createStorage(...args);
      return {
        ...opened,
        transact: (work) =>
          opened.transact((transaction) =>
            work({
              ...transaction,
              eventStore: {
                ...transaction.eventStore,
                reseal: (events) => {
                  if (written) return Promise.reject(new Error("the process stopped"));
                  written = true;
                  return transaction.eventStore.reseal(events);
                },
              },
            }),
          ),
      };
    },
  };
};

interface History {
  // The fields each redaction names.
  readonly asked: readonly (readonly string[])[];
  // The code they are asked of, and the one that runs from then on, the restored copy included.
  readonly asking: Shape;
  readonly now?: Shape;
  readonly before?: Shape;
  // The categories forgotten after the redactions, the person whole when there is none, and nothing
  // when left out.
  readonly forgets?: readonly Category[];
  // The customers a command is scheduled for with the address, before the copy.
  readonly reminds?: readonly string[];
}

// The copy from before the marks, and what its database came to.
const history = async ({
  asked,
  asking,
  now = asking,
  before = unmarked,
  forgets,
  reminds = [],
}: History) => {
  const { adapter, copy, deploy, stopped } = setup();
  const first = await deploy(adapter, before);
  await first.order();
  const { remind } = first.app.commands as unknown as Record<
    string,
    (payload: object, options: object) => Promise<unknown>
  >;
  for (const customerId of reminds) {
    await remind?.({ customerId, address: "the address" }, { delay: "20d" });
  }
  await first.pass(0.01);
  await first.app.stop();
  const backup = copy();
  const live = await deploy(adapter, asking);
  await live.pass(0.01);
  for (const fields of asked) await live.redact(...fields);
  if (forgets !== undefined) await live.forget("c-1", ...forgets);
  await live.pass(0.01);
  await live.app.stop();
  const last = await deploy(adapter, now);
  await last.pass(0.01);
  const expected = {
    read: await read(last),
    held: await ordersOf(adapter),
    redactions: await redactionsIn(adapter),
  };
  await last.app.stop();
  stopped(0.1);
  return { adapter, backup, deploy, expected, now };
};

describe("a redaction, on a copy restored from before any field of its event was marked, on SQLite (node:sqlite)", () => {
  it.each<[string, History]>([
    ["one field", { asked: [["address"]], asking: marked }],
    ["each field, one after the other", { asked: [["address"], ["email"]], asking: marked }],
    ["a field renamed since", { asked: [["address"]], asking: marked, now: renamed }],
    [
      "each field, one after the other, both renamed since",
      { asked: [["address"], ["email"]], asking: marked, now: renamed },
    ],
    ["a field renamed as it was marked", { asked: [["street"]], asking: renamed }],
  ])("ends as in the database, from the start on: %s", async (_, told) => {
    const { backup, deploy, expected, now } = await history(told);
    const back = await deploy(backup, now);
    // The walk has yet to run.
    expect(JSON.stringify(await ordersOf(backup))).toContain("gone");
    await back.pass(0.01);
    expect(await read(back)).toEqual(expected.read);
    expect(await ordersOf(backup)).toEqual(expected.held);
    expect(await redactionsIn(backup)).toEqual(expected.redactions);
    expect(await back.app.status()).toMatchObject({
      restoresFound: 1,
      forgetLedger: { waiting: 0, blocked: 0 },
    });
  });

  it.each<[string, readonly Category[]]>([
    ["whole", []],
    ["in the category", ["contact"]],
  ])(
    "leaves the rest of the event for a forgetting since to end, though a field was renamed: the person %s",
    async (_, forgets) => {
      const { backup, deploy, expected, now } = await history({
        asked: [["address"]],
        forgets,
        asking: marked,
        now: {
          fields: { street: "contact", email: "contact" },
          upcast: ({ address: street, email }: Held) => ({ street, email }),
        },
      });
      const back = await deploy(backup, now);
      await back.pass(0.01);
      expect(expected.held).toEqual([["gone", "gone"]]);
      expect(await ordersOf(backup)).toEqual(expected.held);
      expect(await read(back)).toEqual([{ street: null, email: null }]);
    },
  );

  it("does so too after a second redaction of the event, which names somebody by then", async () => {
    const three: Shape = { fields: { address: "contact", email: "contact", phone: "contact" } };
    const { backup, deploy, now, expected } = await history({
      before: { fields: { address: null, email: null, phone: null } },
      asked: [["address"], ["email"]],
      forgets: [],
      asking: three,
      now: {
        fields: { street: "contact", email: "contact", phone: "contact" },
        upcast: ({ address: street, ...rest }: Held) => ({ street, ...rest }),
      },
    });
    const back = await deploy(backup, now);
    await back.pass(0.01);
    expect(await ordersOf(backup)).toEqual([["gone", "gone", "gone"]]);
    expect(await redactionsIn(backup)).toEqual(expected.redactions);
  });

  it.each([
    ["the event's", unmarked],
    ["its own alone", marked],
  ])(
    "cancels a command scheduled before %s marks with the value, and leaves another person's",
    async (_, before) => {
      const reminding: Shape = { ...marked, reminding: "contact" };
      const { backup, deploy, now } = await history({
        before: { ...before, reminding: null },
        reminds: ["c-1", "c-2"],
        asked: [["address"]],
        asking: reminding,
      });
      const remindersIn = async (): Promise<readonly string[]> =>
        (await (await backup.createStorage()).scheduler.scan({ limit: 10 }))
          .filter(({ command }) => command.type === "Remind")
          .map(({ command }) => command.aggregateId);
      expect(await remindersIn()).toEqual(["c-1", "c-2"]);
      const back = await deploy(backup, now);
      await back.pass(0.01);
      expect(await remindersIn()).toEqual(["c-2"]);
    },
  );

  it("ends as in the database once started again, where the walk stopped short after it", async () => {
    const { backup, deploy, expected, now } = await history({
      asked: [["address"]],
      asking: marked,
    });
    const stopping = await deploy(stoppingAfterOne(backup), now);
    await stopping.pass(0.01).catch(() => undefined);
    await stopping.app.stop();
    expect(await ordersOf(backup)).toEqual([["gone", "in the clear"]]);
    const back = await deploy(backup, now);
    await back.pass(0.1);
    expect(await ordersOf(backup)).toEqual(expected.held);
    expect(await redactionsIn(backup)).toEqual(expected.redactions);
  });

  it("starts once more with code that marks nothing, and is redacted once code that does runs", async () => {
    const { backup, deploy, expected, now } = await history({
      asked: [["address"]],
      asking: marked,
    });
    const older = await deploy(backup, unmarked);
    await older.pass(0.1);
    await older.app.stop();
    const back = await deploy(backup, now);
    await back.pass(0.1);
    expect(await ordersOf(backup)).toEqual(expected.held);
    expect(await redactionsIn(backup)).toEqual(expected.redactions);
  });

  it.each([
    ["one redaction, already by the first", [["address", "email"]], null],
    // The event names its person by the second, which reaches only what is marked, as the export does.
    ["two", [["address"], ["email"]], undefined],
  ])(
    "ends redacted whole though code that marks only some of its fields runs first: %s",
    async (_, asked, email) => {
      const { backup, deploy, expected, now } = await history({
        asked,
        asking: marked,
      });
      const some = await deploy(backup, { fields: { address: "contact", email: null } });
      await some.pass(0.1);
      expect(await read(some)).toEqual([{ address: null, email }]);
      await some.app.stop();
      const back = await deploy(backup, now);
      await back.pass(0.1);
      expect(await read(back)).toEqual(expected.read);
      expect(await ordersOf(backup)).toEqual([["gone", "gone"]]);
    },
  );

  it("is redacted whole by code that has renamed its fields and marks only some of them", async () => {
    const { backup, deploy } = await history({
      asked: [["address", "email"]],
      asking: marked,
      now: renamed,
    });
    const some = await deploy(backup, { ...renamed, fields: { street: "contact", mail: null } });
    await some.pass(0.1);
    expect(await read(some)).toEqual([{ street: null, mail: null }]);
    await some.app.stop();
    const back = await deploy(backup, renamed);
    await back.pass(0.1);
    expect(await read(back)).toEqual([{ street: null, mail: null }]);
  });

  it("is kept to apply while the upcasts cannot read the event, also once the walk names its person", async () => {
    const { backup, deploy } = await history({
      asked: [["address"]],
      asking: marked,
      now: renamed,
    });
    const throwing: Shape = {
      ...renamed,
      upcast: () => {
        throw new Error("cannot read it");
      },
    };
    const broken = await deploy(backup, throwing);
    for (const days of [0.1, 1]) {
      await broken.pass(days);
      expect(await broken.app.status()).toMatchObject({ forgetLedger: { blocked: 1 } });
    }
    // Another entry lands in the ledger after it.
    await broken.order("c-9");
    await broken.forget("c-9");
    await broken.pass(1);
    await broken.app.stop();
    const back = await deploy(backup, renamed);
    await back.pass(0.1);
    expect(await read(back)).toEqual([{ street: null, mail: "the email" }]);
  });

  it("leaves no copy of the value in a read model that had projected it in the clear", async () => {
    const copied: Shape = { ...marked, copied: true };
    const { backup, deploy, now } = await history({
      asked: [["address"]],
      asking: copied,
      before: { ...unmarked, copied: true },
    });
    const back = await deploy(backup, now);
    await back.pass(0.01);
    const { copies } = back.app.queries as unknown as Record<
      string,
      () => Promise<readonly Copy[]>
    >;
    const { id } = await back.ordered();
    expect(await copies?.()).toEqual([{ orderId: id, customerId: "c-1" }]);
  });

  it("counts the event as the person's activity, by which what else it holds ends in its days", async () => {
    const { backup, deploy, now } = await history({ asked: [["address"]], asking: marked });
    const back = await deploy(backup, now);
    await back.pass(0.01);
    expect(await ordersOf(backup)).toEqual([["gone", "contact"]]);
    const { timestamp } = await back.ordered();
    const { persons } = await backup.createStorage();
    expect(await persons.get("c-1")).toMatchObject({ lastActiveAt: timestamp });
    await back.pass(31);
    expect(await ordersOf(backup)).toEqual([["gone", "gone"]]);
  });
});
