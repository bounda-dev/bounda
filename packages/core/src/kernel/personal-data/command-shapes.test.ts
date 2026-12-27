import { describe, expect, it } from "vitest";
import type { CommandOf } from "../aggregate/runtime.ts";
import type { StoredCommand } from "../command/stored-commands.ts";
import { commandAsHeld, commandCategoriesOf, movedInCommand } from "./command-shapes.ts";

const marks = { person: null, fields: ["email"], categories: {} };

const commandOf = (
  upcasts: readonly ((payload: never, context: never) => unknown)[],
  personal: object | null = marks,
): CommandOf =>
  ({
    aggregate: {},
    command: {
      type: "NotifyCustomer",
      personal,
      upcasts,
      schemaVersion: upcasts.length + 1,
    },
  }) as unknown as CommandOf;

const stored = (schemaVersion: number): StoredCommand => ({
  dedupeKey: "command:c",
  type: "RemindCustomer",
  aggregateId: "c-1",
  timestamp: "2026-06-01T00:00:00.000Z",
  schemaVersion,
  persons: [],
});

const contact = { person: "c-1", category: "contact" };

const renaming = commandOf([({ mail, ...rest }: { mail: string }) => ({ ...rest, email: mail })]);

describe("commandAsHeld", () => {
  it("reads a command stored in its current shape as it is, with the marks of now", () => {
    const payload = { email: "ada@example.com" };
    expect(
      commandAsHeld({
        of: commandOf([]),
        stored: stored(1),
        payload,
        envelopes: { email: contact },
      }),
    ).toEqual({
      payload,
      envelopes: { email: contact },
      shared: [],
      feeding: new Map(),
      marks,
      unshaped: false,
    });
  });

  it("brings one stored in an older shape to the current one, each envelope standing for the fields its value feeds there", () => {
    expect(
      commandAsHeld({
        of: renaming,
        stored: stored(1),
        payload: { mail: "ada@example.com", note: "ring twice" },
        envelopes: { mail: contact },
      }),
    ).toEqual({
      payload: { note: "ring twice", email: "ada@example.com" },
      envelopes: { email: contact },
      shared: [],
      feeding: new Map([["email", ["mail"]]]),
      marks,
      unshaped: false,
    });
  });

  it("takes an envelope as feeding every field of the current shape where the upcasts cannot tell which", () => {
    const choosy = commandOf([
      ({ mail }: { mail: string }) => {
        if (mail !== "ada@example.com") throw new Error("not Ada");
        return { email: mail, note: "known" };
      },
    ]);
    expect(
      commandAsHeld({
        of: choosy,
        stored: stored(1),
        payload: { mail: "ada@example.com" },
        envelopes: { mail: contact },
      }).envelopes,
    ).toEqual({ email: contact, note: contact });
  });

  it("keeps for a field fed by the stored one of its own name that one's envelope", () => {
    const joining = commandOf([
      ({ first, name }: { first: string; name: string }) => ({ name: `${first} ${name}` }),
    ]);
    const other = { person: "c-9", category: "default" };
    expect(
      commandAsHeld({
        of: joining,
        stored: stored(1),
        payload: { first: "Ada", name: "Lovelace" },
        envelopes: { first: other, name: contact },
      }).envelopes,
    ).toEqual({ name: contact });
  });

  it("names the fields the values of several persons feed, each standing for the person judged with their envelope", () => {
    const joining = commandOf([
      ({ mail, backup }: { mail: string; backup: string }) => ({
        email: mail,
        label: `${mail} or ${backup}`,
      }),
    ]);
    const other = { person: "c-2", category: "default" };
    const held = (person?: string) =>
      commandAsHeld({
        of: joining,
        stored: stored(1),
        payload: { mail: "ada@example.com", backup: "bob@example.com" },
        envelopes: { mail: contact, backup: other },
        ...(person === undefined ? {} : { person }),
      });
    expect(held()).toMatchObject({
      envelopes: { email: contact, label: contact },
      shared: ["label"],
    });
    expect(held("c-2").envelopes).toEqual({ email: contact, label: other });
    expect(held("c-1").envelopes).toEqual({ email: contact, label: contact });
  });

  it("follows a stored payload through the upcasts after its version alone, each told what it upcasts", () => {
    const twice = commandOf([
      ({ mail }: { mail: string }) => ({ email: mail }),
      ({ email }: { email: string }, { timestamp }: { timestamp: string }) => ({
        contact: email,
        since: timestamp.slice(0, 10),
      }),
    ]);
    expect(
      commandAsHeld({
        of: twice,
        stored: stored(2),
        payload: { email: "ada@example.com" },
        envelopes: { email: contact },
      }),
    ).toEqual({
      payload: { contact: "ada@example.com", since: "2026-06-01" },
      envelopes: { contact },
      shared: [],
      feeding: new Map([["contact", ["email"]]]),
      marks,
      unshaped: false,
    });
  });

  it("holds no envelope for a payload its upcasts bring to anything but fields", () => {
    expect(
      commandAsHeld({
        of: commandOf([() => "flat"]),
        stored: stored(1),
        payload: { mail: "ada@example.com" },
        envelopes: { mail: contact },
      }),
    ).toEqual({
      payload: "flat",
      envelopes: {},
      shared: [],
      feeding: new Map(),
      marks,
      unshaped: false,
    });
  });

  it("takes every field in the clear as personal, as stored, where the upcasts throw or newer code stored it", () => {
    const throwing = commandOf([
      () => {
        throw new Error("cannot read it");
      },
    ]);
    const payload = { mail: "ada@example.com", note: "ring twice", secret: "x" };
    const asStored = {
      payload,
      envelopes: { secret: contact },
      shared: [],
      feeding: new Map(),
      marks: { person: null, fields: ["email", "mail", "note"], categories: {} },
      unshaped: true,
    };
    expect(
      commandAsHeld({ of: throwing, stored: stored(1), payload, envelopes: { secret: contact } }),
    ).toEqual(asStored);
    expect(
      commandAsHeld({ of: renaming, stored: stored(3), payload, envelopes: { secret: contact } }),
    ).toEqual(asStored);
    const named = { person: "customerId", fields: ["email"], categories: { email: "contact" } };
    expect(
      commandAsHeld({
        of: commandOf(throwing.command.upcasts, named),
        stored: stored(1),
        payload: { customerId: "c-1" },
        envelopes: {},
      }).marks,
    ).toEqual({ ...named, fields: ["email", "customerId"] });
    expect(
      commandAsHeld({
        of: commandOf(throwing.command.upcasts, null),
        stored: stored(1),
        payload,
        envelopes: { secret: contact },
      }).marks,
    ).toEqual({ person: null, fields: ["mail", "note"], categories: {} });
    expect(
      commandAsHeld({
        of: commandOf(throwing.command.upcasts, null),
        stored: stored(1),
        payload: "flat",
        envelopes: {},
      }).marks,
    ).toEqual({ person: null, fields: [], categories: {} });
  });

  it("reads one this code does not declare as stored, by its envelopes alone", () => {
    const payload = { mail: "ada@example.com" };
    expect(
      commandAsHeld({ of: undefined, stored: stored(1), payload, envelopes: { mail: contact } }),
    ).toEqual({
      payload,
      envelopes: { mail: contact },
      shared: [],
      feeding: new Map(),
      marks: null,
      unshaped: false,
    });
  });
});

describe("commandCategoriesOf", () => {
  const named = {
    person: null,
    fields: ["email", "card"],
    categories: { email: "news", card: "cards" },
  };
  const counted = (
    of: CommandOf | undefined,
    version: number,
    payload: Readonly<Record<string, string>>,
    envelopes: Readonly<Record<string, typeof contact>>,
  ) => {
    const held = commandAsHeld({ of, stored: stored(version), payload, envelopes });
    return commandCategoriesOf({ of, envelopes, held });
  };

  it("counts a field in the category it was sealed in and in the one the command marks it in", () => {
    const of = counted(
      commandOf([], named),
      1,
      { email: "a", card: "4", other: "x" },
      {
        email: contact,
        card: { ...contact, category: "cards" },
      },
    );
    expect([of("email"), of("card"), of("other")]).toEqual([["contact", "news"], ["cards"], []]);
  });

  it("counts it in those its value was sealed in before too", () => {
    const of = counted(
      commandOf([], named),
      1,
      { email: "a" },
      { email: { ...contact, before: ["cards"] } as typeof contact },
    );
    expect(of("email")).toEqual(["contact", "cards", "news"]);
  });

  it("counts a field several stored ones feed in the category of each", () => {
    const joining = commandOf(
      [({ mail, number }: { mail: string; number: string }) => ({ email: `${mail} ${number}` })],
      named,
    );
    const of = counted(
      joining,
      1,
      { mail: "a@b.c", number: "4111" },
      {
        mail: contact,
        number: { ...contact, category: "cards" },
      },
    );
    expect([...of("email")].sort()).toEqual(["cards", "contact", "news"]);
  });

  it("counts every field in each category the command marks while its upcasts cannot read it", () => {
    const throwing = commandOf(
      [
        () => {
          throw new Error("cannot read it");
        },
      ],
      named,
    );
    const of = counted(throwing, 1, { number: "4111" }, {});
    expect(of("number")).toEqual(["news", "cards"]);
  });

  it("counts a field of a command the code removed in the category it was sealed in alone", () => {
    const of = counted(undefined, 1, { email: "a" }, { email: contact });
    expect([of("email"), of("card")]).toEqual([["contact"], []]);
  });
});

describe("movedInCommand", () => {
  const of = commandOf([], {
    person: null,
    fields: ["email", "card"],
    categories: { email: "contact", card: "contact" },
  });

  it("tells what a command holds of a field that moved, and nothing of one that did not", () => {
    expect(
      movedInCommand({
        of,
        stored: stored(1),
        payload: { email: "ada@example.com", card: "4111", note: "x" },
        envelopes: { email: contact, card: { ...contact, category: "cards" } },
      }),
    ).toEqual([{ value: "4111", sealedIn: ["cards", "contact"] }]);
  });

  it("reads nothing where nothing came sealed", () => {
    const unread = commandOf([
      () => {
        throw new Error("not to be asked");
      },
    ]);
    expect(
      movedInCommand({ of: unread, stored: stored(1), payload: { email: "a" }, envelopes: {} }),
    ).toEqual([]);
  });
});
