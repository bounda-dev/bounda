import type {
  AcceptedDeclaration,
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
  { behind: _, brought: __, walked: ___, skipped: ____, ahead: _____, ...place }: AcceptedField,
  held,
) => {
  const behind = [...movedOn(held, place)].filter(([name]) => !place.categories.includes(name));
  return behind.length === 0 ? place : { ...place, behind: Object.fromEntries(behind) };
};

const placeOf = ({
  before: _,
  behind: __,
  brought: ___,
  ...place
}: AcceptedField): AcceptedFieldPlace => place;

export interface PlacesOfFunction {
  (field: AcceptedField): readonly AcceptedFieldPlace[];
}

// Every place the field was in, oldest first, the one it is in last.
export const placesOf: PlacesOfFunction = (field) => [...(field.before ?? []), placeOf(field)];

export interface MovedToFunction {
  (field: AcceptedField, to: readonly string[], at: string, held?: Whereabouts): AcceptedField;
}

// The field moved to `to`, after every place it was in, its values where `held` says, where the
// field does when left out. What its walks end counts from here on, in the database that accepts the
// move alone: a copy told of it may lack values that one ended.
export const movedTo: MovedToFunction = (field, to, at, held = whereaboutsOf(field)) => {
  const moved = inPlace({ categories: to, acceptedAt: at, before: placesOf(field) }, held);
  return moved.behind === undefined ? moved : { ...moved, ended: 0 };
};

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

// One category the walks of the database a copy was taken from had some of what the copy holds in
// another in, and what it counts as there.
export interface Brought {
  readonly there: string;
  readonly as: string;
}

export interface BroughtInFunction {
  (
    inCopy: AcceptedField | undefined,
    inLedger: AcceptedField,
    // The position of the last event the copy holds.
    last: number,
  ): ReadonlyMap<string, readonly Brought[]>;
}

export const takenBy = (
  category: string,
  { categories, unanswered }: AcceptedFieldPlace,
): string =>
  unanswered || categories.includes(category) ? category : (markedIn({ categories }) as string);

// By each category the copy may hold values in: a place whose walk began took them where it goes,
// the one the copy was taken in included, as that walk may have gone on since. One that left some
// events of the copy behind has them where they were as well.
export const broughtIn: BroughtInFunction = (inCopy, inLedger, last) => {
  const places = placesOf(inLedger);
  const from = inCopy ?? (places[0] as AcceptedFieldPlace);
  const since = places.filter(({ acceptedAt }) => acceptedAt >= from.acceptedAt);
  return new Map(
    [...whereaboutsOf(from)].map(([name, counted]) => {
      let held: ReadonlyMap<string, string> = new Map([[name, counted]]);
      for (const place of since) {
        const { walked = 0, skipped } = place;
        const stay = walked === 0 || walked < last || skipped !== undefined;
        held = new Map(
          [...held].flatMap(([there, as]) => {
            const counts = takenBy(as, place);
            return [
              ...(stay ? [[there, counts] as const] : []),
              ...(walked > 0 ? [[takenBy(there, place), counts] as const] : []),
            ];
          }),
        );
      }
      return [name, [...held].map(([there, as]) => ({ there, as }))];
    }),
  );
};

// The place with as far as either tells its walk went: of a name the code dropped, a copy from
// before that walk knows only how far its own did, and the name that took it over what the database
// had walked by then.
const furtherIn = (
  places: readonly AcceptedFieldPlace[],
  place: AcceptedFieldPlace,
): AcceptedFieldPlace => {
  const same = places.find(({ acceptedAt }) => acceptedAt === place.acceptedAt);
  if (same === undefined || (same.walked ?? 0) <= (place.walked ?? 0)) return place;
  const { categories, renamed } = place;
  const { renamed: _, ...further } = same;
  return { ...further, categories, ...(renamed === undefined ? {} : { renamed }) };
};

export interface RenamedThroughFunction {
  (
    names: readonly (AcceptedField | undefined)[],
    written: string,
    // In a copy, where a field marked beside those the code had tells when it took a value over:
    // whether the database took the two apart from when it was `marked` until it `left` there.
    beside?: (marked: string, left: string) => boolean,
  ): AcceptedField | null;
}

// Where a value stored in an older shape was: in the places of the name it was stored under until
// the next one took it over, and so on to the one it has now, `names` being those, the first one
// first. `null` where nothing tells when a name took it over, or it did before the one it took it
// from was there, as one that was another value's by then, or that one was somewhere else by when
// the value was `written`, as one the code had again.
export const renamedThrough: RenamedThroughFunction = ([first, ...rest], written, beside) => {
  if (first === undefined) return null;
  let known = placesOf(first);
  let there =
    known.findLast(({ renamed }) => renamed !== undefined)?.renamed ?? known[0]?.acceptedAt;
  for (const next of rest) {
    // In a copy, a name nothing moved under is one the ledger was never told of.
    if (next === undefined && beside !== undefined) continue;
    const places = next === undefined ? [] : placesOf(next);
    const named = places.findLastIndex(({ renamed }) => renamed !== undefined);
    // In a copy, one its database marked beside those it had took the value over as it was marked.
    const at = beside === undefined ? named : Math.max(named, 0);
    const taken = places[at];
    const from = taken?.renamed ?? taken?.acceptedAt;
    if (taken === undefined || from === undefined || there === undefined || from <= there) {
      return null;
    }
    const back = known.some(({ acceptedAt }) => acceptedAt > from && acceptedAt <= written);
    if (back) return null;
    // It was where the name before it was, not where any the code dropped with that one might be.
    const { renamed: _, ...marked } = taken;
    // Nothing tells of the walk of the first place of a field: one it left since took all along but
    // what a later one still found in an older shape.
    const brought =
      named < 0 &&
      places[1] !== undefined &&
      marked.walked === undefined &&
      beside?.(from, places[1].acceptedAt) === true;
    const skipped = places.findLast((each) => each.skipped !== undefined)?.skipped;
    const place = brought
      ? { ...marked, walked: Number.MAX_SAFE_INTEGER, ...(skipped && { skipped }) }
      : marked;
    known = [
      ...known.filter(({ acceptedAt }) => acceptedAt < from).map((each) => furtherIn(places, each)),
      { ...place, acceptedAt: from },
      ...places.slice(at + 1),
    ];
    there = from;
  }
  const before = known.slice(0, -1);
  const now = known.at(-1) as AcceptedFieldPlace;
  return before.length === 0 ? now : { ...now, before };
};

// The field from when it was marked itself, without the places of the names the code dropped then,
// which may have been another value's.
export const sinceMarked = (field: AcceptedField): AcceptedField => {
  const places = placesOf(field);
  const at = places.findLastIndex(({ renamed }) => renamed !== undefined);
  const { renamed, ...first } = places[at] ?? {};
  if (renamed === undefined) return field;
  const [now, ...before] = [
    { ...(first as AcceptedFieldPlace), acceptedAt: renamed },
    ...places.slice(at + 1),
  ].reverse();
  return {
    ...(now as AcceptedFieldPlace),
    ...(before.length === 0 ? {} : { before: before.reverse() }),
  };
};

// The field from when it was marked itself, in the category it was marked in then alone: not where
// what the names it took over held waits.
const markedAnew = (field: AcceptedField): AcceptedField => {
  const { before: [first, ...rest] = [], ...now } = sinceMarked(field);
  const alone = <Place extends AcceptedFieldPlace>(place: Place): Place => ({
    ...place,
    categories: place.categories.slice(-1),
  });
  return first === undefined ? alone(now) : { ...now, before: [alone(first), ...rest] };
};

export interface SealedUnderItsNameFunction {
  (field: AcceptedField): AcceptedField;
}

// The same for one an older shape holds under the field's own name.
export const sealedUnderItsName: SealedUnderItsNameFunction = (field) =>
  placesOf(field).some(({ renamed }) => renamed !== undefined) ? markedAnew(field) : field;

// The same for a value sealed in an older shape by the names it went by. The database never marked the
// first of them for one held there in the clear: it was sealed where the next one it marked is, from
// when it did.
export const sealedThrough: RenamedThroughFunction = (names, written, beside) => {
  const first = names.findIndex((name) => name !== undefined);
  const [next, ...rest] = names.slice(Math.max(first, 0));
  return renamedThrough(
    first > 0 && next !== undefined ? [markedAnew(next), ...rest] : names,
    written,
    beside,
  );
};

export interface IsCopyFunction {
  (declaration: AcceptedDeclaration | null): boolean;
}

// Whether the ledger told where some field is, as it does a copy its walks have yet to bring there.
export const isCopy: IsCopyFunction = (declaration) =>
  Object.values(declaration?.fields ?? {}).some((field) =>
    placesOf(field).some(({ fromLedger }) => fromLedger === true),
  );

export interface LastNamedAtFunction {
  (field: AcceptedField): string;
}

// When the code last gave the field its name, empty for one it has from the first.
export const lastNamedAt: LastNamedAtFunction = (field) =>
  placesOf(field).reduce((last, { renamed = "" }) => (renamed > last ? renamed : last), "");
