import { describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { memory } from "../../memory/index.ts";
import { isSealed } from "./crypto.ts";
import {
  address,
  type Category,
  ordersOf,
  type Shape,
  setup,
  stoppingPast,
} from "./moves.test-support.ts";

// What a copy from before a value changed place does with it, once the database forgot the person
// under the key it went to, which is all the entry named before it told where the value was.

const unmarked: Shape = { fields: { address: null } };

const entriesOf = async (ledger: Adapter) => {
  const opened = await ledger.createForgetLedger({ tenant: "default" } as never);
  return opened.read({ limit: 100 });
};

const markedIn = async (adapter: Adapter): Promise<readonly string[]> => {
  const { eventStore } = await adapter.createStorage();
  const events = await eventStore.readAll({ afterPosition: 0, limit: 100 });
  return events
    .filter(({ type }) => type === "Ordered")
    .flatMap(({ payload }) => Object.values(payload as object))
    .filter(isSealed)
    .map(({ $personal }) => $personal.category ?? "default");
};

type Step =
  | { readonly to: Shape }
  | { readonly forget: readonly Category[]; readonly objection?: true }
  | { readonly days: number }
  | "accept"
  | "remind"
  // The copy is taken there, not as the person ordered.
  | "copied";

interface Reminding {
  remind(payload: unknown, options: { readonly delay: string }): Promise<unknown>;
}

describe("a copy from before a value changed place, its person forgotten since, on SQLite (node:sqlite)", () => {
  // The database and the copy, as both end under the last code.
  const ended = async (
    from: Shape,
    steps: readonly Step[],
    last: Shape,
    {
      half = false,
      copyAlone = false,
      busy,
      older,
      accepted = false,
    }: {
      half?: boolean;
      copyAlone?: boolean;
      busy?: Shape;
      older?: Shape;
      accepted?: boolean;
    } = {},
  ) => {
    const ledger = memory();
    const { adapter, copy, deploy, stopped } = setup(ledger);
    let live = await deploy(adapter, from);
    await live.order();
    await live.pass(0.01);
    let before = copy();
    for (const step of steps) {
      if (step === "accept") await live.app.acceptPersonalDataChanges();
      else if (step === "copied") before = copy("later");
      else if (step === "remind")
        await (live.app.commands as unknown as Reminding).remind(
          { customerId: "c-1", address: "the address" },
          { delay: "900d" },
        );
      else if ("days" in step) await live.pass(step.days);
      else if ("to" in step) {
        await live.app.stop();
        live = await deploy(adapter, step.to);
      } else {
        await live.app.forget("c-1", {
          ...(step.forget.length === 0 ? {} : { categories: step.forget as never }),
          objection: step.objection ?? false,
        });
      }
      await live.pass(0.01);
    }
    await live.app.stop();
    if (!copyAlone) {
      const after = await deploy(adapter, last);
      await after.pass(1);
      if (accepted) {
        await after.app.acceptPersonalDataChanges();
        await after.pass(1);
      }
      await after.app.stop();
    }
    if (half) {
      // It stops once it applied the entry, before its walk seals anything.
      const cut = await deploy(stoppingPast(before, 0), last).catch(() => null);
      await cut?.pass(0.01).catch(() => undefined);
      await cut?.app.stop();
      stopped(1);
    }
    if (busy !== undefined) {
      // Started first with older code, under which the person orders again.
      const back = await deploy(before, busy);
      await back.order();
      await back.pass(0.01);
      await back.app.stop();
    }
    if (older !== undefined) {
      const back = await deploy(before, older);
      await back.pass(1);
      await back.app.stop();
    }
    const restored = await deploy(before, last);
    await restored.pass(1);
    if (accepted) {
      await restored.app.acceptPersonalDataChanges();
      await restored.pass(1);
    }
    return {
      live: await ordersOf(adapter),
      copy: await ordersOf(before),
      // What its values say they are in, whatever key they are under.
      markedIn: await markedIn(before),
      reads: await restored.exports("the address"),
      entries: await entriesOf(ledger),
    };
  };

  it.each([false, true])(
    "destroys one it holds in the clear, though the process dies half way: %s",
    async (half) => {
      const { live, copy, reads, entries } = await ended(
        unmarked,
        [{ to: address("offers") }, { forget: [] }],
        address("offers"),
        { half },
      );
      expect(live).toEqual([["gone"]]);
      expect(copy).toEqual(live);
      expect(reads).toBe(false);
      expect(entries.map(({ origins }) => origins)).toEqual([
        [{ category: "offers", field: "event:customer.Ordered:address", from: [null] }],
      ]);
    },
  );

  it("destroys one of a person forgotten before anything was marked", async () => {
    const { live, copy, entries } = await ended(
      unmarked,
      [{ forget: [] }, { to: address("offers") }],
      address("offers"),
    );
    expect(live).toEqual([["gone"]]);
    expect(copy).toEqual(live);
    expect(entries).toMatchObject([{ fingerprints: [] }]);
  });

  // What the forgetting names is what the fields were called then.
  describe("every field of its event renamed since", () => {
    const both = (contact: Category, email: Category = contact): Shape => ({
      fields: { address: contact, email },
    });
    const renamed = (street: Category, mail: Category = street): Shape => ({
      fields: { street, mail },
      upcast: ({ address: was, email }) => ({ street: was, mail: email }),
    });
    const before: Shape = { fields: { address: null, email: null } };

    it.each<[string, readonly Category[], boolean]>([
      ["whole", [], false],
      ["whole, though the process dies half way", [], true],
      ["in the category", ["contact"], false],
    ])("destroys what a forgetting of the person ended: %s", async (_, forget, half) => {
      const { live, copy, reads } = await ended(
        before,
        [{ to: both("contact") }, { forget }],
        renamed("contact"),
        { half },
      );
      expect(live).toEqual([["gone", "gone"]]);
      expect(copy).toEqual(live);
      expect(reads).toBe(false);
    });

    it.each<[string, Shape, Shape, Shape]>([
      [
        "that its upcast copies and leaves behind",
        before,
        both("contact"),
        {
          fields: { street: "contact", mail: "contact" },
          upcast: (was) => ({ ...was, street: was.address, mail: was.email }) as never,
        },
      ],
      [
        "beside one marked before the copy",
        { fields: { address: null, email: "receipts" } },
        both("contact", "receipts"),
        renamed("contact", "receipts"),
      ],
    ])("destroys one of the category forgotten: %s", async (_, from, marked, now) => {
      const { live, copy } = await ended(from, [{ to: marked }, { forget: ["contact"] }], now, {
        // Two names gone at once: the move of the one marked before waits.
        accepted: true,
      });
      expect(live[0]?.[0]).toBe("gone");
      expect(copy).toEqual(live);
    });

    it("destroys what it ended and keeps what the law keeps", async () => {
      const { live, copy } = await ended(
        before,
        [{ to: both("contact", "archive") }, { forget: [] }],
        renamed("contact", "archive"),
      );
      expect(live).toEqual([["gone", "archive, kept"]]);
      expect(copy).toEqual(live);
    });

    it.each<[string, Shape, readonly Category[], Shape, readonly string[]]>([
      // As before: the copy leaves in force what it cannot tell, and ends nothing the law keeps.
      [
        "kept by law, whose move waits",
        both("archive", "offers"),
        [],
        renamed("offers"),
        ["offers", "offers"],
      ],
      [
        "of another field, in the category forgotten since",
        both("contact", "receipts"),
        ["contact"],
        renamed("contact"),
        ["contact", "contact"],
      ],
      [
        "of another field, the two having changed places",
        both("contact", "receipts"),
        ["contact"],
        renamed("receipts", "contact"),
        ["receipts", "contact"],
      ],
    ])("destroys nothing %s", async (_, marked, forget, now, expected) => {
      const { copy } = await ended(before, [{ to: marked }, { forget }], now);
      expect(copy).toEqual([expected]);
    });

    it("leaves what a forgetting of another category did not reach", async () => {
      const { live, copy } = await ended(
        before,
        [{ to: both("contact", "offers") }, { forget: ["offers"] }],
        renamed("contact", "offers"),
      );
      expect(live).toEqual([["contact", "gone"]]);
      expect(copy).toEqual(live);
    });
  });

  it("keeps in its category one the forgetting kept", async () => {
    const { live, copy } = await ended(
      unmarked,
      [{ to: address("archive") }, { forget: [] }],
      address("archive"),
    );
    expect(live).toEqual([["archive, kept"]]);
    expect(copy).toEqual(live);
  });

  it("destroys one a forgetting had kept, and a move since let go", async () => {
    const back = await ended(
      address("receipts"),
      [{ forget: [] }, { to: address("contact") }, "accept", { days: 1 }],
      address("receipts"),
    );
    expect(back.live).toEqual([["gone"]]);
    expect(back.copy).toEqual(back.live);
  });

  it("destroys one an objection ended once a request had kept it, before its field moved on", async () => {
    const { live, copy } = await ended(
      unmarked,
      [
        { to: address("census") },
        { forget: [] },
        { forget: ["census"], objection: true },
        { to: address("archive") },
      ],
      address("archive"),
    );
    expect(live).toEqual([["gone"]]);
    expect(copy).toEqual(live);
  });

  it("destroys one whose category the code dropped since, though the forgetting kept others where it was", async () => {
    const { live, copy } = await ended(
      { fields: { address: "receipts", email: "receipts" } },
      [{ to: { fields: { address: "contact", email: "receipts" } } }, "accept", { forget: [] }],
      { fields: { address: "receipts", email: "receipts" }, dropped: "contact" },
      { copyAlone: true },
    );
    expect(live).toEqual([["gone", "receipts, kept"]]);
    expect(copy).toEqual(live);
  });

  it("follows one through a new name between two moves", async () => {
    const renamed = (category: Category): Shape => ({
      fields: { street: category },
      upcast: ({ address: street }) => ({ street }),
    });
    const { live, copy, entries } = await ended(
      unmarked,
      [
        { to: address("receipts") },
        { to: renamed("receipts") },
        { to: renamed("archive") },
        { forget: ["archive"], objection: true },
      ],
      renamed("archive"),
    );
    expect(copy).toEqual(live);
    expect(entries.at(-1)?.origins).toMatchObject([
      { category: "archive", field: "event:customer.Ordered:street" },
    ]);
    expect(entries.at(-1)?.origins?.[0]?.from).toContain(null);
  });

  it("goes on keeping one the forgetting kept, its field moved on since", async () => {
    const { live, copy } = await ended(
      unmarked,
      [{ to: address("receipts") }, { forget: [] }, { to: address("archive") }],
      address("archive"),
    );
    expect(live).toEqual([["archive, kept"]]);
    expect(copy).toEqual(live);
  });

  it("goes on keeping one a second forgetting found kept, whose entry names no key", async () => {
    const { live, copy } = await ended(
      unmarked,
      [{ to: address("archive") }, { forget: [] }, { forget: [] }],
      address("archive"),
    );
    expect(live).toEqual([["archive, kept"]]);
    expect(copy).toEqual(live);
  });

  it.each([
    ["before anything was marked", [{ forget: [] }]],
    ["once it was", [{ to: address("archive") }, { forget: [], objection: true }]],
  ] as const)(
    "leaves what someone forgotten %s did in the copy since, which names nobody there",
    async (_, steps) => {
      const { copy } = await ended(unmarked, steps, address("archive"), { busy: unmarked });
      expect(copy.at(-1)).toEqual(["archive"]);
    },
  );

  it.each([
    ["waits", "900d"],
    ["failed", "1s"],
  ] as const)(
    "leaves a command someone scheduled in the copy since, which names nobody there and %s",
    async (_, delay) => {
      const reminding = (category: Category | null): Shape => ({
        fields: { address: null },
        reminding: category,
      });
      const { adapter, copy, deploy } = setup();
      const live = await deploy(adapter, reminding(null));
      await live.order();
      await live.pass(0.01);
      const before = copy();
      await live.app.forget("c-1");
      await live.app.stop();
      const back = await deploy(before, reminding(null));
      await back.pass(0.01);
      await (back.app.commands as unknown as Reminding).remind(
        { customerId: "c-1", address: "the reminder" },
        { delay },
      );
      await back.pass(0.01);
      await back.app.stop();
      const marked = await deploy(before, reminding("archive"));
      await marked.pass(1);
      expect(await marked.exports("the reminder")).toBe(true);
    },
  );

  it("leaves in a database never restored what someone did once a copy on its ledger forgot them", async () => {
    const { adapter, copy, deploy } = setup();
    const live = await deploy(adapter, unmarked);
    await live.order();
    await live.pass(0.01);
    const rehearsal = await deploy(copy(), unmarked);
    await rehearsal.forget("c-1");
    await rehearsal.app.stop();
    await live.order();
    await live.app.stop();
    const marked = await deploy(adapter, address("archive"));
    await marked.pass(0.01);
    expect(await ordersOf(adapter)).toEqual([["archive"], ["archive"]]);
  });

  it("ends one an upcast merges with another once both came together, as the database does", async () => {
    const { live, copy } = await ended(
      { fields: { address: "archive", email: "contact" } },
      [
        { forget: ["archive"] },
        {
          to: {
            fields: { both: "contact" },
            upcast: ({ address: one, email }) => ({ both: `${one} ${email}` }),
          },
        },
        "accept",
      ],
      {
        fields: { both: "contact" },
        upcast: ({ address: one, email }) => ({ both: `${one} ${email}` }),
      },
    );
    expect(live).toEqual([["gone"]]);
    expect(copy).toEqual(live);
  });

  describe("beside another field that had moved, whose name the code dropped as it marked this one", () => {
    const beside = (email: Category): Shape => ({ fields: { address: null, email } });
    const mail = (email: Category): Shape => ({
      fields: { address: "archive", mail: email },
      upcast: ({ email: value, ...rest }) => ({ ...rest, mail: value }),
    });

    it("leaves one no forgetting reached", async () => {
      const { live, copy } = await ended(
        beside("offers"),
        [{ to: beside("contact") }, "accept", "copied", { forget: ["contact"] }],
        mail("contact"),
      );
      expect(live).toEqual([["archive", "gone"]]);
      expect(copy).toEqual(live);
    });

    it("destroys one the forgetting reached, though it kept the other", async () => {
      const { live, copy } = await ended(
        beside("contact"),
        [{ to: beside("invoices") }, "accept", "copied", { forget: [] }],
        mail("invoices"),
      );
      expect(live).toEqual([["gone", "invoices, kept"]]);
      expect(copy).toEqual(live);
    });
  });

  it("goes on keeping one kept under a name the code dropped before the copy knew of it", async () => {
    const { live, copy } = await ended(
      unmarked,
      [
        { to: address("archive") },
        { forget: [] },
        { forget: [] },
        {
          to: { fields: { street: "receipts" }, upcast: ({ address: street }) => ({ street }) },
        },
        "accept",
      ],
      { fields: { street: "receipts" }, upcast: ({ address: street }) => ({ street }) },
    );
    expect(live).toEqual([["receipts, kept"]]);
    expect(copy).toEqual(live);
  });

  it.each([
    ["as a whole", []],
    ["of its category", ["invoices"]],
  ] as const)(
    "leaves one a forgetting %s kept while its move waits for the operator",
    async (_, forget) => {
      const street = (category: Category): Shape => ({
        fields: { street: category },
        upcast: ({ address: value }) => ({ street: value }),
      });
      const { live, copy, markedIn, reads } = await ended(
        unmarked,
        [{ to: street("invoices") }, "accept", { forget }],
        street("contact"),
      );
      expect(live).toEqual([["invoices, kept"]]);
      expect(copy).toEqual(live);
      expect(markedIn).toEqual(["invoices"]);
      expect(reads).toBe(true);
    },
  );

  it("ends one a forgetting kept once the operator accepts the move it waited for", async () => {
    const street = (category: Category): Shape => ({
      fields: { street: category },
      upcast: ({ address: value }) => ({ street: value }),
    });
    const { live, copy } = await ended(
      unmarked,
      [{ to: street("archive") }, "accept", { forget: [] }],
      street("offers"),
      { accepted: true },
    );
    expect(live).toEqual([["gone"]]);
    expect(copy).toEqual(live);
  });

  it("destroys one though someone else scheduled a command in the copy since", async () => {
    const reminding: Shape = { fields: { address: null }, reminding: "archive" };
    const { adapter, copy, deploy } = setup();
    const live = await deploy(adapter, reminding);
    await live.order();
    await live.pass(0.01);
    const before = copy();
    await live.app.forget("c-1");
    await live.app.stop();
    const back = await deploy(before, reminding);
    await back.pass(0.01);
    await (back.app.commands as unknown as Reminding).remind(
      { customerId: "c-2", address: "the reminder" },
      { delay: "900d" },
    );
    await back.app.stop();
    const marked = await deploy(before, { ...address("offers"), reminding: "archive" });
    await marked.pass(1);
    expect(await ordersOf(before)).toEqual([["gone"]]);
    expect(await marked.exports("the reminder")).toBe(false);
  });

  it("ends one an objection ended, once two requests had kept it in the category it left", async () => {
    const parts = (street: Category): Shape => ({
      fields: { street, town: "census" },
      upcast: ({ address: value }) => ({ street: value, town: value }),
    });
    const { live, copy } = await ended(
      address("archive"),
      [
        { forget: ["archive"] },
        { to: parts("census") },
        "accept",
        { forget: [] },
        { to: parts("archive") },
        "accept",
        { forget: [], objection: true },
      ],
      parts("archive"),
    );
    expect(live).toEqual([["archive, kept", "gone"]]);
    expect(copy).toEqual(live);
  });

  it("destroys what a scheduled command holds of what the forgetting kept", async () => {
    const reminding = (category: Category | null): Shape => ({
      fields: { note: "invoices" },
      reminding: category,
    });
    const { reads } = await ended(
      reminding(null),
      ["remind", "copied", { forget: [] }, { to: reminding("invoices") }],
      reminding("archive"),
    );
    expect(reads).toBe(false);
  });

  it("destroys one kept that passed since through a category nothing keeps", async () => {
    const { live, copy } = await ended(
      unmarked,
      [{ to: address("receipts") }, { forget: [] }, { to: address("offers") }, "accept"],
      address("receipts"),
    );
    expect(live).toEqual([["gone"]]);
    expect(copy).toEqual(live);
  });

  it("goes on keeping one kept that passed since through another category the law keeps", async () => {
    const { live, copy } = await ended(
      unmarked,
      [
        { to: address("receipts") },
        { forget: [] },
        { to: address("invoices") },
        "accept",
        { to: address("receipts") },
        "accept",
      ],
      address("receipts"),
    );
    expect(live).toEqual([["receipts, kept"]]);
    expect(copy).toEqual(live);
  });

  it("destroys one marked first where nothing is kept, though its event was held whole while another field waited", async () => {
    const both = (email: Category): Shape => ({
      fields: { email, street: "offers" },
      upcast: ({ address: street, ...rest }) => ({ ...rest, street }),
    });
    const { live, copy } = await ended(
      { fields: { address: "invoices", email: null } },
      ["copied", { forget: [] }, { to: both("offers") }, { to: both("invoices") }, "accept"],
      both("invoices"),
    );
    // The database seals the `null` it left there; the copy, the value itself, under no key kept.
    expect(live).toEqual([["invoices, kept", "gone"]]);
    expect(copy).toEqual([["gone", "gone"]]);
  });

  describe("under a new name, its move waiting for the operator", () => {
    const street = (category: Category): Shape => ({
      fields: { street: category },
      upcast: ({ address: value }) => ({ street: value }),
    });

    it("leaves one the forgetting kept, though the copy started with older code first", async () => {
      const { live, copy, reads } = await ended(
        unmarked,
        [{ to: address("archive") }, { forget: [] }, { to: street("offers") }],
        street("offers"),
        { older: unmarked },
      );
      expect(live).toEqual([["archive, kept"]]);
      expect(copy).not.toContainEqual(["gone"]);
      expect(reads).toBe(true);
    });
  });

  it.each([
    ["one of them", ["archive"]],
    ["both", ["archive", "contact"]],
  ] as const)(
    "does with two an upcast merges what the database did when a forgetting named %s",
    async (_, forget) => {
      const merged = {
        fields: { both: "offers" },
        upcast: ({ address: one, email }: Record<string, unknown>) => ({ both: `${one} ${email}` }),
      } as Shape;
      const { live, copy } = await ended(
        { fields: { address: "archive", email: "contact" } },
        [{ to: merged }, "accept", { forget }],
        merged,
      );
      expect(copy).toEqual(live);
    },
  );
});
