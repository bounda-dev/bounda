import { describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { PERSONAL_DATA_FORGOTTEN_EVENT } from "../../modules/bounda-events.ts";
import { isSealed } from "./crypto.ts";
import {
  address,
  type Category,
  DAY,
  deployment,
  files,
  runningClock,
  type Shape,
  stoppingPast,
} from "./moves.test-support.ts";

// A value whose category's days had ended when the database accepted its field in a category that
// keeps it longer ends with them, at once, rather than starting the days of the new one; in the
// database and in a copy of it alike, whenever a walk comes.

const everywhere = (category: Category): Shape => ({
  fields: { email: "contact", address: category },
  reminding: category,
  noting: category,
});

// Where the address is in every event, process state, scheduled command and dead letter of c-1:
// its category, `gone` once no key opens it.
const holding = async (adapter: Adapter) => {
  const { eventStore, scheduler, deadLetterStore, personalKeys } = await adapter.createStorage();
  const keys = new Set((await personalKeys.list("c-1")).map(({ key }) => key.fingerprint));
  const placesOf = (stored: readonly unknown[]): readonly string[] =>
    stored.flatMap((each) => {
      const { address = null } = (each ?? {}) as { readonly address?: unknown };
      if (address === null || !isSealed(address)) return [];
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

const all = (place: string) => ({
  events: [place],
  states: [place],
  scheduled: [place],
  letters: [place],
});

// The categories the retention's forgettings of c-1 forgot.
const forgotten = async (adapter: Adapter): Promise<readonly string[]> =>
  (await (await adapter.createStorage()).eventStore.readAll({ afterPosition: 0, limit: 1000 }))
    .filter(
      ({ type, aggregateId, payload }) =>
        type === PERSONAL_DATA_FORGOTTEN_EVENT &&
        aggregateId === "c-1" &&
        (payload as { readonly reason?: string }).reason === "retention",
    )
    .flatMap(({ payload }) => (payload as { readonly categories: readonly string[] }).categories);

const timedOut = async (adapter: Adapter): Promise<boolean> =>
  (
    await (await adapter.createStorage()).eventStore.readAll({ afterPosition: 0, limit: 1000 })
  ).some(({ type }) => type === "ProcessTimedOut");

type Deployed = Awaited<ReturnType<ReturnType<typeof deployment>>>;

const remind = async ({ app }: Deployed, delay: string) => {
  const commands = app.commands as unknown as Record<
    string,
    (payload: object, options: object) => Promise<unknown>
  >;
  await commands.remind?.({ customerId: "c-1", address: "the addr" }, { delay });
};

describe("a move of a value past its days, on SQLite (node:sqlite)", () => {
  // The address of c-1 in an event, a process state, a dead letter and a scheduled command, all in
  // `receipts`, then a start, `stopped` days after the process timed out, the last activity of c-1,
  // of code that marks it in `archive`.
  const moved = async (stopped: number) => {
    const { adapter } = files();
    const clock = runningClock();
    const deploy = deployment(undefined, clock);
    let live = await deploy(adapter, everywhere("receipts"));
    await live.order();
    await remind(live, "1s");
    for (let tries = 0; (await holding(adapter)).letters.length === 0 && tries < 9; tries += 1) {
      await live.pass(1);
    }
    await remind(live, "9000d");
    await live.pass(0.01);
    for (let tries = 0; !(await timedOut(adapter)) && tries < 20; tries += 1) await live.pass(10);
    await live.app.stop();
    clock.set(new Date(clock.now().getTime() + stopped * DAY));
    live = await deploy(adapter, everywhere("archive"));
    await live.pass(0.01);
    return { adapter, live };
  };

  it("ends it everywhere once the move is accepted, and the retention ends its key", async () => {
    const { adapter } = await moved(400);
    // The forgetting of that key cancels the command and drops the letter, as any forgetting does
    // those that hold nothing of the person but what it forgot.
    expect(await holding(adapter)).toEqual({
      events: ["gone"],
      states: ["gone"],
      scheduled: [],
      letters: [],
    });
    expect(await forgotten(adapter)).toEqual(["receipts"]);
  });

  it("moves one whose days had not ended, as before", async () => {
    const { adapter, live } = await moved(0);
    expect(await holding(adapter)).toEqual(all("archive"));
    await live.pass(400);
    expect(await holding(adapter)).toEqual(all("archive"));
  });

  it("ends it though the retention ended another category of the person first", async () => {
    const { adapter } = files();
    const clock = runningClock();
    const deploy = deployment(undefined, clock);
    let live = await deploy(adapter, { fields: { email: "contact", address: "offers" } });
    await live.order();
    await live.app.stop();
    clock.set(new Date(clock.now().getTime() + 40 * DAY));
    live = await deploy(adapter, { fields: { email: "contact", address: "census" } });
    await live.pass(0.01);
    expect(await live.held()).toEqual({ email: null, address: null });
    expect(await live.exports("the address")).toBe(false);
  });

  it("moves it while its old category is restricted, as the retention ends nothing there", async () => {
    const { adapter } = files();
    const clock = runningClock();
    const deploy = deployment(undefined, clock);
    let live = await deploy(adapter, address("offers"));
    await live.order();
    await live.app.restrict("c-1", {
      ground: "accuracy-contested",
      categories: ["offers"] as never,
    });
    await live.app.stop();
    clock.set(new Date(clock.now().getTime() + 10 * DAY));
    live = await deploy(adapter, address("census"));
    await live.pass(0.01);
    expect(await live.held()).toEqual({ address: "census" });
  });

  it("ends the half past its days of a value an upcast makes of two stored apart, and moves the other", async () => {
    const { adapter } = files();
    const clock = runningClock();
    const deploy = deployment(undefined, clock);
    let live = await deploy(adapter, { fields: { email: "contact", address: "offers" } });
    await live.order();
    await live.app.stop();
    clock.set(new Date(clock.now().getTime() + 10 * DAY));
    live = await deploy(adapter, {
      fields: { address: "census" },
      upcast: ({ email, address: stored, ...rest }) => ({
        ...rest,
        address: `${String(email)}|${String(stored)}`,
      }),
    });
    await live.pass(0.01);
    expect(await live.exports("the email|null")).toBe(true);
  });

  it("ends it as a redaction of another field seals the event anew, before the walk gets there", async () => {
    const { adapter } = files();
    const clock = runningClock();
    const deploy = deployment(undefined, clock);
    let live = await deploy(adapter, { fields: { email: "contact", addr: "offers" } });
    await live.order();
    await live.pass(0.01);
    await live.app.stop();
    clock.set(new Date(clock.now().getTime() + 10 * DAY));
    // The redaction writes the event in its current shape, each value sealed where it goes.
    live = await deploy(adapter, {
      fields: { email: "contact", address: "census" },
      upcast: ({ addr, ...rest }) => ({ ...rest, address: addr }),
    });
    await live.redact("email");
    expect(await live.held()).toEqual({ email: null, address: null });
  });

  it("moves one whose move waited, as the old category kept it as long as the new one meanwhile", async () => {
    const { adapter } = files();
    const clock = runningClock();
    const deploy = deployment(undefined, clock);
    let live = await deploy(adapter, { ...address("receipts"), exempt: "receipts" });
    await live.order();
    await live.app.stop();
    // `census` keeps nothing past a forgetting on request, which `receipts` does: the move waits.
    live = await deploy(adapter, { ...address("census"), exempt: "receipts" });
    await live.pass(400);
    expect(await live.held()).toEqual({ address: "receipts" });
    await live.app.acceptPersonalDataChanges();
    await live.pass(0.01);
    expect(await live.held()).toEqual({ address: "census" });
  });

  it("ends what the law kept of a forgotten person past its days there, and moves it before", async () => {
    const run = async (stopped: number) => {
      const { adapter } = files();
      const clock = runningClock();
      const deploy = deployment(undefined, clock);
      let live = await deploy(adapter, { ...address("invoices"), exempt: "invoices" });
      await live.order();
      await live.forget("c-1");
      await live.pass(0.01);
      await live.app.stop();
      clock.set(new Date(clock.now().getTime() + stopped * DAY));
      live = await deploy(adapter, { ...address("archive"), exempt: "invoices" });
      await live.pass(0.01);
      return live.held();
    };
    expect(await run(7 * 366)).toEqual({ address: null });
    expect(await run(366)).toEqual({ address: "archive" });
  });
});

describe("a copy from before a move of a value past its days or not, on SQLite (node:sqlite)", () => {
  // The address of c-1 in `offers`, a copy taken `copiedAt` days after the order, and a start,
  // `stopped` days after that, of code that marks it in `census`, whose walk `late` holds off
  // until a start some days later. The copy is restored 30 days after with the same code: that
  // one, or the code that marks it in `next`, which the database started with first.
  const told = async ({
    copiedAt,
    stopped,
    late = false,
    next = "census",
  }: {
    readonly copiedAt: number;
    readonly stopped: number;
    readonly late?: boolean;
    readonly next?: Category;
  }) => {
    const { adapter, copy } = files();
    const clock = runningClock();
    const deploy = deployment(undefined, clock);
    let live = await deploy(adapter, address("offers"));
    await live.order();
    await live.pass(copiedAt);
    const before = copy();
    await live.app.stop();
    clock.set(new Date(clock.now().getTime() + stopped * DAY));
    if (late) {
      live = await deploy(stoppingPast(adapter, 0), address("census"));
      await live.pass(0.01);
      await live.app.stop();
      clock.set(new Date(clock.now().getTime() + 9 * DAY));
    }
    live = await deploy(adapter, address("census"));
    await live.pass(0.01);
    if (next !== "census") {
      await live.app.stop();
      live = await deploy(adapter, address(next));
      await live.pass(0.01);
    }
    await live.pass(30);
    const seen = async ({ held, exports }: Deployed) => ({
      held: await held(),
      read: await exports("the address"),
    });
    const ofLive = await seen(live);
    const asks = await live.asked();
    await live.app.stop();
    const restored = await deploy(before, address(next));
    await restored.pass(0.01);
    return { live: ofLive, copy: await seen(restored), asks, restored };
  };

  it("keeps in both what was within its days when the move was accepted, restored past them", async () => {
    const kept = { held: { address: "census" }, read: true };
    expect(await told({ copiedAt: 3, stopped: 0 })).toMatchObject({ live: kept, copy: kept });
  });

  it("ends in both what was past its days when the move was accepted", async () => {
    const ended = { held: { address: null }, read: false };
    expect(await told({ copiedAt: 3, stopped: 10 })).toMatchObject({ live: ended, copy: ended });
  });

  it("keeps in both what a walk reached only past its days, when the move was accepted within them", async () => {
    const kept = { held: { address: "census" }, read: true };
    expect(await told({ copiedAt: 0.01, stopped: 3, late: true })).toMatchObject({
      live: kept,
      copy: kept,
    });
  });

  // Its own move, judged by when the database accepted the one that took the values out of where
  // the copy holds them, not by when it accepted the copy's.
  it.each([
    { name: "keeps in both what the database moved within its days", after: 3, kept: true },
    { name: "ends in both what the database moved past them", after: 8, kept: false },
  ])("$name, started with code that moves the field on at once", async ({ after, kept }) => {
    const seen = async (on: "the database" | "the copy") => {
      const { adapter, copy } = files();
      const clock = runningClock();
      const deploy = deployment(undefined, clock);
      let live = await deploy(adapter, address("offers"));
      await live.order();
      await live.pass(0.01);
      const before = copy();
      await live.app.stop();
      clock.set(new Date(clock.now().getTime() + after * DAY));
      live = await deploy(adapter, address("census"));
      await live.pass(0.01);
      await live.app.stop();
      // Past the days of `offers` either way.
      clock.set(new Date(clock.now().getTime() + 5 * DAY));
      const next = await deploy(on === "the copy" ? before : adapter, address("archive"));
      await next.pass(0.01);
      return { held: (await next.held()).address, read: await next.exports("the address") };
    };
    const database = await seen("the database");
    expect(database).toEqual({ held: kept ? "archive" : null, read: kept });
    expect(await seen("the copy")).toEqual(database);
  });

  // The copy takes them where the walk of the database did, as the forget ledger tells, and judges
  // their days by when the database accepted that move, as that walk did.
  describe("started with code that moves the field on, which waits", () => {
    it("keeps in both what was within its days when the database accepted the move it walked", async () => {
      const kept = { held: { address: "census" }, read: true };
      const asks = ["census->contact"];
      for (const history of [
        { copiedAt: 3, stopped: 0 },
        { copiedAt: 0.01, stopped: 3, late: true },
      ]) {
        const { restored, ...both } = await told({ ...history, next: "contact" });
        expect(both).toEqual({ live: kept, copy: kept, asks });
        expect(await restored.asked()).toEqual(asks);
      }
    });

    it("ends in both what was past its days then, rather than keeping it where that walk went", async () => {
      const ended = { held: { address: null }, read: false };
      const { restored, ...both } = await told({ copiedAt: 3, stopped: 10, next: "contact" });
      expect(both).toEqual({ live: ended, copy: ended, asks: [] });
      await restored.pass(400);
      expect(await restored.held()).toEqual({ address: null });
      // A limit: the copy asked before its walk found them past their days, and asks of a move
      // nothing waits for until its next start.
      expect(await restored.asked()).toEqual(["census->contact"]);
      await restored.app.stop();
    });
  });
});

describe("a copy from before a walk took a value elsewhere and back, on SQLite (node:sqlite)", () => {
  // A limit: the copy holds the value where the field is again, so it judges it there, and keeps
  // longer what the database ended where its walk had taken it, never less.
  it("keeps what the database ended where that walk took it, though the field is back", async () => {
    const { adapter, copy } = files();
    const clock = runningClock();
    const deploy = deployment(undefined, clock);
    let live = await deploy(adapter, address("census"));
    await live.order();
    await live.pass(0.01);
    const before = copy();
    await live.app.stop();
    live = await deploy(adapter, address("contact"));
    await live.app.acceptPersonalDataChanges();
    await live.pass(0.01);
    expect(await live.held()).toEqual({ address: "contact" });
    await live.app.stop();
    clock.set(new Date(clock.now().getTime() + 400 * DAY));
    live = await deploy(adapter, address("census"));
    await live.pass(0.01);
    expect(await live.held()).toEqual({ address: null });
    await live.app.stop();
    const restored = await deploy(before, address("census"));
    await restored.pass(0.01);
    expect(await restored.held()).toEqual({ address: "census" });
  });
});
