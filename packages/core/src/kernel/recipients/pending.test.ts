import { describe, expect, it } from "vitest";
import type { Storage } from "../../adapter/adapter.ts";
import {
  type Disclosure,
  type ForgottenRecipient,
  forgottenKey,
  type RecipientStore,
} from "../../adapter/storage/recipient-store.ts";
import type { PendingRecipientDeclaration } from "../../adapter/storage/tenant-key-store.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import { memory } from "../../memory/index.ts";
import { createKeptRecipientStore } from "../../memory/recipient-store.ts";
import {
  DECLARATION_FAILED,
  DECLARATION_LEASE_MS,
  DECLARATION_RETRY_MS,
  declarationChanges,
  localPendingRecipients,
  pendingRecipientsStore,
  RECIPIENT_DECLARATION_HANDLER,
  refuseUnheldDeclaration,
  withPendingDeclarations,
  writeDeclaration,
  writePendingRecipients,
} from "./pending.ts";

const START = new Date("2026-03-01T00:00:00.000Z");

const disclosure = (
  person: string,
  port: string,
  category: string,
  recipient = "Mailchimp",
): Disclosure => ({
  person,
  port,
  implementation: "mailchimp",
  recipient,
  laws: { gdpr: { kind: "processor", transfer: null } },
  country: "US",
  category,
});

const forgotten = (port: string, category: string | null, persons: number): ForgottenRecipient => ({
  port,
  implementation: "mailchimp",
  recipient: "Mailchimp",
  laws: { gdpr: { kind: "processor", transfer: null } },
  country: "US",
  status: "disclosed",
  category,
  persons,
});

const PENDING: PendingRecipientDeclaration = {
  id: "d-1",
  renames: [
    { from: { port: "customer.mailer" }, to: { port: "customer.newsletter" } },
    { from: { port: "customer.gone" }, to: { port: "customer.newsletter" } },
  ],
  ports: [
    {
      port: "customer.newsletter",
      implementation: "mailchimp",
      categories: ["contact", "profile"],
    },
    { port: "customer.crm", implementation: "mailchimp", categories: ["contact"] },
  ],
  position: 9,
  at: "2026-03-02T00:00:00.000Z",
};

// A recipient store alone, as `writeDeclaration` writes in, where what it records goes nowhere.
const alone = (recipients: RecipientStore) => ({
  recipients,
  personalKeys: { recordCategories: async () => undefined },
});

// The same rows in two stores, one of which then writes the declaration.
const stores = async (): Promise<readonly [RecipientStore, RecipientStore]> => {
  const pair = [createKeptRecipientStore().store, createKeptRecipientStore().store] as const;
  for (const store of pair) {
    await store.declare(
      [{ port: "customer.mailer", implementation: "mailchimp", categories: ["contact"] }],
      3,
      "2026-03-01T00:00:00.000Z",
    );
    await store.declare(
      [{ port: "customer.newsletter", implementation: "mailchimp", categories: ["contact"] }],
      5,
      "2026-03-01T00:00:00.000Z",
    );
    await store.caughtUp({ port: "customer.mailer", implementation: "mailchimp" }, 3);
    await store.caughtUp({ port: "customer.newsletter", implementation: "mailchimp" }, 5);
    await store.disclose(
      [
        disclosure("p-1", "customer.mailer", "contact"),
        disclosure("p-3", "customer.gone", "profile"),
        disclosure("p-4", "customer.crm", "contact"),
        // Between the former port and the new one: renaming moves the mailer's past it.
        disclosure("p-1", "customer.mz", "contact"),
        disclosure("p-1", "customer.mailer", "profile"),
        disclosure("p-1", "customer.mailer", "profile", "Brevo"),
        disclosure("p-5", "customer.zeta", "contact"),
      ],
      "2026-03-01T10:00:00.000Z",
    );
    // The same disclosure under the former port, first earlier and last earlier than under the
    // new one, at 08:00 and 12:00.
    await store.disclose(
      [disclosure("p-2", "customer.mailer", "contact")],
      "2026-03-01T06:00:00.000Z",
    );
    await store.disclose(
      [disclosure("p-2", "customer.mailer", "contact")],
      "2026-03-01T09:00:00.000Z",
    );
    await store.disclose(
      [disclosure("p-2", "customer.newsletter", "contact")],
      "2026-03-01T08:00:00.000Z",
    );
    await store.disclose(
      [disclosure("p-2", "customer.newsletter", "contact")],
      "2026-03-01T12:00:00.000Z",
    );
    // Forgotten persons under the former ports and the new one, summed once renamed.
    await store.countForgotten([
      forgotten("customer.mailer", null, 2),
      forgotten("customer.mailer", "contact", 3),
      forgotten("customer.gone", null, 1),
      forgotten("customer.newsletter", null, 4),
      forgotten("customer.crm", "contact", 5),
    ]);
  }
  return pair;
};

const readAll = async (store: RecipientStore) => ({
  declared: await store.declared(),
  disclosures: await Promise.all(
    ["p-1", "p-2", "p-3", "p-5"].map((person) => store.disclosures(person)),
  ),
  many: [...(await store.disclosuresOfMany(["p-1", "p-2", "p-3", "p-4"]))],
  received: [...(await store.received())],
  summary: await store.summary(),
  forgotten: [...(await store.forgottenCounts())].sort((a, b) =>
    forgottenKey(a) < forgottenKey(b) ? -1 : 1,
  ),
  persons: await Promise.all(
    ["customer.newsletter", "customer.mailer", "customer.gone", "customer.crm"].map((port) =>
      store.personsOf({ port, implementation: "mailchimp", after: null, limit: 10 }),
    ),
  ),
  paged: await store.personsOf({
    port: "customer.newsletter",
    implementation: "mailchimp",
    after: "p-1",
    limit: 1,
  }),
});

describe("writeDeclaration", () => {
  it("records the categories its ports name with the declaration, or neither", async () => {
    const storage = await memory().createStorage();
    await expect(
      storage.transact(async (transaction) => {
        await writeDeclaration(transaction, PENDING);
        throw new Error("refused");
      }),
    ).rejects.toThrow("refused");
    expect(await storage.personalKeys.recordedCategories()).toEqual([]);
    expect(await storage.recipients.declared()).toEqual([]);
    await storage.transact((transaction) => writeDeclaration(transaction, PENDING));
    expect(await storage.personalKeys.recordedCategories()).toEqual(["contact", "profile"]);
  });
});

describe("declarationChanges", () => {
  const heldIn = async (store: RecipientStore, recorded: readonly string[]) => ({
    declared: await store.declared(),
    holding: [...(await store.summary()), ...(await store.forgottenCounts())],
    recorded,
  });

  it("names every port whose declaration, disclosures or counts writing it changes, and every category it records, and nothing once it is written", async () => {
    const [store] = await stores();
    expect(declarationChanges(await heldIn(store, ["contact"]), PENDING)).toEqual({
      recipients: [
        "customer.crm.mailchimp",
        "customer.gone.mailchimp",
        "customer.mailer.mailchimp",
        "customer.newsletter.mailchimp",
      ],
      categories: ["profile"],
    });
    await writeDeclaration(alone(store), PENDING);
    expect(declarationChanges(await heldIn(store, ["contact", "profile"]), PENDING)).toEqual({
      recipients: [],
      categories: [],
    });
    // A category a written declaration names that the store did not record is recorded again.
    expect(declarationChanges(await heldIn(store, ["contact"]), PENDING)).toEqual({
      recipients: [],
      categories: ["profile"],
    });
  });

  it("names nothing for a port a rename keeps apart while it is behind, nor for fewer categories than a port holds", async () => {
    const [store] = await stores();
    await store.presumeThrough(8);
    await writeDeclaration(alone(store), PENDING);
    const held = await heldIn(store, ["contact", "profile"]);
    expect(held.declared.map(({ port }) => port)).toContain("customer.mailer");
    expect(declarationChanges(held, PENDING)).toEqual({ recipients: [], categories: [] });
    expect(
      declarationChanges(held, {
        ...PENDING,
        ports: [
          { port: "customer.newsletter", implementation: "mailchimp", categories: ["contact"] },
        ],
      }),
    ).toEqual({ recipients: [], categories: [] });
  });
  it("names the port a rename joins another to when the join moves only how far it is presumed, or caught up", async () => {
    const joined = async (
      former: { readonly presumed: number; readonly caught: number },
      held: { readonly presumed: number; readonly caught: number },
    ) => {
      const { store } = createKeptRecipientStore();
      await store.declare(
        [{ port: "customer.mailer", implementation: "mailchimp", categories: ["contact"] }],
        former.presumed,
        "t",
      );
      await store.caughtUp({ port: "customer.mailer", implementation: "mailchimp" }, former.caught);
      await store.declare(
        [{ port: "customer.newsletter", implementation: "mailchimp", categories: ["contact"] }],
        held.presumed,
        "t",
      );
      await store.caughtUp(
        { port: "customer.newsletter", implementation: "mailchimp" },
        held.caught,
      );
      return declarationChanges(await heldIn(store, ["contact"]), {
        renames: [{ from: { port: "customer.mailer" }, to: { port: "customer.newsletter" } }],
        ports: [
          { port: "customer.newsletter", implementation: "mailchimp", categories: ["contact"] },
        ],
        position: 9,
        at: "t",
      });
    };
    const both = {
      recipients: ["customer.mailer.mailchimp", "customer.newsletter.mailchimp"],
      categories: [],
    };
    expect(await joined({ presumed: 7, caught: 7 }, { presumed: 5, caught: 9 })).toEqual(both);
    expect(await joined({ presumed: 3, caught: 9 }, { presumed: 5, caught: 5 })).toEqual(both);
  });
});

describe("refuseUnheldDeclaration", () => {
  const refused = (recipients: RecipientStore, recorded: readonly string[], pending = PENDING) =>
    refuseUnheldDeclaration({ tenant: "acme", recipients, recorded, declaration: pending });

  it("refuses a rename that would move disclosures or counts the store holds under the former port, naming it", async () => {
    const { store } = createKeptRecipientStore();
    await store.declare(
      [
        {
          port: "customer.newsletter",
          implementation: "mailchimp",
          categories: ["contact", "profile"],
        },
        { port: "customer.crm", implementation: "mailchimp", categories: ["contact"] },
      ],
      5,
      "t",
    );
    await store.disclose([disclosure("p-1", "customer.mailer", "contact")], "t");
    await store.countForgotten([forgotten("customer.gone", null, 1)]);
    await expect(refused(store, ["contact", "profile"])).rejects.toEqual(
      new ConfigurationError(
        "Tenant acme is frozen, and this start declares recipients its database does not hold yet (customer.gone.mailchimp, customer.mailer.mailchimp): with no runtime.personalData.tenantKeys, the declaration has nowhere every instance reads to wait for the thaw. Start this code once the tenant is unfrozen, or set runtime.personalData.keyWrapper and runtime.personalData.tenantKeys",
      ),
    );
  });

  it("refuses categories the store has not recorded alone, naming them in order, and takes a declaration that changes nothing", async () => {
    const { store } = createKeptRecipientStore();
    await store.declare(
      [
        {
          port: "customer.newsletter",
          implementation: "mailchimp",
          categories: ["profile", "contact"],
        },
      ],
      5,
      "t",
    );
    const pending = {
      ...PENDING,
      renames: [],
      ports: [
        {
          port: "customer.newsletter",
          implementation: "mailchimp",
          categories: ["profile", "contact"],
        },
      ],
    };
    await expect(refused(store, [], pending)).rejects.toThrow(
      "does not hold yet (categories contact, profile):",
    );
    await expect(refused(store, ["contact", "profile"], pending)).resolves.toBeUndefined();
  });
});

describe("the recipients a pending declaration reads", () => {
  it("are those the store holds once it is written, for every reader", async () => {
    const [pending, written] = await stores();
    await writeDeclaration(alone(written), PENDING);
    expect(await readAll(pendingRecipientsStore(pending, async () => [PENDING]))).toEqual(
      await readAll(written),
    );
    expect((await written.declared()).map(({ port }) => port)).toEqual([
      "customer.crm",
      "customer.newsletter",
    ]);
    expect(
      (await written.forgottenCounts()).map(({ port, category, persons }) => [
        port,
        category,
        persons,
      ]),
    ).toEqual(
      expect.arrayContaining([
        ["customer.newsletter", null, 7],
        ["customer.newsletter", "contact", 3],
        ["customer.crm", "contact", 5],
      ]),
    );
    expect(await written.forgottenCounts()).toHaveLength(3);
  });

  it("are those the store holds once each of several is written, in order, a rename of one renaming what an earlier declared", async () => {
    const [pending, written] = await stores();
    const LATER: PendingRecipientDeclaration = {
      id: "d-2",
      renames: [{ from: { port: "customer.newsletter" }, to: { port: "customer.letters" } }],
      ports: [
        { port: "customer.letters", implementation: "mailchimp", categories: ["contact"] },
        { port: "customer.crm", implementation: "mailchimp", categories: ["contact", "profile"] },
      ],
      position: 9,
      at: "2026-03-03T00:00:00.000Z",
    };
    await writeDeclaration(alone(written), PENDING);
    await writeDeclaration(alone(written), LATER);
    const read = await readAll(pendingRecipientsStore(pending, async () => [PENDING, LATER]));
    expect(read).toEqual(await readAll(written));
    expect(
      await pendingRecipientsStore(pending, async () => [PENDING, LATER]).personsOf({
        port: "customer.letters",
        implementation: "mailchimp",
        after: null,
        limit: 10,
      }),
    ).toEqual(
      await written.personsOf({
        port: "customer.letters",
        implementation: "mailchimp",
        after: null,
        limit: 10,
      }),
    );
    expect((await written.declared()).map(({ port, categories }) => [port, categories])).toEqual([
      ["customer.crm", ["contact", "profile"]],
      ["customer.letters", ["contact", "profile"]],
    ]);
  });

  it("keep every category a port's stored declaration, or that of a port renamed to it, named", async () => {
    const [pending, written] = await stores();
    for (const store of [pending, written]) {
      await store.declare(
        [
          {
            port: "customer.mailer",
            implementation: "mailchimp",
            categories: ["contact", "loyalty"],
          },
          { port: "customer.crm", implementation: "mailchimp", categories: ["contact", "history"] },
        ],
        3,
        "2026-03-01T00:00:00.000Z",
      );
    }
    await writeDeclaration(alone(written), PENDING);
    expect(await readAll(pendingRecipientsStore(pending, async () => [PENDING]))).toEqual(
      await readAll(written),
    );
    expect((await written.declared()).map(({ port, categories }) => [port, categories])).toEqual([
      ["customer.crm", ["contact", "history"]],
      ["customer.newsletter", ["contact", "loyalty", "profile"]],
    ]);
  });

  it("keep a port renamed to one declared already apart while either is behind what it is presumed to hold", async () => {
    const [pending, written] = await stores();
    for (const store of [pending, written]) await store.presumeThrough(8);
    await writeDeclaration(alone(written), PENDING);
    expect(await readAll(pendingRecipientsStore(pending, async () => [PENDING]))).toEqual(
      await readAll(written),
    );
    expect(
      (await written.declared()).map(({ port, categories, caughtUpThrough }) => [
        port,
        categories,
        caughtUpThrough,
      ]),
    ).toEqual([
      ["customer.crm", ["contact"], 0],
      ["customer.mailer", ["contact"], 3],
      ["customer.newsletter", ["contact", "profile"], 5],
    ]);
  });

  it("are the store's as they are once nothing is pending", async () => {
    const [pending, written] = await stores();
    expect(await readAll(pendingRecipientsStore(pending, async () => []))).toEqual(
      await readAll(written),
    );
  });

  it("are in the order the store holds them once it is written, by code point", async () => {
    const pair = [createKeptRecipientStore().store, createKeptRecipientStore().store] as const;
    for (const store of pair) {
      await store.declare(
        [
          { port: "！", implementation: "mailchimp", categories: ["！"] },
          { port: "customer.x", implementation: "mailchimp", categories: ["contact"] },
        ],
        1,
        "2026-03-01T00:00:00.000Z",
      );
      await store.disclose(
        [
          disclosure("p-1", "！", "！"),
          disclosure("p-1", "customer.x", "\u{1F600}"),
          disclosure("p-1", "customer.x", "！"),
        ],
        "2026-03-01T10:00:00.000Z",
      );
    }
    const [pending, written] = pair;
    const declaration: PendingRecipientDeclaration = {
      id: "d-1",
      renames: [{ from: { port: "customer.x" }, to: { port: "\u{1F600}" } }],
      ports: [{ port: "\u{1F600}", implementation: "mailchimp", categories: ["contact"] }],
      position: 1,
      at: "2026-03-02T00:00:00.000Z",
    };
    await writeDeclaration(alone(written), declaration);
    const read = pendingRecipientsStore(pending, async () => [declaration]);
    expect(await read.declared()).toEqual(await written.declared());
    expect(await read.disclosures("p-1")).toEqual(await written.disclosures("p-1"));
    expect(await read.received()).toEqual(await written.received());
    expect(await read.summary()).toEqual(await written.summary());
    expect((await written.declared()).map(({ port }) => port)).toEqual(["！", "\u{1F600}"]);
    expect(await written.received()).toEqual([
      { port: "！", implementation: "mailchimp", categories: ["！"] },
      { port: "\u{1F600}", implementation: "mailchimp", categories: ["！", "\u{1F600}"] },
    ]);
  });

  it("list the persons of a port and of those renamed to it by code point, a page at a time", async () => {
    const { store } = createKeptRecipientStore();
    for (const [person, port] of [
      ["！", "customer.mailer"],
      ["\u{1F600}", "customer.newsletter"],
      ["a", "customer.gone"],
    ] as const) {
      await store.disclose([disclosure(person, port, "contact")], "2026-03-01T10:00:00.000Z");
    }
    const pending = pendingRecipientsStore(store, async () => [PENDING]);
    const pages: string[][] = [];
    let after: string | null = null;
    do {
      const page: readonly string[] = await pending.personsOf({
        port: "customer.newsletter",
        implementation: "mailchimp",
        after,
        limit: 1,
      });
      pages.push([...page]);
      after = page.at(-1) ?? null;
    } while (after !== null && pages.length < 4);
    expect(pages).toEqual([["a"], ["！"], ["\u{1F600}"], []]);
  });

  it("count every person of a port and of those renamed to it, past a page", async () => {
    const [store] = await stores();
    const persons = Array.from(
      { length: 1_001 },
      (_, index) => `q-${String(index).padStart(4, "0")}`,
    );
    await store.disclose(
      persons.map((person) => disclosure(person, "customer.gone", "profile")),
      "2026-03-01T10:00:00.000Z",
    );
    let listed: string[] = [];
    const counting: RecipientStore = {
      ...store,
      personsOf: (args) => {
        listed.push(args.port);
        return store.personsOf(args);
      },
    };
    const summary = await pendingRecipientsStore(counting, async () => [PENDING]).summary();
    expect(summary).toEqual([
      { port: "customer.crm", implementation: "mailchimp", persons: 1 },
      { port: "customer.mz", implementation: "mailchimp", persons: 1 },
      { port: "customer.newsletter", implementation: "mailchimp", persons: 1_004 },
      { port: "customer.zeta", implementation: "mailchimp", persons: 1 },
    ]);
    // Only the ports a rename merges are listed again.
    expect([...new Set(listed)].sort()).toEqual([
      "customer.gone",
      "customer.mailer",
      "customer.newsletter",
    ]);
    listed = [];
    await pendingRecipientsStore(counting, async () => []).summary();
    expect(listed).toEqual([]);
  });
});

const declaration = (
  id: string,
  categories: readonly string[],
  at = "2026-03-02T00:00:00.000Z",
): PendingRecipientDeclaration => ({
  id,
  renames: [],
  ports: [{ port: "customer.crm", implementation: "mailchimp", categories }],
  position: 4,
  at,
});

const categoriesOf = async (storage: Storage) =>
  (await storage.recipients.declared()).map(({ port, categories }) => [port, categories]);

// What `writing` resolves to, the clock moved on between its looks until it does.
const waitedFor = async <T>(
  clock: { advance(milliseconds: number): void },
  writing: Promise<T>,
) => {
  let done = false;
  const settled = writing.finally(() => {
    done = true;
  });
  while (!done) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    clock.advance(DECLARATION_RETRY_MS);
  }
  return settled;
};

describe("writePendingRecipients", () => {
  it("writes each declaration held once, oldest first, and removes them, whoever else writes them at once", async () => {
    const storage = await memory().createStorage();
    const clock = createFixedClock(START);
    const pending = localPendingRecipients();
    await pending.add(declaration("d-1", ["contact"]));
    await pending.add(declaration("d-2", ["contact", "profile"]));
    let declared = 0;
    const counting: Storage = {
      ...storage,
      transact: (work) =>
        storage.transact((transaction) =>
          work({
            ...transaction,
            recipients: {
              ...transaction.recipients,
              declare: (...args) => {
                declared += 1;
                return transaction.recipients.declare(...args);
              },
            },
          }),
        ),
    };
    const results = await waitedFor(
      clock,
      Promise.all([
        writePendingRecipients({ storage: counting, pending, clock, wait: true }),
        writePendingRecipients({ storage: counting, pending, clock, wait: true }),
      ]),
    );
    expect(results).toEqual([true, true]);
    expect(declared).toBe(2);
    expect(pending.held()).toEqual([]);
    expect(await categoriesOf(storage)).toEqual([["customer.crm", ["contact", "profile"]]]);
    // Written already: a writer that still held them writes nothing again.
    const stale = localPendingRecipients();
    await stale.add(declaration("d-1", ["contact"]));
    expect(
      await writePendingRecipients({ storage: counting, pending: stale, clock, wait: false }),
    ).toBe(true);
    expect(declared).toBe(2);
    expect(stale.held()).toEqual([]);
    expect(await categoriesOf(storage)).toEqual([["customer.crm", ["contact", "profile"]]]);
  });

  it("stops at one another instance is writing, writing none after it, and waits for it when told to", async () => {
    const storage = await memory().createStorage();
    const clock = createFixedClock(START);
    const pending = localPendingRecipients();
    await pending.add(declaration("d-1", ["contact"]));
    await pending.add(declaration("d-2", ["contact", "profile"]));
    const claimId = await storage.inboxLedger.tryClaim({
      handler: RECIPIENT_DECLARATION_HANDLER,
      eventId: "d-1",
      now: clock.now(),
      leaseMs: DECLARATION_LEASE_MS,
    });
    expect(await writePendingRecipients({ storage, pending, clock, wait: false })).toBe(false);
    expect(pending.held().map(({ id }) => id)).toEqual(["d-1", "d-2"]);
    expect(await storage.recipients.declared()).toEqual([]);
    const waiting = writePendingRecipients({ storage, pending, clock, wait: true });
    // The other instance writes it meanwhile.
    await storage.transact(async (transaction) => {
      await writeDeclaration(transaction, declaration("d-1", ["contact"]));
      await transaction.inboxLedger.complete({
        handler: RECIPIENT_DECLARATION_HANDLER,
        eventId: "d-1",
        claimId: claimId as string,
      });
    });
    expect(await waitedFor(clock, waiting)).toBe(true);
    expect(pending.held()).toEqual([]);
    expect(await categoriesOf(storage)).toEqual([["customer.crm", ["contact", "profile"]]]);
  });

  it("writes one whose writer crashed once its lease ended, and lets another write one whose write failed at once", async () => {
    const storage = await memory().createStorage();
    const clock = createFixedClock(START);
    const pending = localPendingRecipients();
    await pending.add(declaration("d-1", ["contact"]));
    await storage.inboxLedger.tryClaim({
      handler: RECIPIENT_DECLARATION_HANDLER,
      eventId: "d-1",
      now: clock.now(),
      leaseMs: DECLARATION_LEASE_MS,
    });
    const waiting = writePendingRecipients({ storage, pending, clock, wait: true });
    expect(await waitedFor(clock, waiting)).toBe(true);
    expect(await categoriesOf(storage)).toEqual([["customer.crm", ["contact"]]]);

    await pending.add(declaration("d-2", ["profile"]));
    const failing: Storage = {
      ...storage,
      transact: () => Promise.reject(new Error("the database is down")),
    };
    await expect(
      writePendingRecipients({ storage: failing, pending, clock, wait: false }),
    ).rejects.toThrow("the database is down");
    expect(
      await storage.inboxLedger.get({ handler: RECIPIENT_DECLARATION_HANDLER, eventId: "d-2" }),
    ).toMatchObject({ status: "failed", lastError: DECLARATION_FAILED });
    expect(await writePendingRecipients({ storage, pending, clock, wait: false })).toBe(true);
    expect(await categoriesOf(storage)).toEqual([["customer.crm", ["contact", "profile"]]]);
  });

  it("reads through a storage only those it has not written, in its transactions too", async () => {
    const storage = await memory().createStorage();
    const clock = createFixedClock(START);
    const held = [declaration("d-1", ["contact"]), declaration("d-2", ["contact", "profile"])];
    const reading = withPendingDeclarations(storage, () => held);
    expect(await categoriesOf(reading)).toEqual([["customer.crm", ["contact", "profile"]]]);
    const first = localPendingRecipients();
    await first.add(held[0] as PendingRecipientDeclaration);
    await writePendingRecipients({ storage, pending: first, clock, wait: false });
    await storage.recipients.rename({
      from: { port: "customer.crm" },
      to: { port: "customer.kept" },
    });
    // The first written, then renamed: it declares the port no more.
    expect(
      await categoriesOf(
        withPendingDeclarations(storage, () => [held[0] as PendingRecipientDeclaration]),
      ),
    ).toEqual([["customer.kept", ["contact"]]]);
    const both = [
      ["customer.crm", ["contact", "profile"]],
      ["customer.kept", ["contact"]],
    ];
    expect(await categoriesOf(reading)).toEqual(both);
    expect(
      await reading.transact(async (transaction) =>
        (await transaction.recipients.declared()).map(({ categories }) => categories),
      ),
    ).toEqual(both.map(([, categories]) => categories));
    const all = localPendingRecipients();
    for (const each of held) await all.add(each);
    await writePendingRecipients({ storage, pending: all, clock, wait: false });
    expect(await categoriesOf(reading)).toEqual(both);
    expect(await categoriesOf(withPendingDeclarations(storage, () => []))).toEqual(
      await categoriesOf(reading),
    );
  });
});

describe("localPendingRecipients", () => {
  it("holds what is added, in order, until removed", async () => {
    const pending = localPendingRecipients();
    await pending.refresh();
    expect(pending.held()).toEqual([]);
    await pending.add(declaration("d-1", ["contact"]));
    await pending.add(declaration("d-2", ["profile"]));
    await pending.remove(["d-1", "d-9"]);
    expect(pending.held().map(({ id }) => id)).toEqual(["d-2"]);
  });
});
