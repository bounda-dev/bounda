import { describeNames } from "../../config/ports.ts";
import { ValidationError } from "../../contracts/errors.ts";
import { type Law, saidUnder } from "../laws/law.ts";
import { runtimeText } from "../shared/runtime-text.ts";
import type { ExportedStore } from "./export.ts";

export interface LawsAskedArgs {
  // The laws the app is under.
  readonly declared: readonly Law[];
  // What the caller gave as `laws`, unchecked.
  readonly asked: unknown;
  // The operation, as the refusal names it.
  readonly subject: string;
}

export interface LawsAskedFunction {
  (args: LawsAskedArgs): readonly Law[];
}

// The laws an export is asked under, in the order the app declares them: its own where it is under
// one and none is asked. Throws `ValidationError` for none under several laws, which each say what
// an export holds, and for what is no list of the app's laws, each once. Its text names the app's
// laws and nothing of what was asked, so it is the runtime's own.
export const lawsAsked: LawsAskedFunction = ({ declared, asked, subject }) => {
  if (asked === undefined && declared.length === 1) return declared;
  const names: readonly unknown[] = declared.map(({ name }) => name);
  // Copied, so that a hole is read as the `undefined` it holds, which names no law; and only a
  // list that can name each law once, so that one of nothing but holes costs nothing to refuse.
  const given: readonly unknown[] =
    Array.isArray(asked) && asked.length <= declared.length ? Array.from(asked) : [];
  const named =
    given.length > 0 &&
    given.every((name, index) => names.includes(name) && given.indexOf(name) === index);
  if (!named) {
    const expected = `one or more of ${describeNames(declared.map(({ name }) => name))}, the laws the app is under, each once`;
    throw runtimeText(
      new ValidationError(`${subject} needs the laws the export is asked under: ${expected}`, [
        { path: ["laws"], message: `Expected ${expected}` },
      ]),
    );
  }
  return declared.filter(({ name }) => given.includes(name));
};

export interface StoresUnderFunction {
  (stores: readonly ExportedStore[], laws: readonly Law[]): readonly ExportedStore[];
}

// The stores some of `laws` says keep data under another legal regime than `storage`'s, each with
// what those laws say of it and no other's.
export const storesUnder: StoresUnderFunction = (stores, laws) =>
  stores.flatMap((store) => {
    const said = saidUnder(store.laws, laws);
    return Object.values(said).every(({ transfer }) => transfer === null)
      ? []
      : [{ ...store, laws: said }];
  });
