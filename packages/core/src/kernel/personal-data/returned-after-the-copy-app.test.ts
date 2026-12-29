import { describe, expect, it } from "vitest";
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

it("keeps in the copy what was given there under a key the retention's forgetting does not name", async () => {
  const ledger = memory();
  const { adapter, copy, deploy } = setup(ledger);
  const live = await deploy(adapter, whole);
  await orderedAndForgotten(live);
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
