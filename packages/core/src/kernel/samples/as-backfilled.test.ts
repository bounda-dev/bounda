import { describe, expect, it } from "vitest";
import { testSealedValue } from "../../adapter/testing/fixtures.ts";
import type { PersonalMarks } from "../personal-data/marks.ts";
import { olderShapeThrough } from "../personal-data/older-shapes.ts";
import { statePersonOf } from "../personal-data/process-state.ts";
import { asBackfilled } from "./as-backfilled.ts";

type Upcast = (payload: Record<string, unknown>) => unknown;

const marks: PersonalMarks = { person: "contact", fields: ["phone"], categories: {} };

const personIn = (fields: Readonly<Record<string, unknown>>, { person }: PersonalMarks) =>
  person === null ? "stream" : typeof fields[person] === "string" ? String(fields[person]) : null;

const through = (...upcasts: Upcast[]) => olderShapeThrough(upcasts, {});

// The first version named the contact `who` and the phone `tel`.
const renamed = through(({ who, tel, ...rest }) => ({ ...rest, contact: who, phone: tel }));

describe("asBackfilled", () => {
  it("reads as null what the marks seal by its name, and names whom they name", () => {
    expect(
      asBackfilled({
        held: { note: "hi", contact: "p-1", phone: "+34600" },
        marks,
        shape: null,
        personIn,
      }),
    ).toEqual({ held: { note: "hi", contact: "p-1", phone: null }, persons: ["p-1"] });
  });

  it("reads as null what an older shape carries into a marked field, and names whom either shape names", () => {
    expect(
      asBackfilled({
        held: { note: "hi", who: "p-1", tel: "+34600", contact: "p-0" },
        marks,
        shape: through(({ who, tel, contact: _, ...rest }) => ({
          ...rest,
          contact: who,
          phone: tel,
        })),
        personIn,
      }),
    ).toEqual({
      held: { note: "hi", who: "p-1", tel: null, contact: "p-0" },
      persons: ["p-0", "p-1"],
    });
  });

  it("reads as null a field the upcasts read in none of the ways tried, where they mark one", () => {
    const known: Readonly<Record<string, string>> = { gold: "G" };
    const strict = through(({ plan, ...rest }) => {
      const code = known[String(plan)];
      if (code === undefined) throw new Error("Unknown plan");
      return { ...rest, code };
    });
    const held = { plan: "gold", note: "hi" };
    expect(asBackfilled({ held, marks, shape: strict, personIn }).held).toEqual({
      plan: null,
      note: "hi",
    });
    expect(
      asBackfilled({ held, marks: { ...marks, fields: [] }, shape: strict, personIn }).held,
    ).toEqual(held);
  });

  it("keeps what feeds only unmarked fields, and leaves sealed values and nulls as they are", () => {
    const sealed = testSealedValue("p-1", "1");
    expect(
      asBackfilled({
        held: { note: "hi", who: "p-1", tel: sealed, extra: null },
        marks,
        shape: renamed,
        personIn,
      }),
    ).toEqual({ held: { note: "hi", who: "p-1", tel: sealed, extra: null }, persons: ["p-1"] });
  });

  it("reads as null every value of one its upcasts throw on but the ids of whom its stored shape names", () => {
    const throwing = through(() => {
      throw new Error("No contact to lift");
    });
    const held = { contact: "p-1", owner: "p-1", tel: "+34600", phone: "+34611", seats: 3 };
    expect(asBackfilled({ held, marks, shape: throwing, personIn })).toEqual({
      held: { contact: "p-1", owner: "p-1", tel: null, phone: null, seats: null },
      persons: ["p-1"],
    });
    expect(
      asBackfilled({ held: { tel: "+34600" }, marks, shape: throwing, personIn }).held,
    ).toEqual({ tel: null });
  });

  it("names the instance of a state its upcasts throw on while any field holds a value", () => {
    const throwing = through(() => {
      throw new Error("No phone to lift");
    });
    const byInstance = (fields: Readonly<Record<string, unknown>>, of: PersonalMarks) =>
      statePersonOf({ marks: of, state: fields, instanceId: "p-1" });
    const instance = { ...marks, person: null };
    expect(
      asBackfilled({
        held: { tel: "+34600" },
        marks: instance,
        shape: throwing,
        personIn: byInstance,
      }),
    ).toEqual({ held: { tel: null }, persons: ["p-1"] });
    expect(
      asBackfilled({ held: { tel: null }, marks: instance, shape: throwing, personIn: byInstance })
        .persons,
    ).toEqual([]);
  });

  it("keeps as stored one its upcasts throw on where its marks mark no field", () => {
    const throwing = through(() => {
      throw new Error("No contact to lift");
    });
    const held = { contact: "p-1", tel: "+34600" };
    expect(
      asBackfilled({ held, marks: { ...marks, fields: [] }, shape: throwing, personIn }),
    ).toEqual({ held, persons: ["p-1"] });
  });

  it("reads through sealed values unopened where the upcasts cannot read them null", () => {
    const sealed = testSealedValue("p-2", "1");
    const sized = through(({ who, note, tel, ...rest }) => ({
      ...rest,
      contact: who,
      phone: tel,
      size: (note as { readonly length?: number }).length ?? 0,
    }));
    expect(
      asBackfilled({
        held: { who: "p-1", note: sealed, tel: "+34600" },
        marks,
        shape: sized,
        personIn,
      }),
    ).toEqual({ held: { who: "p-1", note: sealed, tel: null }, persons: ["p-1"] });
  });

  it("leaves a record its marks do not reach as it is, naming nobody", () => {
    const held = { phone: "+34600" };
    expect(asBackfilled({ held, marks: null, shape: renamed, personIn })).toEqual({
      held,
      persons: [],
    });
    expect(asBackfilled({ held: "text", marks, shape: null, personIn })).toEqual({
      held: "text",
      persons: [],
    });
  });

  it("names nobody where neither shape names a person", () => {
    expect(asBackfilled({ held: { note: "hi" }, marks, shape: renamed, personIn }).persons).toEqual(
      [],
    );
  });
});
