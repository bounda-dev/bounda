import { describe, expect, it } from "vitest";
import type { CommandOf } from "../aggregate/runtime.ts";
import type { StoredCommand } from "../command/stored-commands.ts";
import { commandAsHeld } from "./command-shapes.ts";

const marks = { person: null, fields: ["email"], categories: {} };

const commandOf = (upcasts: readonly ((payload: never) => unknown)[]): CommandOf =>
  ({
    aggregate: {},
    command: {
      type: "NotifyCustomer",
      personal: marks,
      upcasts,
      schemaVersion: upcasts.length + 1,
    },
  }) as unknown as CommandOf;

const stored = (schemaVersion: number): StoredCommand => ({
  type: "RemindCustomer",
  aggregateId: "c-1",
  timestamp: "2026-06-01T00:00:00.000Z",
  schemaVersion,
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
    ).toEqual({ payload, envelopes: { email: contact }, marks });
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
      marks,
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
      marks: { person: null, fields: ["email", "mail", "note"], categories: {} },
    };
    expect(
      commandAsHeld({ of: throwing, stored: stored(1), payload, envelopes: { secret: contact } }),
    ).toEqual(asStored);
    expect(
      commandAsHeld({ of: renaming, stored: stored(3), payload, envelopes: { secret: contact } }),
    ).toEqual(asStored);
  });

  it("reads one this code does not declare as stored, by its envelopes alone", () => {
    const payload = { mail: "ada@example.com" };
    expect(
      commandAsHeld({ of: undefined, stored: stored(1), payload, envelopes: { mail: contact } }),
    ).toEqual({ payload, envelopes: { mail: contact }, marks: null });
  });
});
