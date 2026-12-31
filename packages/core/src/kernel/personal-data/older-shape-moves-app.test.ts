import { describe, expect, it } from "vitest";
import { type Category, type Held, type Shape, setup } from "./moves.test-support.ts";
import { waitsRowOf } from "./redaction-waits.ts";

const TICK = 0.01;

type Deployed = Awaited<ReturnType<ReturnType<typeof setup>["deploy"]>>;

const read = async ({ app }: Deployed) =>
  (await app.exportPersonalData("c-1")).events.find(({ type }) => type === "Ordered")?.data;

describe("an event with a field made of values kept apart, which a forgetting finds in an older shape", () => {
  // The address, once more as `billing`, and once more in a label with a number.
  const joining = ({ vat, ...rest }: Held): Held => ({
    ...rest,
    billing: rest.address,
    label: `${rest.address}, ${vat}`,
  });
  const opened = async (
    first: { readonly address: Category; readonly vat: Category },
    next: { readonly address: Category; readonly billing: Category; readonly label: Category },
  ) => {
    const { adapter, deploy } = setup();
    const before = await deploy(adapter, { fields: first });
    await before.order();
    await before.pass(TICK);
    await before.app.stop();
    const live = await deploy(adapter, { fields: next, upcast: joining });
    return {
      live,
      change: async (billing: Category) => {
        await live.app.stop();
        return deploy(adapter, { fields: { ...next, billing }, upcast: joining });
      },
    };
  };

  it("keeps what another field gives past two forgettings, the first of which ended its own", async () => {
    const { live } = await opened(
      { address: "contact", vat: "census" },
      { address: "contact", billing: "invoices", label: "contact" },
    );
    await live.forget("c-1", "contact");
    await live.forget("c-1", "invoices");
    expect(await read(live)).toMatchObject({ billing: "the address" });
    await live.pass(TICK);
    await live.app.acceptPersonalDataChanges();
    await live.pass(TICK);
    expect(await read(live)).toEqual({ address: null, billing: "the address", label: null });
  });

  it("waits for nobody where only a new field keeps it for less", async () => {
    const { live } = await opened(
      { address: "invoices", vat: "contact" },
      { address: "invoices", billing: "contact", label: "contact" },
    );
    await live.forget("c-1", "invoices");
    await live.pass(TICK);
    expect(await live.asked()).toEqual([]);
    expect(await live.held()).toEqual({ address: "invoices", billing: null, label: null });
  });

  it("leaves the category a forgetting put it in, once the move it waited with is accepted", async () => {
    const { live } = await opened(
      { address: "receipts", vat: "archive" },
      { address: "receipts", billing: "invoices", label: "offers" },
    );
    await live.forget("c-1");
    await live.pass(400);
    expect(await live.asked()).toEqual(["archive->invoices", "archive->offers"]);
    await live.app.acceptPersonalDataChanges();
    await live.pass(TICK);
    expect(await live.held()).toEqual({ address: null, billing: "invoices", label: null });
  });

  it("ends what a forgetting kept of a field that moves after it to where nothing is", async () => {
    const { live, change } = await opened(
      { address: "invoices", vat: "offers" },
      { address: "invoices", billing: "archive", label: "census" },
    );
    await live.forget("c-1", "archive");
    const next = await change("contact");
    await next.app.acceptPersonalDataChanges();
    await next.pass(TICK);
    expect(await read(next)).toMatchObject({ address: "the address", billing: null });
  });
});

it("asks of a value the code before the deploy still wrote, which stays through the next walk", async () => {
  const { adapter, deploy } = setup();
  const before: Shape = { fields: { address: "receipts" } };
  const next: Shape = {
    fields: { address: "contact" },
    upcast: (held) => ({ ...held }),
  };
  const previous = await deploy(adapter, before);
  const live = await deploy(adapter, next);
  await live.app.acceptPersonalDataChanges();
  await previous.order();
  await previous.app.stop();
  await live.pass(1);
  expect(await live.asked()).toEqual(["receipts->contact"]);
  await live.app.stop();
  // Which walks every event again.
  const again = await deploy(adapter, {
    fields: { ...next.fields, note: "contact" },
    upcast: [(held) => ({ ...held }), (held) => ({ ...held, note: "a note" })],
  });
  await again.pass(TICK);
  expect(await again.held()).toMatchObject({ address: "receipts" });
  await again.pass(31);
  expect(await again.exports("the address")).toBe(true);
});

it("moves what an event its upcasts throw on holds, once its move is accepted", async () => {
  const { adapter, deploy } = setup();
  const first = await deploy(adapter, { fields: { email: "books" } });
  await first.order();
  await first.app.stop();
  const live = await deploy(adapter, {
    fields: { email: "contact" },
    upcast: () => {
      throw new Error("no such email");
    },
  });
  await live.app.acceptPersonalDataChanges();
  await live.pass(TICK);
  expect(await live.held()).toEqual({ email: "contact" });
});

it("forgets in a dead letter what was asked before its command failed, once its field is marked", async () => {
  const { adapter, deploy } = setup();
  const reminding = (address: Category | null): Shape => ({
    fields: { email: "contact" },
    remindingOf: { fields: { address } },
  });
  const unmarked = await deploy(adapter, reminding(null));
  await unmarked.order();
  const { remindOf } = unmarked.app.commands as unknown as Readonly<
    Record<string, (payload: object, options: object) => Promise<unknown>>
  >;
  await remindOf?.({ customerId: "c-1", address: "the address" }, { delay: "2d" });
  await unmarked.pass(1);
  await unmarked.app.forget("c-1");
  // They come back, and hold a key again.
  await unmarked.order();
  for (let tried = 0; tried < 8; tried += 1) await unmarked.pass(1);
  await unmarked.app.stop();
  const live = await deploy(adapter, reminding("contact"));
  await live.pass(TICK);
  const { deadLetterStore } = await adapter.createStorage();
  expect(await deadLetterStore.listByPerson({ person: "c-1" })).toHaveLength(1);
  expect(await live.exports("the address")).toBe(false);
});

it("leaves in its shape an event a redaction that waits names its fields in, whoever is forgotten", async () => {
  const { adapter, deploy } = setup();
  const first = await deploy(adapter, { fields: { address: "contact" } });
  await first.order();
  await first.pass(TICK);
  await first.app.stop();
  const { checkpointStore } = await adapter.createStorage();
  const live = await deploy(adapter, {
    fields: { street: "invoices" },
    upcast: ({ address }) => ({ street: address }),
  });
  const { id, position, timestamp } = await live.ordered();
  const row = waitsRowOf({ eventId: "redaction", forgottenAt: timestamp }, id);
  await checkpointStore.compareAndSet(row, 0, position);
  await live.forget("c-1", "contact");
  expect((await live.ordered()).metadata.schemaVersion).toBe(1);
  expect(await live.held()).toEqual({ address: "invoices" });
});

it("gives in a restored copy what an upcast adds of its own, as its database does", async () => {
  const { adapter, copy, deploy } = setup();
  const first = await deploy(adapter, { fields: { address: "contact" } });
  await first.order();
  await first.pass(TICK);
  const before = copy();
  await first.app.stop();
  const next: Shape = {
    fields: { street: "invoices", country: "books" },
    upcast: ({ address }) => ({ street: address, country: "unknown" }),
  };
  const live = await deploy(adapter, next);
  await live.pass(TICK);
  await live.forget("c-1", "contact");
  const given = { street: "the address", country: "unknown" };
  expect(await read(live)).toEqual(given);
  await live.app.stop();
  const restored = await deploy(before, next);
  await restored.pass(TICK);
  expect(await read(restored)).toEqual(given);
});
