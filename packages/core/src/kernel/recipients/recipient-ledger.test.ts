import { describe, expect, it } from "vitest";
import type { ForgetLedgerMark } from "../../adapter/storage/forget-ledger.ts";
import type { DeclaredRecipient, RecipientRename } from "../../adapter/storage/recipient-store.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { ForgetLedgerUnavailableError } from "../../contracts/errors.ts";
import { createRecipientLedger, knownFrom, lostRecipients } from "./recipient-ledger.ts";

const NOW = new Date("2026-03-01T00:00:00.000Z");

const markStore = () => {
  const marks = new Map<string, ForgetLedgerMark[]>();
  const asked = { reads: 0, writes: 0 };
  return {
    asked,
    marks,
    ledger: {
      readMark: async (name: string) => {
        asked.reads += 1;
        return [...(marks.get(name) ?? [])].sort((a, b) => b.value - a.value);
      },
      raiseMark: async (name: string, mark: ForgetLedgerMark) => {
        asked.writes += 1;
        marks.set(name, [...(marks.get(name) ?? []), mark]);
      },
    },
  };
};

type Store = ReturnType<typeof markStore>;

const ledgerOf = (
  store: Store,
  {
    formers,
    now = NOW,
    renames = [],
  }: {
    readonly formers?: readonly Store[];
    readonly now?: Date;
    readonly renames?: readonly RecipientRename[];
  } = {},
) =>
  createRecipientLedger({
    ledger: store.ledger,
    ...(formers === undefined
      ? {}
      : { formers: async () => ({ ledgers: formers, failure: null }) }),
    renames,
    clock: createFixedClock(now),
  });

const LATER = new Date(NOW.getTime() + 60_000);

const row = (
  port: string,
  implementation: string | null,
  over: Partial<DeclaredRecipient> = {},
): DeclaredRecipient => ({
  port,
  implementation,
  categories: ["contact"],
  presumedThrough: 0,
  caughtUpThrough: 0,
  declaredAt: NOW.toISOString(),
  ...over,
});

const known = (port: string, implementation: string | null, over: object = {}) => ({
  port,
  implementation,
  categories: ["contact"],
  presumed: false,
  ...over,
});

const MAILCHIMP = row("customer.mailer", "mailchimp", { presumedThrough: 7 });
const BREVO = row("customer.mailer", "brevo", { declaredAt: LATER.toISOString() });
const FORMER_NAME = {
  from: { port: "customer.mailer", implementation: "mailchimp" },
  to: { port: "customer.mailer", implementation: "mailchimp-eu" },
};

const namesIn = async (store: Store): Promise<unknown> =>
  (await ledgerOf(store).known()).map(({ implementation }) => implementation);

describe("the recipients a forget ledger holds", () => {
  it("are read back each as it stood, in one order", async () => {
    const store = markStore();
    expect(await ledgerOf(store).known()).toEqual([]);
    await ledgerOf(store).record([
      row("order.carrier", null),
      { ...MAILCHIMP, categories: ["perfil", "contacto-ñ"], caughtUpThrough: 7 },
      { ...BREVO, presumedThrough: 7, caughtUpThrough: 6 },
      row("customer.crm", "hubspot", { presumedThrough: 2 }),
    ]);
    expect(await ledgerOf(store).known()).toEqual([
      known("customer.crm", "hubspot", { presumed: true }),
      known("customer.mailer", "brevo", { presumed: true }),
      known("customer.mailer", "mailchimp", {
        categories: ["contacto-ñ", "perfil"],
        presumed: true,
      }),
      known("order.carrier", null),
    ]);
  });

  it("are written once while the database says nothing new, and none for one that declares none", async () => {
    const store = markStore();
    await ledgerOf(store).record([]);
    expect(store.asked).toEqual({ reads: 0, writes: 0 });
    await ledgerOf(store).record([MAILCHIMP, BREVO]);
    const { writes } = store.asked;
    await ledgerOf(store, { now: LATER }).record([MAILCHIMP, BREVO]);
    await ledgerOf(store, { now: LATER }).record([MAILCHIMP]);
    expect(store.asked.writes).toBe(writes);
  });

  it("are read whole only for a database that declares others", async () => {
    const store = markStore();
    await ledgerOf(store).record([MAILCHIMP, BREVO]);
    store.asked.reads = 0;
    const healthy = ledgerOf(store);
    expect(await healthy.known([MAILCHIMP, BREVO])).toHaveLength(2);
    await healthy.record([MAILCHIMP, BREVO]);
    // When the latest was written and its digest, for each, and the digest again as it is compared.
    expect(store.asked.reads).toBe(5);
    expect(await ledgerOf(store).known([BREVO])).toHaveLength(2);
    expect(store.asked.reads).toBeGreaterThan(10);
  });

  it("lose nothing to a database that knows less, as a copy does, whatever its clock says", async () => {
    const store = markStore();
    await ledgerOf(store).record([{ ...MAILCHIMP, caughtUpThrough: 7 }]);
    const behind = new Date(NOW.getTime() - 60_000);
    await ledgerOf(store, { now: behind }).record([
      row("customer.mailer", null),
      row("customer.mailer", "mailchimp", { categories: ["profile"] }),
      BREVO,
    ]);
    expect(await ledgerOf(store).known()).toEqual([
      known("customer.mailer", null),
      known("customer.mailer", "brevo"),
      known("customer.mailer", "mailchimp", {
        categories: ["contact", "profile"],
        presumed: true,
      }),
    ]);
  });

  it("are of both lists two instances wrote at one time, and of both one wrote past the other", async () => {
    const [one, other] = [markStore(), markStore()];
    await ledgerOf(one).record([MAILCHIMP]);
    await ledgerOf(other).record([MAILCHIMP, row("customer.crm", "hubspot")]);
    for (const [name, marks] of other.marks) {
      for (const mark of marks) await one.ledger.raiseMark(name, mark);
    }
    expect(await namesIn(one)).toEqual(["hubspot", "mailchimp"]);
    await ledgerOf(one).record([MAILCHIMP]);
    expect(await namesIn(one)).toEqual(["hubspot", "mailchimp"]);

    // The slower one read the ledger before the other wrote there.
    const store = markStore();
    await ledgerOf(store).record([MAILCHIMP]);
    let raced = false;
    const slow: Store = {
      ...store,
      ledger: {
        ...store.ledger,
        raiseMark: async (name, mark) => {
          if (!raced) {
            raced = true;
            await ledgerOf(store).record([MAILCHIMP, row("customer.crm", "hubspot")]);
          }
          await store.ledger.raiseMark(name, mark);
        },
      },
    };
    await ledgerOf(slow, { now: LATER }).record([MAILCHIMP, BREVO]);
    expect(await namesIn(store)).toEqual(["hubspot", "brevo", "mailchimp"]);
  });

  it("go by their names now, and are written under them", async () => {
    const store = markStore();
    await ledgerOf(store).record([MAILCHIMP]);
    const renamed = ledgerOf(store, { renames: [FORMER_NAME] });
    expect(await renamed.known()).toEqual([
      known("customer.mailer", "mailchimp-eu", { presumed: true }),
    ]);
    await renamed.record([{ ...MAILCHIMP, implementation: "mailchimp-eu" }]);
    expect(await namesIn(store)).toEqual(["mailchimp-eu"]);
  });

  it("are those of the latest list of every store it was kept in, written in the one in force", async () => {
    const [former, inForce] = [markStore(), markStore()];
    await ledgerOf(former).record([MAILCHIMP]);
    const formers = [markStore(), former];
    const moved = ledgerOf(inForce, { formers });
    expect(await moved.known()).toEqual([
      known("customer.mailer", "mailchimp", { presumed: true }),
    ]);
    await moved.record([MAILCHIMP]);
    expect(await namesIn(inForce)).toEqual(["mailchimp"]);
    // And back to the first, which holds an earlier one.
    await moved.record([MAILCHIMP, BREVO]);
    const back = ledgerOf(former, { formers: [inForce] });
    expect((await back.known()).map(({ implementation }) => implementation)).toEqual([
      "brevo",
      "mailchimp",
    ]);
    await back.record([MAILCHIMP]);
    expect(await namesIn(former)).toEqual(["brevo", "mailchimp"]);
  });

  it("are those of two stores when the one written last had not read the other, and never as they went by before a rename it had", async () => {
    const [former, inForce] = [markStore(), markStore()];
    await ledgerOf(former).record([MAILCHIMP]);
    await ledgerOf(inForce, { formers: [former], renames: [FORMER_NAME] }).record([MAILCHIMP]);
    // Moved back, by code that names no rename any more.
    const back = ledgerOf(former, { formers: [inForce] });
    expect((await back.known()).map(({ implementation }) => implementation)).toEqual([
      "mailchimp-eu",
    ]);
    // Code from before the move, which knows the first alone.
    await ledgerOf(former, { now: LATER }).record([MAILCHIMP, BREVO]);
    const moved = ledgerOf(inForce, { formers: [former] });
    expect((await moved.known()).map(({ implementation }) => implementation)).toEqual([
      "brevo",
      "mailchimp",
      "mailchimp-eu",
    ]);
  });

  it("wait for no store it was kept in before that is down once the one in force holds a list", async () => {
    const store = markStore();
    await ledgerOf(store).record([MAILCHIMP]);
    const ledger = createRecipientLedger({
      ledger: store.ledger,
      formers: async () => ({ ledgers: [], failure: { error: new Error("down") } }),
      renames: [],
      clock: createFixedClock(LATER),
    });
    expect(await ledger.known()).toHaveLength(1);
    await ledger.record([MAILCHIMP, BREVO]);
    expect(await namesIn(store)).toEqual(["brevo", "mailchimp"]);
  });

  it("cannot be told while a store, or a part of the list, cannot be read", async () => {
    const down = new Error("the store is down");
    const unopened = createRecipientLedger({
      ledger: markStore().ledger,
      formers: async () => ({ ledgers: [], failure: { error: down } }),
      renames: [],
      clock: createFixedClock(NOW),
    });
    const failed = await unopened.known().catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(ForgetLedgerUnavailableError);
    expect((failed as Error).cause).toBe(down);

    for (const lost of [/:list:\d+:1$/, /:list:\d+$/, /:recipients:\d+$/]) {
      const store = markStore();
      await ledgerOf(store).record([MAILCHIMP]);
      const name = [...store.marks.keys()].find((mark) => lost.test(mark)) as string;
      store.marks.delete(name);
      await expect(ledgerOf(store).known()).rejects.toMatchObject({
        cause: { message: `The forget ledger lost the mark ${name}` },
      });
    }
  });
});

describe("lostRecipients", () => {
  it("are those the database does not hold, or not with every category", () => {
    const list = [
      known("customer.crm", "hubspot"),
      known("customer.mailer", "brevo", { categories: ["contact", "profile"] }),
      known("customer.mailer", "mailchimp"),
    ];
    expect(
      lostRecipients(list, [
        known("customer.mailer", "brevo"),
        known("customer.mailer", "mailchimp", { categories: ["contact", "profile"] }),
      ]),
    ).toEqual(list.slice(0, 2));
  });
});

describe("knownFrom", () => {
  const first = row("customer.mailer", "mailchimp");
  const presumed = (rows: readonly DeclaredRecipient[]) =>
    knownFrom(rows, [])
      .filter((each) => each.presumed)
      .map(({ implementation }) => implementation);

  it("presumes the one its port was first declared with before any event, for a copy that holds some", () => {
    expect(presumed([BREVO, first])).toEqual(["mailchimp"]);
  });

  it("presumes none it cannot tell was the first", () => {
    expect(presumed([{ ...BREVO, declaredAt: first.declaredAt }, first])).toEqual([]);
    expect(presumed([row("customer.mailer", null), BREVO])).toEqual([]);
    const afterwards = { declaredAt: LATER.toISOString() };
    expect(presumed([row("customer.mailer", null, afterwards), first])).toEqual([]);
    expect(presumed([{ ...BREVO, presumedThrough: 3 }, first])).toEqual(["brevo"]);
  });

  it("joins one renamed to another before the database does", () => {
    expect(
      knownFrom(
        [
          row("customer.sender", "mailchimp", { presumedThrough: 3 }),
          row("customer.mailer", "mailchimp", { categories: ["profile"], presumedThrough: 5 }),
        ],
        [{ from: { port: "customer.sender" }, to: { port: "customer.mailer" } }],
      ),
    ).toEqual([
      known("customer.mailer", "mailchimp", {
        categories: ["contact", "profile"],
        presumed: true,
      }),
    ]);
  });
});
