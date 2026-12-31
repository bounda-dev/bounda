import { expect, it } from "vitest";
import { type Held, type Shape, setup } from "./moves.test-support.ts";

const TICK = 0.01;

type Deployed = Awaited<ReturnType<ReturnType<typeof setup>["deploy"]>>;
type Upcast = (held: Held) => Held;
// A deploy that changes the event once more, and what happens under it.
type Step = readonly [Shape["fields"], Upcast, ((live: Deployed) => Promise<unknown>)?];

const read = async ({ app }: Deployed) =>
  (await app.exportPersonalData("c-1")).events.find(({ type }) => type === "Ordered")?.data;

const same: Upcast = (held) => ({ ...held });

const HISTORIES: readonly (readonly [string, Shape["fields"], readonly Step[]])[] = [
  [
    "a redaction made after a forgetting",
    { a: "contact" },
    [
      [
        { a: "census" },
        same,
        async (live) => {
          await live.forget("c-1", "contact");
          await live.redact("a");
        },
      ],
      [{ a: "census" }, same],
    ],
  ],
  [
    "what a forgetting ended of a field whose name another took since",
    { a: "contact", c: "books" },
    [
      [
        { a: "contact", c: "books", d: "invoices" },
        ({ a, c }) => ({ a, c, d: c }),
        (live) => live.forget("c-1"),
      ],
      [{ a: "contact", c: "books", d: "invoices" }, ({ a, c, d }) => ({ a: c, c: a, d })],
    ],
  ],
  [
    "the same of a field that was never split",
    { a: "contact", b: "offers" },
    [
      [{ a: "contact", b: "receipts" }, same, (live) => live.forget("c-1", "contact")],
      [{ a: "contact", b: "receipts" }, ({ a, b }) => ({ a: b, b: a })],
    ],
  ],
  [
    "what the retention ended of a field that takes the name of one kept",
    { a: "offers", c: "invoices" },
    [
      [{ c: "invoices", d: "offers" }, ({ a, c }) => ({ c, d: a }), (live) => live.pass(200)],
      [{ c: "invoices", d: "census" }, ({ c, d }) => ({ c: d, d: c })],
    ],
  ],
  [
    "what the law keeps of a field split in both, once the operator accepts",
    { a: "contact", e: "books" },
    [
      [
        { a: "contact", b: "books", e: "books" },
        (held) => ({ ...held, b: held.a }),
        (live) => live.forget("c-1"),
      ],
      [
        { a: "contact", b: "contact", c: "books", e: "contact" },
        (held) => ({ ...held, c: held.b }),
        (live) => live.app.acceptPersonalDataChanges(),
      ],
    ],
  ],
  [
    "a field joined from two that ended",
    { a: "contact", b: "contact" },
    [
      [
        { a: "contact", b: "contact", c: "archive" },
        ({ a, b }) => ({ a: b, b: a, c: b }),
        (live) => live.pass(31),
      ],
      [
        { a: "contact", b: "contact", e: "receipts" },
        ({ a, b, c }) => ({ a, b, e: b === null || c === null ? null : `${b}+${c}` }),
      ],
    ],
  ],
];

it.each(HISTORIES)(
  "ends in a copy from before two deploys that changed its event as in its database: %s",
  async (_what, first, steps) => {
    const { adapter, copy, deploy } = setup();
    let shape: Shape = { fields: first };
    let live = await deploy(adapter, shape);
    await live.order();
    await live.pass(TICK);
    const backup = copy();
    for (const [index, [fields, , act]] of steps.entries()) {
      await live.app.stop();
      shape = { fields, upcast: steps.slice(0, index + 1).map(([, upcast]) => upcast) };
      live = await deploy(adapter, shape);
      await live.pass(TICK);
      await act?.(live);
      await live.pass(TICK);
    }
    const database = await read(live);
    await live.app.stop();
    const restored = await deploy(backup, shape);
    await restored.pass(TICK);
    await restored.pass(TICK);
    expect(await read(restored)).toEqual(database);
  },
);

it("keeps in a copy what waits for the operator, though its event changed again after a forgetting", async () => {
  const { adapter, copy, deploy } = setup();
  const first = await deploy(adapter, { fields: { a: "books", b: "books" } });
  await first.order();
  await first.pass(TICK);
  await first.app.stop();
  const renamed: Upcast = ({ a, b }) => ({ a, d: b });
  const second = await deploy(adapter, { fields: { a: "books", d: "contact" }, upcast: renamed });
  await second.pass(TICK);
  const backup = copy();
  await second.forget("c-1");
  await second.pass(TICK);
  await second.app.stop();
  const last: Shape = {
    fields: { a: "books", d: "contact", f: "contact" },
    upcast: [renamed, (held) => ({ ...held, f: held.a })],
  };
  const live = await deploy(adapter, last);
  await live.pass(TICK);
  const kept = { a: "the a", d: "the b", f: "the a" };
  expect(await read(live)).toEqual(kept);
  await live.app.stop();
  const restored = await deploy(backup, last);
  await restored.pass(TICK);
  expect(await read(restored)).toEqual(kept);
});

it("ends in a copy both halves the retention ended before the person was restricted", async () => {
  const { adapter, copy, deploy } = setup();
  const first = await deploy(adapter, { fields: { a: "receipts", e: "archive" } });
  await first.order();
  await first.pass(TICK);
  const backup = copy();
  await first.app.stop();
  const split: Shape = {
    fields: { a: "receipts", e: "receipts", b: "contact" },
    upcast: (held) => ({ ...held, b: held.a }),
  };
  const live = await deploy(adapter, split);
  await live.pass(TICK);
  await live.pass(366);
  await live.pass(TICK);
  await live.app.restrict("c-1", { ground: "legal-claims" });
  await live.pass(TICK);
  const ended = { a: null, e: "the e", b: null };
  expect(await read(live)).toEqual(ended);
  await live.app.stop();
  const restored = await deploy(backup, split);
  await restored.pass(TICK);
  await restored.pass(TICK);
  expect(await read(restored)).toEqual(ended);
});

it("keeps in a copy the half the law keeps of what the retention ended since", async () => {
  const { adapter, copy, deploy } = setup();
  const first = await deploy(adapter, { fields: { a: "offers" } });
  await first.order();
  await first.pass(TICK);
  await first.app.stop();
  const once: Upcast = (held) => ({ ...held, b: held.a });
  const second = await deploy(adapter, { fields: { a: "contact", b: "contact" }, upcast: once });
  await second.pass(TICK);
  await second.forget("c-1", "offers");
  await second.pass(TICK);
  const backup = copy();
  await second.app.stop();
  const last: Shape = {
    fields: { a: "contact", b: "contact", c: "invoices" },
    upcast: [once, (held) => ({ ...held, c: held.a })],
  };
  const live = await deploy(adapter, last);
  await live.pass(TICK);
  await live.pass(31);
  const kept = { a: null, b: null, c: "the a" };
  expect(await read(live)).toEqual(kept);
  await live.app.stop();
  const restored = await deploy(backup, last);
  await restored.pass(TICK);
  await restored.pass(TICK);
  expect(await read(restored)).toEqual(kept);
});
