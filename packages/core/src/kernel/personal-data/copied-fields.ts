import type {
  AcceptedDeclaration,
  AcceptedField,
  AcceptedFieldPlace,
} from "../../adapter/storage/accepted-declaration-store.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { acceptedFieldOf } from "./accepted-declaration.ts";
import type { PersonalCategories } from "./categories.ts";
import { isCopy, lastNamedAt, markedIn, placesOf, sinceMarked } from "./field-moves.ts";

export interface FirstMarkedFunction {
  (declaration: AcceptedDeclaration | null, id: string): string;
}

// When the field was first marked, empty for one the database never accepted.
export const firstMarked: FirstMarkedFunction = (declaration, id) => {
  const field = acceptedFieldOf(declaration, id);
  return (field && placesOf(field)[0]?.acceptedAt) ?? "";
};

export interface HasBesideFunction {
  (declaration: AcceptedDeclaration | null): boolean;
}

export interface MarksBesideFunction {
  // Of the fields whose id starts so, any when left out.
  (declaration: AcceptedDeclaration | null, ids?: string): boolean;
}

// Whether some field was marked since others of its event, command or process, which an upcast may
// make of the value of one of those.
export const marksBeside: MarksBesideFunction = (declaration, ids = "") => {
  const first = new Map<string, string>();
  return Object.keys(declaration?.fields ?? {}).some((id) => {
    if (!id.startsWith(ids)) return false;
    const owner = id.slice(0, id.lastIndexOf(":"));
    const at = firstMarked(declaration, id);
    const known = first.get(owner) ?? at;
    first.set(owner, known);
    return at !== known;
  });
};

// The same of a copy alone.
export const hasBeside: HasBesideFunction = (declaration) =>
  isCopy(declaration) && marksBeside(declaration);

export interface MarkedSinceFunction {
  (
    declaration: AcceptedDeclaration | null,
    id: string,
    // Whether the event has it under that name.
    named: boolean,
    event: Pick<StoredEvent, "timestamp">,
  ): string | null;
}

// When the code first marked a field of an event, `null` where nothing tells, as for one that took
// over another's value before the event was written.
export const markedSince: MarkedSinceFunction = (declaration, id, named, { timestamp }) => {
  const field = acceptedFieldOf(declaration, id);
  const first = field && placesOf(sinceMarked(field))[0]?.acceptedAt;
  if (first === undefined) return null;
  return first > timestamp || named ? first : null;
};

export interface TookApartArgs {
  readonly declaration: AcceptedDeclaration | null;
  // The event, command or process, as its fields' ids start.
  readonly owner: string;
  // When each field the value gives was first marked.
  readonly marks: readonly string[];
  // Of the declarations accepted, those that tell.
  readonly during: (place: AcceptedFieldPlace) => boolean;
  // Whether its walk to where a field moved got to the event: left out, it did.
  readonly walked?: (place: AcceptedFieldPlace) => boolean;
}

export interface TookApartFunction {
  (args: TookApartArgs): boolean;
}

// Whether the database rewrote an event of the owner in the shape that has those fields, each value
// sealed on its own by then. It leaves whole one that holds what some move waits to take where a
// field of it is, so it did only while none of the declarations that have them had such a move wait.
// One replaced, or a forgetting asked for, before its walk got there found the event as it was: only
// where a field moved does the ledger tell.
export const tookApart: TookApartFunction = ({
  declaration,
  owner,
  marks,
  during,
  walked = () => true,
}) => {
  const fields = Object.entries(declaration?.fields ?? {});
  const placesAt = (all: readonly (readonly [string, AcceptedField])[], asked: string) =>
    all.flatMap(
      ([, field]) => placesOf(field).findLast(({ acceptedAt }) => acceptedAt <= asked) ?? [],
    );
  const theirs = fields.filter(([id]) => id.startsWith(`${owner}:`));
  // Whether none of them was on its way by then: nothing tells of the walk of a field's first place.
  const arrived = (asked: string): boolean =>
    theirs.every(([, field]) => {
      const at = placesOf(field).findLastIndex(({ acceptedAt }) => acceptedAt <= asked);
      const place = placesOf(field)[at];
      return at < 1 || place === undefined || place.whole === true || walked(place);
    });
  const since = marks.toSorted().at(-1) ?? "";
  return fields
    .flatMap(([, field]) => placesOf(field))
    .filter((place) => during(place) && place.acceptedAt >= since)
    .some(({ acceptedAt }) => {
      const own = placesAt(theirs, acceptedAt);
      if (!arrived(acceptedAt)) return false;
      const held = new Set(own.flatMap(({ categories }) => categories));
      const marked = new Set(own.map(markedIn));
      return !placesAt(fields, acceptedAt).some(
        (place) =>
          marked.has(markedIn(place)) &&
          place.categories.slice(0, -1).some((category) => held.has(category)),
      );
    });
};

export interface TookApartSinceFunction {
  (
    args: Pick<TookApartArgs, "declaration" | "owner" | "marks"> & { readonly written: string },
  ): boolean;
}

// The same of the database a copy was taken from, by all the ledger told of it. What the copy itself
// marked after that is not for it to tell: it did not where all that was marked since the event was
// `written` is.
export const itsDatabaseTookApart: TookApartSinceFunction = ({ marks, written, ...args }) => {
  const last = Object.values(args.declaration?.fields ?? {})
    .flatMap(placesOf)
    .reduce(
      (latest, { fromLedger, acceptedAt }) =>
        fromLedger === true && acceptedAt > latest ? acceptedAt : latest,
      "",
    );
  const theirs = marks.filter((one) => one <= last);
  if (theirs.length < marks.length && theirs.every((one) => one <= written)) return false;
  return tookApart({ ...args, marks: theirs, during: ({ fromLedger }) => fromLedger === true });
};

export interface BesideInFunction {
  (
    declaration: AcceptedDeclaration | null,
    owner: string,
  ): ((marked: string, left: string) => boolean) | undefined;
}

// Whether a copy's database took a field apart from the value it is made of, from when it was
// `marked` beside the others of its owner until it `left` that category. Left out for any other.
export const besideIn: BesideInFunction = (declaration, owner) =>
  isCopy(declaration)
    ? (marked, left) =>
        tookApart({
          declaration,
          owner,
          marks: [marked],
          during: ({ acceptedAt }) => acceptedAt < left,
        })
    : undefined;

export interface IsNamedSinceFunction {
  (
    declaration: AcceptedDeclaration | null,
    categories: Pick<PersonalCategories, "fields">,
  ): (former: string, field: string) => boolean;
}

// Whether a field is what the code calls a former one since, whose places it took over with its name.
// Of several first marked and named together, nothing tells which is which.
export const isNamedSince: IsNamedSinceFunction =
  (declaration, { fields }) =>
  (former, field) => {
    const owner = field.slice(0, field.lastIndexOf(":") + 1);
    if (!former.startsWith(owner) || fields.has(former)) return false;
    const since = firstMarked(declaration, field);
    const together = Object.entries(declaration?.fields ?? {}).filter(
      ([id]) => id.startsWith(owner) && firstMarked(declaration, id) === since,
    );
    const namedAt = (name: string): string | undefined => {
      const at = together.filter(([id]) => id === name).map(([, one]) => lastNamedAt(one))[0];
      const alike = together.filter(([, one]) => lastNamedAt(one) === at);
      return alike.length === 1 ? at : undefined;
    };
    const [was, is] = [namedAt(former), namedAt(field)];
    return was !== undefined && is !== undefined && is > was;
  };
