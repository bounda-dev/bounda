import type {
  AcceptedField,
  AcceptedFieldPlace,
} from "../../adapter/storage/accepted-declaration-store.ts";

export interface MarkedInFunction {
  (place: Pick<AcceptedFieldPlace, "categories">): string | undefined;
}

// The category the code marked the field in while it was there, `undefined` for one of a ledger
// this code cannot name.
export const markedIn: MarkedInFunction = ({ categories }) => categories.at(-1);

// Each category a field's values may be in, with the one they count as.
export type Whereabouts = ReadonlyMap<string, string>;

export interface WhereaboutsOfFunction {
  (field: AcceptedField): Whereabouts;
}

export const whereaboutsOf: WhereaboutsOfFunction = ({ categories, behind = {} }) =>
  new Map([...Object.entries(behind), ...categories.map((name) => [name, name] as const)]);

export interface MovedOnFunction {
  (held: Whereabouts, place: Pick<AcceptedFieldPlace, "categories" | "unanswered">): Whereabouts;
}

// The same once the field moved to the place, before any walk: what a move leaves waiting, or
// unanswered, counts as what it was, and the rest as where the code marks the field, as that asked
// nothing, was accepted, or had nobody's data to ask about.
export const movedOn: MovedOnFunction = (held, { categories, unanswered }) =>
  new Map(
    [...held].map(([name, as]) => [
      name,
      categories.includes(name)
        ? name
        : unanswered || categories.includes(as)
          ? as
          : (markedIn({ categories }) ?? as),
    ]),
  );

export interface InPlaceFunction {
  (place: AcceptedField, held: Whereabouts): AcceptedField;
}

// The field in a place no walk has begun for, with `held`, where its values may be until one
// reaches the end, beside it.
export const inPlace: InPlaceFunction = (
  { behind: _, walked: __, skipped: ___, ahead: ____, ...place }: AcceptedField,
  held,
) => {
  const behind = [...movedOn(held, place)].filter(([name]) => !place.categories.includes(name));
  return behind.length === 0 ? place : { ...place, behind: Object.fromEntries(behind) };
};

const placeOf = ({ before: _, behind: __, ...place }: AcceptedField): AcceptedFieldPlace => place;

export interface PlacesOfFunction {
  (field: AcceptedField): readonly AcceptedFieldPlace[];
}

// Every place the field was in, oldest first, the one it is in last.
export const placesOf: PlacesOfFunction = (field) => [...(field.before ?? []), placeOf(field)];

export interface MovedToFunction {
  (field: AcceptedField, to: readonly string[], at: string, held?: Whereabouts): AcceptedField;
}

// The field moved to `to`, after every place it was in, its values where `held` says, where the
// field does when left out.
export const movedTo: MovedToFunction = (field, to, at, held = whereaboutsOf(field)) =>
  inPlace({ categories: to, acceptedAt: at, before: placesOf(field) }, held);

export interface WithEarlierFunction {
  (field: AcceptedField, inCopy: AcceptedField | undefined): AcceptedField;
}

// The field as the ledger has it, after the places the copy knows from before any the ledger does,
// as one recorded before fields kept where they were.
export const withEarlier: WithEarlierFunction = (field, inCopy) => {
  const [first = field] = field.before ?? [];
  const earlier = (inCopy === undefined ? [] : placesOf(inCopy)).filter(
    ({ acceptedAt }) => acceptedAt < first.acceptedAt,
  );
  return earlier.length === 0 ? field : { ...field, before: [...earlier, ...(field.before ?? [])] };
};

export interface WhereaboutsInFunction {
  (inCopy: AcceptedField | undefined, inLedger: AcceptedField): Whereabouts;
}

// Where a copy's values may be, with what they count as after every move the ledger holds since
// the copy was taken: none of those walks went through the copy.
export const whereaboutsIn: WhereaboutsInFunction = (inCopy, inLedger) => {
  const places = placesOf(inLedger);
  const from = inCopy ?? (places[0] as AcceptedFieldPlace);
  return places
    .filter(({ acceptedAt }) => acceptedAt > from.acceptedAt)
    .reduce(movedOn, whereaboutsOf(from));
};

export interface RenamedThroughFunction {
  (
    names: readonly { readonly field: AcceptedField | undefined; readonly marked: boolean }[],
  ): AcceptedField | null;
}

const markedAlike = (one: AcceptedFieldPlace, other: AcceptedFieldPlace): boolean =>
  markedIn(one) === markedIn(other);

// Where a value stored in an older shape was: in the places of the name it was stored under until
// the next one took it over, and so on to the one it has now. `names` are those, the first one
// first, `marked` telling which the code still marks, for another value then. `null` where nothing
// tells when a name took it over.
export const renamedThrough: RenamedThroughFunction = ([first, ...rest]) => {
  if (first?.field === undefined) return null;
  let known = placesOf(first.field);
  let left = first;
  let missed = false;
  for (const next of rest) {
    if (next.field === undefined) {
      missed = true;
      continue;
    }
    const places = placesOf(next.field);
    const last = known.at(-1) as AcceptedFieldPlace;
    // A copy may know nothing of a name between, whose places the field took over with those before.
    const followed =
      missed && !left.marked && places.some(({ acceptedAt }) => acceptedAt === last.acceptedAt);
    const taken = followed ? undefined : places.findLast(({ renamed }) => renamed)?.acceptedAt;
    const together = known
      .slice(1)
      .findLast(({ acceptedAt }) => places.some((place) => place.acceptedAt === acceptedAt));
    const from = taken ?? (left.marked ? together?.acceptedAt : undefined);
    if (from === undefined && left.marked) return null;
    const since = places.filter(({ acceptedAt }) =>
      from === undefined ? acceptedAt > last.acceptedAt : acceptedAt >= from,
    );
    if (since.length === 0 && !markedAlike(last, next.field)) return null;
    known = [
      ...known.filter(({ acceptedAt }) => from === undefined || acceptedAt < from),
      ...since,
    ];
    left = next;
    missed = false;
  }
  const before = known.slice(0, -1);
  const now = known.at(-1) as AcceptedFieldPlace;
  return before.length === 0 ? now : { ...now, before };
};
