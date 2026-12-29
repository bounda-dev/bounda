import { describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import type { ForgetLedgerEntry } from "../../adapter/storage/forget-ledger.ts";
import { memory } from "../../memory/index.ts";
import type { PersonalDataRedactedPayload } from "../../modules/bounda-events.ts";
import { checkedString, createRecordingLogger } from "../test-support.ts";
import { type deployment, type Held, ordersOf, type Shape, setup } from "./moves.test-support.ts";
import { DEFAULT_TENANT } from "./tenant-keys.ts";

// What a copy restored from before several redactions of the same events does with them, once the
// code gives those events another shape: the first to write one in it would leave the others the
// names of a shape it no longer has.

type Deployed = Awaited<ReturnType<ReturnType<typeof deployment>>>;

// Of each order of c-1, by its turn, the fields a redaction names.
type Asked = Readonly<Record<number, readonly string[]>>;

const ordersIn = async (adapter: Adapter) =>
  (
    await (await adapter.createStorage()).eventStore.readAll({ afterPosition: 0, limit: 100 })
  ).filter(({ type }) => type === "Ordered");

// The id of the redaction, `null` where it found nothing left to seal.
const redact = async (
  adapter: Adapter,
  { app }: Deployed,
  asked: Asked,
): Promise<string | null> => {
  const orders = await ordersIn(adapter);
  const { eventIds } = await app.redact("c-1", {
    events: Object.entries(asked).map(([turn, fields]) => {
      const order = orders[Number(turn)];
      if (order === undefined) throw new Error(`no order ${turn}`);
      const { id, aggregateType, aggregateId, type } = order;
      return { id, aggregateType, aggregateId, type, fields };
    }) as never,
  });
  return eventIds[0] ?? null;
};

const redactionsIn = async (adapter: Adapter) =>
  (await (await adapter.createStorage()).eventStore.readAll({ afterPosition: 0, limit: 100 }))
    .filter(({ type }) => type === "PersonalDataRedacted")
    .map(({ id, payload }) => ({
      id,
      events: (payload as PersonalDataRedactedPayload).events,
      recipients: (payload as PersonalDataRedactedPayload).recipients,
    }));

const redactedIn = async (adapter: Adapter): Promise<readonly string[]> =>
  (await redactionsIn(adapter)).map(({ id }) => id);

const read = async ({ app }: Deployed): Promise<readonly unknown[]> =>
  (await app.exportPersonalData("c-1")).events
    .filter(({ type }) => type === "Ordered")
    .map(({ data }) => data);

// The database and a copy from before the redactions, which `then` asks, each once `now` runs on it.
const both = async (then: Shape, asked: readonly Asked[], now: Shape, orders = 1) => {
  const { adapter, copy, deploy } = setup();
  const first = await deploy(adapter, then);
  for (let order = 0; order < orders; order += 1) await first.order();
  await first.pass(0.01);
  const before = copy();
  const ids: string[] = [];
  for (const one of asked) {
    const id = await redact(adapter, first, one);
    if (id !== null) ids.push(id);
    await first.pass(0.01);
  }
  await first.app.stop();
  const live = await deploy(adapter, now);
  await live.pass(0.01);
  const expected = await read(live);
  await live.app.stop();
  return { before, deploy, ids, expected, held: await ordersOf(adapter) };
};

const restored = async (...args: Parameters<typeof both>) => {
  const { before, deploy, ids, expected, held } = await both(...args);
  const back = await deploy(before, args[2]);
  await back.pass(0.01);
  // Under a key of theirs or none, as what a field reads may hide what it holds.
  expect(await ordersOf(before)).toEqual(held);
  return { back, before, ids, expected, held, copy: await read(back) };
};

const named: Shape = { fields: { address: "invoices", email: "invoices" } };
const renamed: Shape = {
  fields: { street: "invoices", mail: "invoices" },
  upcast: ({ address: street, email: mail }) => ({ street, mail }),
};

// A name of two parts since, beside an email renamed.
const parts: Shape = { fields: { first: "invoices", last: "invoices", email: "invoices" } };
const joined: Shape = {
  fields: { full: "invoices", mail: "invoices" },
  upcast: ({ first, last, email }: Held) => ({
    full: [first, last].filter((part) => part !== null).join(" "),
    mail: email,
  }),
};

describe("several redactions of one event, restored under code that gives it another shape, on SQLite (node:sqlite)", () => {
  it.each([
    [["address"], ["email"]],
    [["email"], ["address"]],
  ])("seals what each named: %s, then %s", async (one, other) => {
    const { back, before, ids, copy, expected } = await restored(
      named,
      [{ 0: one }, { 0: other }],
      renamed,
    );
    expect(expected).toEqual([{ street: null, mail: null }]);
    expect(copy).toEqual(expected);
    expect([...(await redactedIn(before))].sort()).toEqual([...ids].sort());
    expect(await back.app.status()).toMatchObject({
      restoresFound: 1,
      forgetLedger: { waiting: 0, blocked: 0 },
    });
  });

  it.each([
    [["first"], ["email"]],
    [["email"], ["first"]],
  ])(
    "seals what each named, where a field of now is made of one of them and another: %s, then %s",
    async (one, other) => {
      const { copy, expected, held } = await restored(parts, [{ 0: one }, { 0: other }], joined);
      expect(held).toEqual([["gone", "gone"]]);
      expect(copy).toEqual(expected);
    },
  );

  it("seals what each named across events that others share", async () => {
    const { copy, expected } = await restored(
      named,
      [{ 0: ["address"] }, { 0: ["email"], 1: ["address"] }, { 1: ["email"], 2: ["address"] }],
      renamed,
      3,
    );
    expect(expected).toEqual([
      { street: null, mail: null },
      { street: null, mail: null },
      { street: null, mail: "the email" },
    ]);
    expect(copy).toEqual(expected);
  });

  it("names on each what it sealed, in the shape its event was left in", async () => {
    const { before } = await restored(named, [{ 0: ["address"] }, { 0: ["email"] }], renamed);
    expect((await redactionsIn(before)).map(({ events }) => events)).toMatchObject([
      [
        {
          fields: ["address"],
          schemaVersion: 1,
          current: { fields: ["street"], schemaVersion: 2 },
        },
      ],
      // The last one to apply leaves none to name it as it was.
      [{ fields: ["mail"], schemaVersion: 2 }],
    ]);
  });

  it("seals what each named where the upcast reads neither once it is gone, written in the shape it has now", async () => {
    const { adapter, copy, deploy, stopped } = setup();
    const first = await deploy(adapter, named);
    await first.order();
    const before = copy();
    await redact(adapter, first, { 0: ["address"] });
    await redact(adapter, first, { 0: ["email"] });
    await first.app.stop();
    // Past the lease of the instance the copy was taken of, which may read only the old shape.
    stopped(1);
    const back = await deploy(before, {
      ...renamed,
      upcast: ({ address: street, email: mail }) => ({
        street: checkedString(street).trim(),
        mail: checkedString(mail).trim(),
      }),
    });
    expect(await read(back)).toEqual([{ street: null, mail: null }]);
    expect((await back.app.status()).forgetLedger).toMatchObject({ waiting: 0, blocked: 0 });
    expect((await redactionsIn(before)).map(({ events }) => events)).toMatchObject([
      [{ fields: ["street"], schemaVersion: 2 }],
      [{ fields: ["mail"], schemaVersion: 2 }],
    ]);
  });

  it("seals what each named though the process dies once the first is sealed", async () => {
    const { before, deploy, ids, expected } = await both(
      named,
      [{ 0: ["address"] }, { 0: ["email"] }],
      renamed,
    );
    const cut = await deploy(dyingOnceSealed(before), renamed).catch(() => null);
    await cut?.app.stop();
    expect(await redactedIn(before)).toEqual(ids.slice(0, 1));
    const back = await deploy(before, renamed);
    await back.pass(0.01);
    expect(await redactedIn(before)).toEqual(ids);
    expect(await read(back)).toEqual(expected);
  });

  it("commits in one those that cannot be applied in the shape the event is stored in, as a process that dies after it leaves none", async () => {
    const { before, deploy, redactions } = await unreadableOnceGone([["address"], ["email"]]);
    const cut = await deploy(dyingOnceSealed(before), checkedRename).catch(() => null);
    await cut?.app.stop();
    expect([...(await redactedIn(before))].sort()).toEqual([...redactions].sort());
  });

  it("counts each of those that commit in one, and finds the restore once", async () => {
    const { before, deploy, logged } = await unreadableOnceGone([["address"], ["email"]]);
    const back = await deploy(before, bothChecked);
    expect(
      logged.filter(({ message }) => message.startsWith("committed again forgettings")),
    ).toMatchObject([{ fields: { forgotten: 2, intentions: 0 } }]);
    expect((await back.app.status()).restoresFound).toBe(1);
  });

  it("counts none as blocked where one seals all another named, and commits each", async () => {
    const { before, deploy, redactions } = await unreadableOnceGone([["first"], ["last"]], parts);
    const back = await deploy(before, {
      ...joined,
      upcast: ({ first, last, email }: Held) => ({
        full: `${checkedString(first)} ${checkedString(last)}`,
        mail: email,
      }),
    });
    expect(await read(back)).toEqual([{ full: null, mail: "the email" }]);
    expect(await redactionsIn(before)).toMatchObject(
      redactions.map((id) => ({ id, events: [{ fields: ["full"], schemaVersion: 2 }] })),
    );
    await back.pass(1);
    expect((await back.app.status()).forgetLedger).toMatchObject({ waiting: 0, blocked: 0 });
  });

  it.each([
    ["in the shape it is stored in", () => named],
    ["in the shape it has now", () => bothChecked],
  ])(
    "tells whoever was given a value between them that it was corrected, sealed %s",
    async (_, now) => {
      const { before, deploy } = await unreadableOnceGone([["address"], ["email"]], named, true);
      const back = await deploy(before, now());
      await back.pass(0.01);
      const [, last] = await redactionsIn(before);
      expect(last?.recipients).toMatchObject([{ port: "customer.mailer" }]);
    },
  );

  it.each([[[["email"], ["address"]]], [[["address"], ["email"]]]])(
    "commits each of %j where no schema declares what one of them named any more",
    async (asked) => {
      const { before, deploy, redactions } = await unreadableOnceGone(asked);
      const back = await deploy(before, {
        fields: { mail: "invoices" },
        upcast: ({ address, email }: Held) => ({
          street: checkedString(address).trim(),
          mail: checkedString(email).trim(),
        }),
      });
      expect((await redactionsIn(before)).map(({ id }) => id)).toEqual(redactions);
      await back.pass(0.01);
      expect(await read(back)).toMatchObject([{ mail: null }]);
      expect((await back.app.status()).forgetLedger).toMatchObject({ waiting: 0, blocked: 0 });
    },
  );

  it("seals what one named that the shape of now leaves unmarked, though another writes the event in it first", async () => {
    const { before, deploy } = await unreadableOnceGone([["email"], ["last"]], parts);
    const back = await deploy(before, {
      fields: { full: null, mail: "invoices" },
      upcast: ({ first, last, email }: Held) => ({
        full: `${checkedString(first)} ${checkedString(last)}`,
        mail: checkedString(email).trim(),
      }),
    });
    await back.pass(0.01);
    expect(await ordersOf(before)).toEqual([["gone", "gone"]]);
    expect((await back.app.status()).forgetLedger).toMatchObject({ waiting: 0, blocked: 0 });
  });

  it("tells, applied by hand, whoever was given a value between them that it was corrected", async () => {
    const { before, deploy, entries } = await unreadableOnceGone(
      [["address"], ["email"]],
      named,
      true,
    );
    const back = await deploy(before, bothChecked, memory());
    expect((await back.app.applyAgain(entries)).map(({ outcome }) => outcome)).toEqual([
      "applied",
      "applied",
      "applied",
    ]);
    const redactions = await redactionsIn(before);
    expect(redactions).toHaveLength(2);
    expect(redactions[1]?.recipients).toMatchObject([{ port: "customer.mailer" }]);
  });

  it("applies by hand one the stored shape can give up, though the one listed before it waits for the previous code to stop", async () => {
    const { before, deploy, entries } = await unreadableOnceGone([["address"], ["email"]]);
    // Runs still, and reads only the shape of then.
    await deploy(before, named, memory());
    const back = await deploy(before, checkedRename, memory());
    expect((await back.app.applyAgain(entries)).map(({ outcome }) => outcome)).toEqual([
      "reconciled",
      "applied",
    ]);
    expect(await ordersOf(before)).toEqual([["invoices", "gone"]]);
  });

  it("finds nothing left for one that names what another commits with it seals, by hand or not, and counts it neither as waiting nor as blocked", async () => {
    const { before, other, deploy, entries } = await unreadableOnceGone([["address"], ["email"]]);
    const [address, email] = entries;
    if (address === undefined || email === undefined) throw new Error("no redactions");
    const asked = [
      address,
      email,
      {
        ...email,
        eventId: "again",
        forgottenAt: new Date(Date.parse(email.forgottenAt) + 1000).toISOString(),
      },
    ];
    const ledger = memory();
    await (await ledger.createForgetLedger({ tenant: DEFAULT_TENANT })).append(asked);
    const byHand = await deploy(other, checkedRename, memory());
    expect((await byHand.app.applyAgain(asked)).map(({ outcome }) => outcome)).toEqual([
      "applied",
      "applied",
      "inapplicable",
    ]);
    const back = await deploy(before, checkedRename, ledger);
    for (const { app, pass } of [byHand, back]) {
      await pass(1);
      expect((await app.status()).forgetLedger).toMatchObject({ waiting: 0, blocked: 0 });
    }
    expect(await ordersOf(before)).toEqual([["gone", "gone"]]);
  });

  it("leaves an event as it is stored for one this code cannot read whole", async () => {
    const { before, deploy, entries } = await unreadableOnceGone([["address"], ["email"]]);
    const [address, email] = entries;
    if (address === undefined || email === undefined) throw new Error("no redactions");
    const ledger = memory();
    await (await ledger.createForgetLedger({ tenant: DEFAULT_TENANT })).append([
      address,
      { ...email, sinceThen: true } as ForgetLedgerEntry,
    ]);
    const back = await deploy(before, checkedRename, ledger);
    expect((await back.app.status()).forgetLedger).toMatchObject({ waiting: 2, blocked: 0 });
    expect((await ordersIn(before))[0]?.metadata.schemaVersion).toBe(1);
  });

  it("seals what each named where the copy holds it in the clear, from before the code marked it", async () => {
    const { adapter, copy, deploy, stopped } = setup();
    const first = await deploy(adapter, {
      fields: { address: null, email: null, phone: "invoices" },
    });
    await first.order();
    await first.app.stop();
    const before = copy();
    const marked = await deploy(adapter, { fields: { ...named.fields, phone: "invoices" } });
    await marked.pass(1);
    for (const field of ["address", "email"]) {
      expect(await redact(adapter, marked, { 0: [field] })).not.toBeNull();
    }
    await marked.app.stop();
    stopped(1);
    const back = await deploy(before, {
      fields: { ...renamed.fields, phone: "invoices" },
      upcast: ({ address: street, email: mail, phone }: Held) => ({ street, mail, phone }),
    });
    await back.pass(1);
    expect(await ordersOf(before)).toEqual([["gone", "gone", "invoices"]]);
    expect((await back.app.status()).forgetLedger).toMatchObject({ waiting: 0, blocked: 0 });
  });

  it("commits one of a field no schema declares any more, which the copy holds in the clear from before the code marked it", async () => {
    const { adapter, copy, deploy, stopped } = setup();
    const first = await deploy(adapter, { fields: { address: null, email: null } });
    await first.order();
    await first.app.stop();
    const before = copy();
    const marked = await deploy(adapter, named);
    await marked.pass(1);
    const id = await redact(adapter, marked, { 0: ["address"] });
    await marked.app.stop();
    stopped(1);
    const back = await deploy(before, {
      fields: { mail: "invoices" },
      upcast: ({ email: mail, ...rest }: Held) => ({ ...rest, mail }) as never,
    });
    await back.pass(1);
    expect(await redactedIn(before)).toEqual([id]);
    expect(JSON.stringify(await ordersIn(before))).not.toContain("the address");
    expect(await read(back)).toMatchObject([{ mail: "the email" }]);
  });

  it("seals what each named where the stored shape gives up either of two alone and never both", async () => {
    const { before, deploy } = await unreadableOnceGone([["email"], ["first"], ["last"]], parts);
    const back = await deploy(before, {
      ...joined,
      upcast: ({ first, last, email }: Held) => {
        const names = [first, last].filter((part) => part !== null).join(" ");
        return { full: checkedString(names), mail: checkedString(email).trim() };
      },
    });
    await back.pass(0.01);
    expect(await ordersOf(before)).toEqual([["gone", "gone"]]);
    expect((await back.app.status()).forgetLedger).toMatchObject({ waiting: 0, blocked: 0 });
  });

  it("seals, once newer code runs, what one that waited named, though a forgetting a law keeps it through was applied meanwhile", async () => {
    const kept = { exempt: "invoices" } as const;
    const { before, deploy } = await waitingForNewer(undefined, undefined, true);
    const back = await deploy(before, { ...checkedRename, ...kept });
    await back.pass(0.01);
    expect((await back.app.status()).forgetLedger).toMatchObject({ waiting: 2, blocked: 0 });
    await back.app.stop();
    const last = await deploy(before, { ...checkedNewest, ...kept });
    await last.pass(0.01);
    expect(await ordersOf(before)).toEqual([
      ["gone", "gone"],
      ["invoices, kept", "gone"],
    ]);
    expect((await last.app.status()).forgetLedger).toMatchObject({ waiting: 0, blocked: 0 });
  });

  it("applies again by hand each listed once, and tells one the database held as held", async () => {
    const { before, deploy, entries } = await unreadableOnceGone([["address"], ["email"]]);
    const [address, email] = entries;
    if (address === undefined || email === undefined) throw new Error("no redactions");
    const outcomes = async (app: Deployed["app"], asked: readonly ForgetLedgerEntry[]) =>
      (await app.applyAgain(asked)).map(({ outcome }) => outcome);
    const byHand = memory();
    const back = await deploy(before, bothChecked, byHand);
    expect(await outcomes(back.app, [address, email, email])).toEqual([
      "applied",
      "applied",
      "held",
    ]);
    expect(await outcomes(back.app, [email, address])).toEqual(["held", "held"]);
    // Recorded as applied, each once.
    expect(
      (await entriesIn(byHand)).filter(({ appliedAgain }) => appliedAgain !== undefined),
    ).toMatchObject(
      [address, email].map(({ eventId }) => ({ appliedAgain: { eventId, committed: true } })),
    );
    await back.pass(1);
    expect((await back.app.status()).forgetLedger).toMatchObject({ waiting: 0, blocked: 0 });
  });

  it("counts one asked again of a field sealed already neither as waiting nor as blocked, whichever pass reads it", async () => {
    const { back, ids, copy, expected, before } = await restored(
      parts,
      [{ 0: ["first"] }, { 0: ["first"] }],
      joined,
    );
    expect(ids).toHaveLength(1);
    expect(copy).toEqual(expected);
    expect(await redactedIn(before)).toEqual(ids);
    expect((await back.app.status()).forgetLedger).toMatchObject({ waiting: 0, blocked: 0 });
    await back.pass(1);
    expect((await back.app.status()).forgetLedger).toMatchObject({ waiting: 0, blocked: 0 });
  });

  it("leaves an event as it is stored for one that waits for newer code, which seals what each named", async () => {
    const { before, deploy } = await waitingForNewer();
    const back = await deploy(before, renamed);
    await back.pass(0.01);
    expect((await back.app.status()).forgetLedger).toMatchObject({ waiting: 1, blocked: 0 });
    expect((await ordersIn(before))[0]?.metadata.schemaVersion).toBe(1);
    expect(await read(back)).toEqual([
      { street: null, mail: "the email" },
      { street: "the address", mail: "the email" },
    ]);
    await back.app.stop();
    await expectSealedByNewest(await deploy(before, newest));
  });

  it("leaves waiting with it one that cannot be applied in the shape the event is stored in, whatever is redacted meanwhile", async () => {
    const { before, deploy } = await waitingForNewer();
    const back = await deploy(before, checkedRename);
    await back.pass(0.01);
    expect((await back.app.status()).forgetLedger).toMatchObject({ waiting: 2, blocked: 0 });
    // Reached without writing the event in the shape it has now.
    expect(await redact(before, back, { 1: ["street"] })).not.toBeNull();
    await back.app.stop();
    const last = await deploy(before, checkedNewest);
    await last.pass(0.01);
    expect((await last.app.status()).forgetLedger).toMatchObject({ waiting: 0, blocked: 0 });
    expect(await read(last)).toEqual([
      { road: null, inbox: null },
      { road: null, inbox: null },
    ]);
  });

  it("serves a client that asks for what the stored shape cannot give up alone, though one waits", async () => {
    const { before, deploy } = await waitingForNewer();
    const back = await deploy(before, checkedRename);
    expect((await back.app.status()).forgetLedger).toMatchObject({ waiting: 2, blocked: 0 });
    expect(await redact(before, back, { 0: ["street"] })).not.toBeNull();
    expect((await read(back))[0]).toEqual({ street: null, mail: "the email" });
  });

  it("leaves it so for one a former ledger holds that this code cannot read whole", async () => {
    const { before, deploy, entries } = await unreadableOnceGone([["email"], ["address"]]);
    const [email, address] = entries;
    if (address === undefined || email === undefined) throw new Error("no redactions");
    const [former, ledger] = [memory(), memory()];
    await (await former.createForgetLedger({ tenant: DEFAULT_TENANT })).append([
      { ...email, sinceThen: true } as ForgetLedgerEntry,
    ]);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await (await ledger.createForgetLedger({ tenant: DEFAULT_TENANT })).append([address]);
    const back = await deploy(before, checkedRename, ledger, [former]);
    expect((await back.app.status()).forgetLedger).toMatchObject({ waiting: 2, blocked: 0 });
    expect((await ordersIn(before))[0]?.metadata.schemaVersion).toBe(1);
  });

  it("leaves it so for one a former ledger holds, read through before", async () => {
    const former = memory();
    const { before, deploy, ledger } = await waitingForNewer(former);
    const back = await deploy(before, checkedRename, ledger, [former]);
    await back.pass(0.01);
    expect((await back.app.status()).forgetLedger).toMatchObject({ waiting: 2, blocked: 0 });
    await back.app.stop();
    await expectSealedByNewest(await deploy(before, checkedNewest, ledger, [former]));
  });

  it("leaves it so for one the ledger holds, where another is applied by hand", async () => {
    const { before, deploy, ledger, entry } = await waitingForNewer(undefined, memory());
    const back = await deploy(before, checkedRename, ledger);
    await back.pass(0.01);
    // Listed with it or not.
    const newer = (await entriesIn(ledger)).filter(({ eventId }) => eventId === "newer");
    for (const listed of [[entry], [entry, ...newer]]) {
      expect((await back.app.applyAgain(listed)).map(({ outcome }) => outcome)).toEqual(
        listed.map(() => "reconciled"),
      );
    }
    await back.app.stop();
    await expectSealedByNewest(await deploy(before, checkedNewest, ledger));
  });
});

const checkedRename: Shape = {
  ...renamed,
  upcast: ({ address: street, email: mail }: Held) => ({
    street: checkedString(street).trim(),
    mail,
  }),
};

const bothChecked: Shape = {
  ...renamed,
  upcast: ({ address: street, email: mail }: Held) => ({
    street: checkedString(street).trim(),
    mail: checkedString(mail).trim(),
  }),
};

const toNewest = ({ street: road, mail: inbox }: Held): Held => ({ road, inbox });
const newest: Shape = {
  fields: { road: "invoices", inbox: "invoices" },
  upcast: [renamed.upcast as (held: Held) => Held, toNewest],
};
const checkedNewest: Shape = {
  ...newest,
  upcast: [checkedRename.upcast as (held: Held) => Held, toNewest],
};

const expectSealedByNewest = async (last: Deployed): Promise<void> => {
  await last.pass(0.01);
  expect((await last.app.status()).forgetLedger).toMatchObject({ waiting: 0, blocked: 0 });
  expect(await read(last)).toEqual([
    { road: null, inbox: null },
    { road: "the address", inbox: null },
  ]);
};

const entriesIn = async (store: Adapter) =>
  (await store.createForgetLedger({ tenant: DEFAULT_TENANT })).read({ limit: 100 });

// A copy from before the redactions of one order, past the lease of the instance it was taken of,
// which may read only the shape of then, with a disclosure of the person's between the two where
// `disclosed`.
const unreadableOnceGone = async (
  asked: readonly (readonly string[])[],
  then: Shape = named,
  disclosed = false,
) => {
  const ledger = memory();
  const { logger, entries: logged } = createRecordingLogger();
  const { adapter, copy, deploy, stopped } = setup(ledger, logger);
  const first = await deploy(adapter, then);
  await first.order();
  await first.pass(0.01);
  const before = copy();
  const other = copy("other");
  const redactions: string[] = [];
  for (const [index, fields] of asked.entries()) {
    if (disclosed && index === 1) {
      const asOf = (await entriesIn(ledger))[0]?.forgottenAt ?? "";
      await (await ledger.createForgetLedger({ tenant: DEFAULT_TENANT })).append([
        {
          personId: "c-1",
          categories: null,
          eventId: "disclosed",
          forgottenAt: new Date(Date.parse(asOf) + 1000).toISOString(),
          reason: "requested",
          committed: false,
          disclosure: {
            port: "customer.mailer",
            implementation: "default",
            recipient: "Post",
            country: "DE",
            laws: {},
            category: "invoices",
          },
        } as ForgetLedgerEntry,
      ]);
      await first.pass(0.1);
    }
    const id = await redact(adapter, first, { 0: fields });
    if (id !== null) redactions.push(id);
    await first.pass(0.01);
  }
  await first.app.stop();
  stopped(1);
  return { before, other, deploy, redactions, logged, entries: await entriesIn(ledger) };
};

// A copy from before a redaction of the first of two orders, whose ledger, or `other`, holds one of
// newer code too, which names both; the ledger in force, `inForce` where given, holds what the
// database was asked otherwise.
const waitingForNewer = async (other?: Adapter, inForce?: Adapter, forgotten = false) => {
  const asked = memory();
  const { adapter, copy, deploy, stopped } = setup(asked);
  const first = await deploy(adapter, forgotten ? { ...named, exempt: "invoices" } : named);
  await first.order();
  await first.order();
  await first.pass(0.01);
  const before = copy();
  await redact(adapter, first, { 0: ["address"] });
  if (forgotten) {
    await first.pass(0.001);
    await first.app.forget("c-1");
  }
  await first.app.stop();
  const [entry] = await entriesIn(asked);
  if (entry === undefined) throw new Error("no redaction");
  const [one, two] = (await ordersIn(before)).map(({ id, aggregateType, aggregateId, type }) => ({
    id,
    aggregateType,
    aggregateId,
    type,
  }));
  const ledger = inForce ?? asked;
  await (await (other ?? ledger).createForgetLedger({ tenant: DEFAULT_TENANT })).append([
    {
      personId: "c-1",
      categories: null,
      eventId: "newer",
      forgottenAt: new Date("2026-03-02T00:00:00.000Z").toISOString(),
      reason: "requested",
      redaction: {
        events: [
          { ...one, fields: ["email"], schemaVersion: 1 },
          { ...two, fields: ["inbox"], schemaVersion: 3 },
        ],
      },
    } as ForgetLedgerEntry,
  ]);
  stopped(1);
  return { before, deploy, ledger, entry };
};

// A database whose process dies right after the first transaction that sealed an event anew.
const dyingOnceSealed = (adapter: Adapter): Adapter => {
  let sealed = false;
  return {
    ...adapter,
    createStorage: async (...args) => {
      const opened = await adapter.createStorage(...args);
      return {
        ...opened,
        transact: async (work) => {
          if (sealed) throw new Error("the process died");
          let sealing = false;
          const done = await opened.transact((transaction) =>
            work({
              ...transaction,
              eventStore: {
                ...transaction.eventStore,
                reseal: (events) => {
                  sealing ||= events.length > 0;
                  return transaction.eventStore.reseal(events);
                },
              },
            }),
          );
          sealed ||= sealing;
          return done;
        },
      };
    },
  };
};
