import { describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { memory } from "../../memory/index.ts";
import { type Shape, setup, unread } from "./moves.test-support.ts";

type Deployed = Awaited<ReturnType<ReturnType<typeof setup>["deploy"]>>;

const remind = async ({ app }: Deployed, address: string): Promise<void> => {
  const { remind: scheduling } = app.commands as unknown as Record<
    string,
    (payload: object, options: { readonly delay: string }) => Promise<unknown>
  >;
  await scheduling?.({ customerId: "c-1", address }, { delay: "5000d" });
};

const whole: Shape = {
  fields: { address: "contact" },
  reminding: "default",
  appRetention: "3y",
};

const orderedAndForgotten = async (live: Deployed): Promise<void> => {
  await live.order();
  await live.pass(1);
  await live.forget("c-1");
};

// A ledger whose every entry says something else.
const telling = (store: Adapter, told: object): Adapter => ({
  ...store,
  createForgetLedger: async (args) => {
    const ledger = await store.createForgetLedger(args);
    const say = <Entry extends object>(entries: readonly Entry[]) =>
      entries.map((entry) => ({ ...entry, ...told }));
    return {
      ...ledger,
      read: async (reading) => say(await ledger.read(reading)),
      readLanded: async (reading) => say(await ledger.readLanded(reading)),
    };
  },
});

const KINDS: readonly [string, Shape][] = [
  ["the app's retention", whole],
  ["a category's retention", { fields: { address: "contact" }, reminding: "contact" }],
];

describe.each(KINDS)("what %s ended of someone who came back after the backup", (_, shape) => {
  // A command scheduled, a backup, an order, and the days of every retention.
  const backedUp = async (before: (live: Deployed) => Promise<void>, recorded = true) => {
    const ledger = memory();
    const { adapter, copy, deploy } = setup(ledger);
    const live = await deploy(adapter, shape);
    await before(live);
    await remind(live, "the reminder");
    if (recorded) await live.pass(1);
    const backup = copy();
    await live.order();
    await live.pass(400);
    await live.pass(800);
    expect(await live.exports("the reminder")).toBe(false);
    await live.app.stop();
    return { backup, deploy, ledger };
  };

  it("ends in the copy, where they are forgotten", async () => {
    const { backup, deploy } = await backedUp(orderedAndForgotten);
    const restored = await deploy(backup, shape);
    await restored.pass(1);
    expect(await restored.exports("the reminder")).toBe(false);
  });

  it("ends in the copy, which had not recorded yet that they were forgotten", async () => {
    const { backup, deploy } = await backedUp(orderedAndForgotten, false);
    const restored = await deploy(backup, shape);
    await restored.pass(1);
    expect(await restored.exports("the reminder")).toBe(false);
  });

  it("ends in the copy, where they were never active", async () => {
    const { backup, deploy } = await backedUp(async () => undefined);
    const restored = await deploy(backup, shape);
    await restored.pass(1);
    expect(await restored.exports("the reminder")).toBe(false);
  });

  it("stays in a copy where they came back too, before it read the ledger", async () => {
    const { backup, deploy, ledger } = await backedUp(orderedAndForgotten);
    const unaware = await deploy(backup, shape, unread(ledger));
    await unaware.order();
    await unaware.app.stop();
    const restored = await deploy(backup, shape);
    await restored.pass(1);
    expect(await restored.exports("the reminder")).toBe(true);
  });

  it("stays in a copy where they were never active, once another command was scheduled there", async () => {
    const { backup, deploy, ledger } = await backedUp(async () => undefined);
    const unaware = await deploy(backup, shape, unread(ledger));
    await remind(unaware, "given since");
    await unaware.app.stop();
    const restored = await deploy(backup, shape);
    await restored.pass(1);
    expect(await restored.exports("given since")).toBe(true);
  });

  it.each([
    ["never committed", { committed: false }],
    ["names no key", { fingerprints: undefined }],
  ] as const)(
    "stays in a copy, where they were never active, for an entry that %s",
    async (_, told) => {
      const { backup, deploy, ledger } = await backedUp(async () => undefined);
      const restored = await deploy(backup, shape, telling(ledger, told));
      await restored.pass(1);
      expect(await restored.exports("the reminder")).toBe(true);
    },
  );

  it("stays in a copy that restricts them", async () => {
    const { backup, deploy, ledger } = await backedUp(orderedAndForgotten);
    const unaware = await deploy(backup, shape, unread(ledger));
    await unaware.app.restrict("c-1", { ground: "accuracy-contested" });
    await unaware.app.stop();
    const restored = await deploy(backup, shape);
    await restored.pass(1);
    expect(await restored.exports("the reminder")).toBe(true);
  });
});

it.each([
  ["a key the retention's forgetting names", true],
  ["another key", false],
])("keeps in the copy what a command scheduled there since holds, under %s", async (_, named) => {
  const ledger = memory();
  const { adapter, copy, deploy } = setup(ledger);
  const live = await deploy(adapter, whole);
  await orderedAndForgotten(live);
  if (named) await remind(live, "the reminder");
  await live.pass(1);
  const backup = copy();
  await live.order();
  await live.pass(1200);
  await live.app.stop();
  const unaware = await deploy(backup, whole, unread(ledger));
  await remind(unaware, "given since");
  await unaware.app.stop();
  const restored = await deploy(backup, whole);
  await restored.pass(1);
  expect(await restored.exports("given since")).toBe(true);
});

it("ends in the copy what moved to another category before the app's retention ended it", async () => {
  const { adapter, copy, deploy } = setup();
  const before: Shape = { ...whole, reminding: "offers" };
  const first = await deploy(adapter, before);
  await orderedAndForgotten(first);
  await remind(first, "the reminder");
  await first.pass(1);
  const backup = copy();
  await first.app.stop();
  const live = await deploy(adapter, whole);
  await live.pass(1);
  await live.order();
  await live.pass(400);
  expect(await live.exports("the reminder")).toBe(true);
  await live.pass(800);
  expect(await live.exports("the reminder")).toBe(false);
  await live.app.stop();
  const restored = await deploy(backup, whole);
  await restored.pass(1);
  expect(await restored.exports("the reminder")).toBe(false);
});
