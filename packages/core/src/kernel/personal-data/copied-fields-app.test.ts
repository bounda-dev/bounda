import { describe, expect, it } from "vitest";
import type { StoredEvent } from "../../contracts/event.ts";
import { BACKFILL_LEASE_MS } from "./backfill.ts";
import { DAY, type Held, type Shape, setup } from "./moves.test-support.ts";
import { waitsRowOf } from "./redaction-waits.ts";

// A copy from before an upcast split a field, restored: the walk that brings each value to where
// its database had it takes the events apart as the database did.

const whole: Shape = { fields: { address: "invoices" } };
const split: Shape = {
  fields: { address: "invoices", billing: "books" },
  upcast: (held) => ({ ...held, billing: held.address }),
};

const versionOf = ({ metadata }: StoredEvent): number => metadata.schemaVersion ?? 1;

const restored = async (from: Shape = whole, to: Shape = split) => {
  const world = setup();
  const first = await world.deploy(world.adapter, from);
  await first.order();
  await first.pass(0.01);
  const copy = world.copy();
  await first.app.stop();
  const live = await world.deploy(world.adapter, to);
  await live.pass(0.01);
  return { ...world, copied: copy, live };
};

describe("a copy from before a field was split, on SQLite (node:sqlite)", () => {
  it("writes no event in the shape of the new code while an instance of the code before runs", async () => {
    const { copied, live, deploy } = await restored();
    await live.app.stop();
    const before = await deploy(copied, whole);
    await before.pass(0);
    const after = await deploy(copied, split);
    await after.pass(0);
    expect(versionOf(await after.ordered())).toBe(1);
    expect(await before.exports("the address")).toBe(true);
    await before.app.stop();
    await after.pass((2 * BACKFILL_LEASE_MS) / DAY);
    expect(versionOf(await after.ordered())).toBe(2);
    expect(await after.held()).toEqual({ address: "invoices", billing: "books" });
  });

  it("leaves in its shape an event a redaction that waits names its fields in", async () => {
    const { copied, live, deploy } = await restored();
    await live.app.stop();
    const { checkpointStore, eventStore } = await copied.createStorage();
    const [ordered] = await eventStore.readAll({ afterPosition: 0, limit: 1 });
    const { id, position, timestamp } = ordered as StoredEvent;
    const row = waitsRowOf({ eventId: "redaction", forgottenAt: timestamp }, id);
    await checkpointStore.compareAndSet(row, 0, position);
    const after = await deploy(copied, split);
    await after.pass(0);
    expect(versionOf(await after.ordered())).toBe(1);
  });

  it("goes on past an event its upcasts throw on", async () => {
    const moved: Shape = { ...split, fields: { address: "books", billing: "books" } };
    const throwing: Shape = {
      ...moved,
      upcast: (held: Held) => {
        if (held.address === "the address") throw new Error("no address is read so");
        return { ...held, billing: held.address };
      },
    };
    const { copied, live, deploy } = await restored(whole, moved);
    await live.app.stop();
    const after = await deploy(copied, throwing);
    await after.pass(0.01);
    expect(versionOf(await after.ordered())).toBe(1);
    expect((await after.app.getLag()).personalDataBackfill).toMatchObject({ position: 1 });
  });
});
