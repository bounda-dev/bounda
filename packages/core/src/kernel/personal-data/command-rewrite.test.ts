import { describe, expect, it } from "vitest";
import { z } from "zod";
import { testSealedValue } from "../../adapter/testing/fixtures.ts";
import type { CommandOf } from "../aggregate/runtime.ts";
import type { StoredCommand } from "../command/stored-commands.ts";
import { planCommandRewrite, rewriteCommand } from "./command-rewrite.ts";
import type { OpenedPayload } from "./commands.ts";
import { createDisposableKey, isSealed } from "./crypto.ts";
import type { Envelopes } from "./event-store.ts";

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
  type: "RemindCustomer",
  aggregateId: "o-1",
  timestamp: "2026-06-01T00:00:00.000Z",
  schemaVersion: 1,
};

const ADA = testSealedValue("c-1", "1");

const opened = (payload: object, envelopes: Envelopes = {}): OpenedPayload => ({
  payload,
  forgotten: false,
  opened: [],
  envelopes,
});

const renaming = commandOf([({ mail, ...rest }: { mail: unknown }) => ({ ...rest, email: mail })]);

describe("planCommandRewrite", () => {
  it("brings the payload to its current shape, sealing what the marks name there for the person it names, and keeps an envelope passed along as it is", () => {
    expect(
      planCommandRewrite({
        of: renaming,
        stored,
        payload: { customerId: "c-1", name: ADA, mail: "ada@example.com" },
        opened: opened(
          { customerId: "c-1", name: "Ada", mail: "ada@example.com" },
          { name: { person: "c-1", category: "default" } },
        ),
      }),
    ).toEqual({
      person: "c-1",
      persons: ["c-1"],
      schemaVersion: 2,
      sealing: [{ field: "email", person: "c-1", category: "contact", from: [] }],
      current: { customerId: "c-1", name: ADA, email: "ada@example.com" },
    });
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

  it("seals in the default category a value made from a sealed one where no schema declares a field", () => {
    const legacy = commandOf([
      ({ mail, ...rest }: { mail: unknown }) => ({ ...rest, email: mail, contact: `${mail}` }),
    ]);
    expect(
      planCommandRewrite({
        of: legacy,
        stored,
        payload: { customerId: "c-1", mail: ADA },
        opened: opened(
          { customerId: "c-1", mail: "ada@example.com" },
          { mail: { person: "c-1", category: "contact" } },
        ),
      }),
    ).toMatchObject({
      sealing: [
        { field: "contact", person: "c-1", category: "default", from: [ADA.$personal.key] },
      ],
      current: { customerId: "c-1", email: ADA, contact: "ada@example.com" },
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
      sealing: [
        {
          field: "email",
          person: "c-9",
          category: "contact",
          from: [testSealedValue("c-9", "9").$personal.key],
        },
      ],
      current: { customerId: "c-1", label: "C-1@EXAMPLE.COM", email: "c-1@example.com" },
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
      sealing: [{ field: "email", person: "c-1", category: "contact", from: [ADA.$personal.key] }],
      current: { customerId: "c-1", email: "ada@example.com" },
    });
  });

  it("seals for whom its envelope names a value of a command that names nobody, leaving in the clear what nothing marks or feeds and out what the upcasts leave undefined", () => {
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
      sealing: [
        {
          field: "email",
          person: "c-9",
          category: "contact",
          from: [testSealedValue("c-9", "9").$personal.key],
        },
      ],
      current: { email: "ada@example.com", name: undefined, note: "hi" },
    });
  });

  it("leaves a payload whose upcasts throw, and one that holds nothing in the clear its marks name now", () => {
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
        payload: { customerId: "c-1", mail: ADA },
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

describe("rewriteCommand", () => {
  it("seals each value under the key chosen for it, naming whom it is sealed for", async () => {
    const key = await createDisposableKey();
    const chosen: string[] = [];
    const written = await rewriteCommand(
      {
        person: "c-1",
        persons: ["c-1", "c-9"],
        schemaVersion: 2,
        sealing: [
          { field: "name", person: "c-1", category: "contact", from: [] },
          { field: "email", person: "c-1", category: "contact", from: ["k"] },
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
    );
    expect(chosen).toEqual(["name:c-1:contact:", "email:c-1:contact:k", "phone:c-9:contact:"]);
    expect(written.discarded).toBe(true);
    const kept = await rewriteCommand(
      { person: "c-1", persons: ["c-1"], schemaVersion: 2, sealing: [], current: { old: ADA } },
      async () => ({ key, discarded: true }),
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
    expect(written.sealedFor).toEqual([
      { person: "c-1", fingerprint: key.fingerprint },
      { person: "c-9", fingerprint: key.fingerprint },
      { person: "c-1", fingerprint: ADA.$personal.key },
    ]);
  });
});
