import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { SealedValue } from "../../adapter/storage/personal-key-store.ts";
import { testSealedValue } from "../../adapter/testing/fixtures.ts";
import type { CommandOf } from "../aggregate/runtime.ts";
import type { StoredCommand } from "../command/stored-commands.ts";
import { type CommandRewrite, planCommandRewrite, rewriteCommand } from "./command-rewrite.ts";
import type { OpenedPayload } from "./commands.ts";
import { createDisposableKey, isSealed, seal, unseal } from "./crypto.ts";
import type { Envelopes } from "./event-store.ts";
import { commandPlaces } from "./places.ts";

const commandOf = (
  upcasts: readonly ((payload: never) => unknown)[] | CommandOf["command"]["upcasts"],
  person: string | null = "customerId",
): CommandOf =>
  ({
    aggregate: {},
    command: {
      type: "NotifyCustomer",
      schema: z.object({ customerId: z.string(), name: z.string(), email: z.string() }),
      personal: { person, fields: ["name", "email"], categories: { email: "contact" } },
      upcasts,
      schemaVersion: upcasts.length + 1,
    },
  }) as unknown as CommandOf;

const stored: StoredCommand = {
  dedupeKey: "command:c",
  type: "RemindCustomer",
  aggregateId: "o-1",
  timestamp: "2026-06-01T00:00:00.000Z",
  schemaVersion: 1,
  persons: [],
};

const ADA = testSealedValue("c-1", "1");

const sealedIn = (category: string, sealed: SealedValue): SealedValue => ({
  $personal: { ...sealed.$personal, category },
});
const ADA_IN_CONTACT = sealedIn("contact", ADA);

const opened = (payload: object, envelopes: Envelopes = {}): OpenedPayload => ({
  payload,
  forgotten: false,
  opened: [],
  envelopes,
});

const renaming = commandOf([({ mail, ...rest }: { mail: unknown }) => ({ ...rest, email: mail })]);

describe("planCommandRewrite", () => {
  it("brings the payload to its current shape, sealing what the marks name there for the person it names, and keeps an envelope passed along as it is", () => {
    const plan = planCommandRewrite({
      of: renaming,
      stored,
      payload: { customerId: "c-1", name: ADA, mail: "ada@example.com" },
      opened: opened(
        { customerId: "c-1", name: "Ada", mail: "ada@example.com" },
        { name: { person: "c-1", category: "default" } },
      ),
    }) as CommandRewrite;
    expect(plan).toEqual({
      person: "c-1",
      persons: ["c-1"],
      schemaVersion: 2,
      renamed: {},
      places: expect.any(Function),
      leaving: expect.any(Set),
      sealing: [
        {
          field: "email",
          person: "c-1",
          category: "contact",
          from: [],
          sealedIn: [],
          namedAs: expect.any(Function),
        },
      ],
      current: { customerId: "c-1", name: ADA, email: "ada@example.com" },
    });
    // What it went by, which the ledger may tell of though the command knows it no more.
    expect(plan.sealing[0]?.namedAs?.()).toEqual([["mail", "email"]]);
  });

  it("seals a value made from one sealed for someone else for them, a sealed value never changing person", () => {
    const lowered = commandOf([
      ({ mail, ...rest }: { mail: string }) => ({ ...rest, email: mail.toLowerCase() }),
    ]);
    expect(
      planCommandRewrite({
        of: lowered,
        stored,
        payload: { customerId: "c-1", mail: testSealedValue("c-9", "9") },
        opened: opened(
          { customerId: "c-1", mail: "ADA@example.com" },
          { mail: { person: "c-9", category: "contact" } },
        ),
      }),
    ).toMatchObject({
      person: "c-1",
      persons: ["c-1", "c-9"],
      sealing: [
        {
          field: "email",
          person: "c-9",
          category: "contact",
          from: [testSealedValue("c-9", "9").$personal.key],
          sealedIn: ["default"],
          stored: ["mail"],
        },
      ],
      current: { customerId: "c-1", email: "ada@example.com" },
    });
  });

  it("follows the value a field copies, not the one that only decides whether it is there", () => {
    const guarded = commandOf([
      ({ mail, note, customerId }: { mail: string; note: unknown; customerId: string }) => ({
        customerId,
        email: typeof note === "string" ? mail : null,
      }),
    ]);
    const [mail, note] = [testSealedValue("c-1", "1"), testSealedValue("c-1", "2")];
    const own = { person: "c-1", category: "contact" };
    expect(
      planCommandRewrite({
        of: guarded,
        stored,
        payload: { customerId: "c-1", mail, note },
        opened: opened(
          { customerId: "c-1", mail: "ada@example.com", note: "subscribed" },
          { mail: own, note: own },
        ),
      }),
    ).toMatchObject({ sealing: [{ field: "email", from: [mail.$personal.key] }] });
  });

  it("moves an envelope passed along to the category the marks have its field in, for whom it was sealed, renamed or not", () => {
    const sealed = sealedIn("cards", testSealedValue("c-9", "9"));
    const noting = commandOf([(payload: object) => ({ ...payload, note: "hi" })]);
    for (const [of, field] of [
      [renaming, "mail"],
      [noting, "email"],
    ] as const) {
      expect(
        planCommandRewrite({
          of,
          stored,
          payload: { customerId: "c-1", name: ADA, [field]: sealed },
          opened: opened(
            { customerId: "c-1", name: "Ada", [field]: "ada@example.com" },
            {
              name: { person: "c-1", category: "default" },
              [field]: { person: "c-9", category: "cards" },
            },
          ),
        }),
      ).toMatchObject({
        persons: ["c-1", "c-9"],
        renamed: {},
        sealing: [
          {
            field: "email",
            person: "c-9",
            category: "contact",
            from: [sealed.$personal.key],
            sealedIn: ["cards"],
          },
        ],
        current: { customerId: "c-1", name: ADA, email: "ada@example.com" },
      });
    }
  });

  it("tells the keys the values that move leave, but one a field declared unmarked is made of too", () => {
    const sealed = sealedIn("cards", ADA);
    const linked = (upcast: (payload: { mail: string }) => object) => {
      const of = commandOf([upcast as never]);
      const schema = z.object({ customerId: z.string(), email: z.string(), link: z.string() });
      return { ...of, command: { ...of.command, schema } } as CommandOf;
    };
    const planOf = (upcast: (payload: { mail: string }) => object) =>
      planCommandRewrite({
        of: linked(upcast),
        stored,
        payload: { customerId: "c-1", mail: sealed },
        opened: opened(
          { customerId: "c-1", mail: "ada@example.com" },
          { mail: { person: "c-1", category: "cards" } },
        ),
      });
    expect(planOf(({ mail, ...rest }) => ({ ...rest, email: mail }))).toMatchObject({
      leaving: new Set([sealed.$personal.key]),
    });
    expect(
      planOf(({ mail, ...rest }) => ({ ...rest, email: mail, link: `mailto:${mail}` })),
    ).toMatchObject({ leaving: new Set() });
  });

  it("leaves in the clear an unmarked field that goes by a name every object has, and leaves it out where no schema declares it", () => {
    const schema = z.object({
      customerId: z.string(),
      constructor: z.string(),
      email: z.string(),
    } as Record<string, z.ZodString>);
    const declaring = { ...renaming, command: { ...renaming.command, schema } } as CommandOf;
    const planOf = (of: CommandOf) =>
      planCommandRewrite({
        of,
        stored,
        payload: { customerId: "c-1", constructor: "Ferrari", mail: "ada@example.com" },
        opened: opened({ customerId: "c-1", constructor: "Ferrari", mail: "ada@example.com" }),
      });
    expect(planOf(renaming)).toMatchObject({ sealing: [{ field: "email" }] });
    expect(Object.keys((planOf(renaming) as { current: object }).current)).toEqual([
      "customerId",
      "email",
    ]);
    expect(planOf(declaring)).toMatchObject({
      renamed: {},
      sealing: [{ field: "email" }],
      current: { constructor: "Ferrari", email: "ada@example.com" },
    });
  });

  it("writes in the clear, as the command's code writes it now, a value made from a sealed one in a field the schema declares unmarked", () => {
    const labelled = commandOf([
      ({ mail }: { mail: string }) => ({
        customerId: mail.split("@")[0],
        label: mail.toUpperCase(),
        email: mail,
      }),
    ]);
    const of = {
      ...labelled,
      command: {
        ...labelled.command,
        schema: z.object({ customerId: z.string(), label: z.string(), email: z.string() }),
      },
    } as CommandOf;
    expect(
      planCommandRewrite({
        of,
        stored,
        payload: { mail: testSealedValue("c-9", "9") },
        opened: opened(
          { mail: "c-1@example.com" },
          { mail: { person: "c-9", category: "contact" } },
        ),
      }),
    ).toEqual({
      person: "c-1",
      persons: ["c-1", "c-9"],
      schemaVersion: 2,
      renamed: {},
      places: expect.any(Function),
      leaving: expect.any(Set),
      sealing: [
        {
          field: "email",
          person: "c-9",
          category: "contact",
          from: [testSealedValue("c-9", "9").$personal.key],
          sealedIn: ["default"],
          stored: ["mail"],
        },
      ],
      current: { customerId: "c-1", label: "C-1@EXAMPLE.COM", email: "c-1@example.com" },
    });
  });

  it("keeps in its envelope an object that holds what no schema declares, and leaves that out of one held in the clear", () => {
    const of = {
      ...renaming,
      command: {
        ...renaming.command,
        schema: z.object({
          customerId: z.string(),
          email: z.string(),
          contact: z.object({ phone: z.string() }),
          other: z.object({ phone: z.string() }),
        }),
      },
    } as CommandOf;
    const held = { phone: "600", address: "Gran Via 1" };
    expect(
      planCommandRewrite({
        of,
        stored,
        payload: { customerId: "c-1", mail: "ada@example.com", contact: ADA, other: held },
        opened: opened(
          { customerId: "c-1", mail: "ada@example.com", contact: held, other: held },
          { contact: { person: "c-1", category: "default" } },
        ),
      }),
    ).toMatchObject({ current: { contact: ADA, other: { phone: "600" } } });
    const plan = planCommandRewrite({
      of,
      stored,
      payload: { customerId: "c-1", mail: "ada@example.com", other: held },
      opened: opened({ customerId: "c-1", mail: "ada@example.com", other: held }),
    });
    expect((plan as { current: object }).current).toEqual({
      customerId: "c-1",
      email: "ada@example.com",
      other: { phone: "600" },
    });
  });

  it("writes a payload whose upcasts join the values of several persons in a field no schema declares", () => {
    const theirs = testSealedValue("c-2", "2");
    const joining = commandOf([
      ({ mail, backup, ...rest }: { mail: unknown; backup: unknown }) => ({
        ...rest,
        email: mail,
        both: `${mail} or ${backup}`,
      }),
    ]);
    expect(
      planCommandRewrite({
        of: joining,
        stored,
        payload: { customerId: "c-1", mail: ADA, backup: theirs },
        opened: opened(
          { customerId: "c-1", mail: "ada@example.com", backup: "bob@example.com" },
          {
            mail: { person: "c-1", category: "contact" },
            backup: { person: "c-2", category: "contact" },
          },
        ),
      }),
    ).toMatchObject({
      current: { customerId: "c-1", email: "ada@example.com" },
      leaving: new Set([ADA.$personal.key, theirs.$personal.key]),
    });
  });

  it("leaves as stored a payload a field of whose current shape the values of several persons feed", () => {
    const joining = commandOf([
      ({ mail, backup, ...rest }: { mail: unknown; backup: unknown }) => ({
        ...rest,
        email: `${mail} or ${backup}`,
      }),
    ]);
    expect(
      planCommandRewrite({
        of: joining,
        stored,
        payload: { customerId: "c-1", mail: ADA, backup: testSealedValue("c-2", "2") },
        opened: opened(
          { customerId: "c-1", mail: "ada@example.com", backup: "bob@example.com" },
          {
            mail: { person: "c-1", category: "contact" },
            backup: { person: "c-2", category: "contact" },
          },
        ),
      }),
    ).toEqual({ left: "shared", fields: ["email"] });
  });

  it("reseals a value its upcasts pass along sealed but change once it is opened", () => {
    const trimming = commandOf([
      ({ mail, ...rest }: { mail: unknown }) => ({
        ...rest,
        email: typeof mail === "string" ? mail.trim() : mail,
      }),
    ]);
    expect(
      planCommandRewrite({
        of: trimming,
        stored,
        payload: { customerId: "c-1", mail: ADA },
        opened: opened(
          { customerId: "c-1", mail: " ada@example.com " },
          { mail: { person: "c-1", category: "contact" } },
        ),
      }),
    ).toEqual({
      person: "c-1",
      persons: ["c-1"],
      schemaVersion: 2,
      renamed: {},
      places: expect.any(Function),
      leaving: expect.any(Set),
      sealing: [
        {
          field: "email",
          person: "c-1",
          category: "contact",
          from: [ADA.$personal.key],
          sealedIn: ["default"],
          stored: ["mail"],
        },
      ],
      current: { customerId: "c-1", email: "ada@example.com" },
    });
  });

  it("seals for whom its envelope names a value of a command that names nobody, leaving out what no schema declares and what the upcasts leave undefined", () => {
    const noting = commandOf([
      ({ mail }: { mail: string }) => ({ email: mail.toLowerCase(), name: undefined, note: "hi" }),
    ]);
    expect(
      planCommandRewrite({
        of: noting,
        stored,
        payload: { mail: testSealedValue("c-9", "9") },
        opened: opened(
          { mail: "ADA@example.com" },
          { mail: { person: "c-9", category: "contact" } },
        ),
      }),
    ).toEqual({
      person: "c-9",
      persons: ["c-9"],
      schemaVersion: 2,
      renamed: {},
      places: expect.any(Function),
      leaving: expect.any(Set),
      sealing: [
        {
          field: "email",
          person: "c-9",
          category: "contact",
          from: [testSealedValue("c-9", "9").$personal.key],
          sealedIn: ["default"],
          stored: ["mail"],
        },
      ],
      current: { email: "ada@example.com", name: undefined },
    });
  });

  it("leaves a payload whose upcasts throw, and one that holds nothing in the clear its marks name now, nor in another category than they do", () => {
    const error = new Error("cannot read it");
    const throwing = commandOf([
      () => {
        throw error;
      },
    ]);
    const payload = { customerId: "c-1", mail: "ada@example.com" };
    expect(planCommandRewrite({ of: throwing, stored, payload, opened: opened(payload) })).toEqual({
      left: "throws",
      error,
    });
    expect(
      planCommandRewrite({
        of: renaming,
        stored,
        payload: { customerId: "c-1", mail: ADA_IN_CONTACT },
        opened: opened(payload, { mail: { person: "c-1", category: "contact" } }),
      }),
    ).toBeNull();
    expect(
      planCommandRewrite({
        of: renaming,
        stored,
        payload,
        opened: { ...opened(payload), forgotten: true },
      }),
    ).toBeNull();
    const unmarked = {
      ...renaming,
      command: { ...renaming.command, personal: null },
    } as unknown as CommandOf;
    expect(
      planCommandRewrite({ of: unmarked, stored, payload, opened: opened(payload) }),
    ).toBeNull();
    expect(
      planCommandRewrite({ of: commandOf([() => null]), stored, payload, opened: opened(payload) }),
    ).toBeNull();
  });

  it("names a value no person seals it for unsealable", () => {
    const payload = { mail: "ada@example.com" };
    expect(planCommandRewrite({ of: renaming, stored, payload, opened: opened(payload) })).toBe(
      "unsealable",
    );
    expect(
      planCommandRewrite({
        of: commandOf(renaming.command.upcasts, null),
        stored,
        payload,
        opened: opened(payload),
      }),
    ).toMatchObject({ person: "o-1", sealing: [{ field: "email", person: "o-1" }] });
  });
});

const places = commandPlaces({ ...stored, persons: [{ person: "c-1" }, { person: "c-9" }] });

describe("rewriteCommand", () => {
  it("seals each value under the key chosen for it, naming whom it is sealed for", async () => {
    const key = await createDisposableKey();
    const chosen: string[] = [];
    const written = await rewriteCommand(
      {
        person: "c-1",
        persons: ["c-1", "c-9"],
        schemaVersion: 2,
        places,
        renamed: {},
        leaving: new Set(),
        sealing: [
          { field: "name", person: "c-1", category: "contact", from: [] },
          {
            field: "email",
            person: "c-1",
            category: "contact",
            from: ["k"],
            sealedIn: ["cards"],
          },
          { field: "phone", person: "c-9", category: "contact", from: [] },
        ],
        current: {
          customerId: "c-1",
          name: "Ada",
          email: "ada@example.com",
          phone: "600",
          old: ADA,
        },
      },
      async ({ field, person, category, from }) => {
        chosen.push(`${field}:${person}:${category}:${from}`);
        return { key, discarded: person === "c-9" };
      },
      async () => null,
    );
    expect(chosen).toEqual(["name:c-1:contact:", "email:c-1:contact:k", "phone:c-9:contact:"]);
    expect(written.discarded).toBe(true);
    expect(written.payload.email).toMatchObject({ $personal: { before: ["cards"] } });
    expect(written.payload.name).not.toHaveProperty(["$personal", "before"]);
    const kept = await rewriteCommand(
      {
        person: "c-1",
        persons: ["c-1"],
        schemaVersion: 2,
        places,
        renamed: {},
        leaving: new Set(),
        sealing: [],
        current: { old: ADA },
      },
      async () => ({ key, discarded: true }),
      async () => null,
    );
    expect(kept).toEqual({
      payload: { old: ADA },
      sealedFor: [{ person: "c-1", fingerprint: ADA.$personal.key }],
      discarded: false,
    });
    expect(written.payload.customerId).toBe("c-1");
    for (const field of ["name", "email", "phone", "old"]) {
      expect(isSealed(written.payload[field])).toBe(true);
    }
    expect(
      await unseal({ key, sealed: written.payload.phone as SealedValue, ...places("phone") }),
    ).toBe("600");
    expect(written.sealedFor).toEqual([
      { person: "c-1", fingerprint: key.fingerprint },
      { person: "c-9", fingerprint: key.fingerprint },
      { person: "c-1", fingerprint: ADA.$personal.key },
    ]);
  });

  it("seals anew, under the key it has, a value its command keeps in a field of another name", async () => {
    const key = await createDisposableKey();
    const seal1 = (field: string, value: string) =>
      seal({ key, place: places(field).place, person: "c-1", category: "contact", value });
    const [mail, gone] = [await seal1("mail", "ada@example.com"), await seal1("tel", "600")];
    const asked: unknown[] = [];
    const { payload, sealedFor, discarded } = await rewriteCommand(
      {
        person: "c-1",
        persons: ["c-1"],
        schemaVersion: 2,
        places,
        sealing: [],
        current: { email: mail, phone: gone },
        leaving: new Set(),
        renamed: { email: { sealed: mail, from: "mail" }, phone: { sealed: gone, from: "tel" } },
      },
      async () => {
        throw new Error("nothing to choose a key for");
      },
      async (sealed, at) => {
        asked.push(at);
        return sealed === gone ? null : { value: await unseal({ key, sealed, ...at }), key };
      },
    );
    expect(asked).toEqual([places("mail"), places("tel")]);
    const moved = payload.email as SealedValue;
    expect(moved.$personal).toMatchObject({ category: "contact", key: key.fingerprint });
    expect(await unseal({ key, sealed: moved, ...places("email") })).toBe("ada@example.com");
    // Whose key is gone opens nowhere, so it stays as it is.
    expect(payload.phone).toEqual(gone);
    expect(sealedFor).toEqual([{ person: "c-1", fingerprint: key.fingerprint }]);
    expect(discarded).toBe(false);
  });
});
