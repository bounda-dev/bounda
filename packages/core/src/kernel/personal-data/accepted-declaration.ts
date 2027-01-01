import type { Storage, StorageTransaction } from "../../adapter/adapter.ts";
import { codePointOrder } from "../../adapter/sql/order.ts";
import type {
  AcceptedCategory,
  AcceptedDeclaration,
  AcceptedField,
  AcceptedFieldPlace,
  AcceptedRule,
} from "../../adapter/storage/accepted-declaration-store.ts";
import type { CheckpointStore } from "../../adapter/storage/checkpoint-store.ts";
import type { LedgerOutcome } from "../../adapter/storage/forget-ledger.ts";
import { DEFAULT_PERSONAL_CATEGORY } from "../../adapter/storage/personal-key-store.ts";
import { fenceError, isFenceError } from "../../adapter/storage/tenant-fence.ts";
import type { Clock } from "../../contracts/clock.ts";
import { type Retention, retentionEnd, retentionStart } from "../../contracts/duration.ts";
import { ForgetLedgerUnavailableError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import type { Logger } from "../../contracts/logger.ts";
import type { PersonalDataForgottenReason } from "../../modules/bounda-events.ts";
import type { PrivacyLaw } from "../../modules/law.ts";
import { survives } from "../laws/together.ts";
import {
  checkRecordedCategories,
  formatRetention,
  type PersonalCategories,
  type PersonalCategory,
} from "./categories.ts";
import {
  type DeclarationLedger,
  latestOf,
  type ReadDeclarationLedgerArgs,
  readDeclarationLedger,
  wentFurther,
} from "./declaration-ledger.ts";
import { addEnded, type EndedToldReader } from "./ended-told.ts";
import { COMMAND_FIELDS, STORED_AT } from "./field-categories.ts";
import {
  type Brought,
  broughtIn,
  inPlace,
  lastNamedAt,
  markedIn,
  movedOn,
  movedTo,
  placesOf,
  takenBy,
  type Whereabouts,
  whereaboutsIn,
  whereaboutsOf,
  withEarlier,
} from "./field-moves.ts";
import type { EndsKeptFunction } from "./intention.ts";
import type { NewKeys } from "./new-keys.ts";

type CategoryRule = Omit<AcceptedRule, "acceptedAt">;

const ruleOf = ({ retention, survives }: PersonalCategory): CategoryRule => ({
  // Whole, as the forget ledger keeps it: `"1.1d"` is no whole number of milliseconds.
  retention: retention === null ? null : { ...retention, ms: Math.ceil(retention.ms) },
  survivesRequest: survives.request,
  survivesObjection: survives.objection,
  survivesTenant: survives.tenant,
});

/**
 * What keeps personal data from being destroyed: what the code declares and what the database
 * accepted, each alone enough. Read in the transaction that destroys, so neither a declaration
 * nobody accepted nor one an instance of other code still runs destroys what the other keeps.
 */
export interface Keeping {
  /**
   * Whether a forgetting for `reason` keeps the category's keys in force, under an exemption of
   * article 17(3).
   */
  keeps(category: string, reason: PersonalDataForgottenReason): boolean;
  /**
   * What an earlier forgetting kept that one for `reason` ends: after an objection, what no
   * exemption it spares keeps of a category it reaches.
   */
  ends(reason: PersonalDataForgottenReason | undefined): EndsKeptFunction;
  /**
   * Whether forgetting the tenant destroys the category only when told to, as an obligation of law
   * keeps it.
   */
  survivesTenant(category: string): boolean;
  /**
   * The categories a forgetting on request keeps.
   */
  readonly outliving: readonly string[];
  /**
   * When the retention of what was last active at `start` ends, `Infinity` for never, as for a
   * category only other code declares.
   */
  endOf(category: string, start: number): number;
  /**
   * The latest last activity whose retention has ended by `end`, `null` when none ever does, of a
   * category the app declares.
   */
  startOf(category: string, end: number): number | null;
}

export interface KeepingOfFunction {
  (
    stores: Pick<StorageTransaction, "acceptedDeclaration">,
    categories: PersonalCategories,
    // When a forgetting applied again was asked for: a field's values count where they were then,
    // and a category keeps what it kept then, whatever the code declares of it now.
    asked?: string,
    // Whether the database is known to have destroyed it then; what may never have been waits for
    // what keeps it now too.
    done?: boolean,
  ): Promise<Keeping>;
}

export interface CategoryRuleAtFunction {
  (category: AcceptedCategory, asked: string): AcceptedRule;
}

// The rule the database held the category to at `asked`. Nothing says what held it before the first
// one recorded, so that one counts.
export const categoryRuleAt: CategoryRuleAtFunction = (category, asked) => {
  if (category.acceptedAt <= asked) return category;
  const before = category.before ?? [];
  return before.findLast(({ acceptedAt }) => acceptedAt <= asked) ?? before[0] ?? category;
};

// The category once `next` takes the place of what was known of it, which may be a copy's: every
// rule either had, by when it was accepted.
const ruledBy = (next: AcceptedCategory, known: AcceptedCategory | undefined): AcceptedCategory => {
  const rules = new Map(
    [known, next].flatMap((category) => {
      if (category === undefined) return [];
      const { before = [], ...rule } = category;
      return [...before, rule].map((each): [string, AcceptedRule] => [each.acceptedAt, each]);
    }),
  );
  const { before: _, ...rule } = next;
  const before = [...rules.values()]
    .filter(({ acceptedAt }) => acceptedAt < next.acceptedAt)
    .sort((one, other) => codePointOrder(one.acceptedAt, other.acceptedAt));
  return before.length === 0 ? rule : { ...rule, before };
};

export interface FieldPlaceFunction {
  (field: AcceptedField, asked?: string): AcceptedFieldPlace;
}

// Where the field's values were accepted to be at `asked`, now when left out. Nothing says where
// one was before the first place recorded, so that one counts.
export const fieldPlace: FieldPlaceFunction = (field, asked) => {
  if (asked === undefined || field.acceptedAt <= asked) return field;
  const before = field.before ?? [];
  return before.findLast(({ acceptedAt }) => acceptedAt <= asked) ?? before[0] ?? field;
};

// Whether the code marked the field under its name by then.
const namedAt = (field: AcceptedField, asked: string): boolean => {
  const named = placesOf(field).findLast(({ renamed }) => renamed !== undefined)?.renamed;
  return named === undefined || named <= asked;
};

export interface CategoryAtArgs {
  readonly field: AcceptedField;
  // The category a value of it is sealed in, and when and at which position it was written.
  readonly from: string;
  readonly written: string;
  readonly position: number;
  // That of its event, the first when left out.
  readonly schemaVersion?: number;
  // As of then, now when left out.
  readonly asked?: string | undefined;
  // Whether the forgetting asked for then reached a value of it in the category: it put where the
  // field was one it reached there or where it was before, any when left out.
  readonly reached?: ((category: string) => boolean) | undefined;
}

// Whether the walk of a place brought there a value written at `position` before it, its event
// stored in that version of its schema.
export const walkedPast = (
  { walked = 0, skipped, ahead = [] }: AcceptedFieldPlace,
  position: number,
  version = 0,
): boolean =>
  (position <= walked &&
    (skipped === undefined ||
      position < skipped.first ||
      position > skipped.last ||
      version > skipped.version)) ||
  ahead.includes(position);

export interface CategoryAtFunction {
  (args: CategoryAtArgs): string | undefined;
}

const anywhere = (): boolean => true;

// Where a value of the field was at `asked`: where the field was marked when it was written, and
// from there on wherever each move since took it, one that waited, or whose walk never reached it,
// having left it where it was. The forgetting itself put what it reached where the field was then.
// What is still in a category a move that waited then left values in was never moved out of it.
export const categoryAt: CategoryAtFunction = ({
  field,
  from,
  written,
  position,
  schemaVersion,
  asked,
  reached = anywhere,
}) => {
  const place = fieldPlace(field, asked);
  const places = [...(field.before ?? []), field];
  const known = places.slice(0, places.indexOf(place) + 1);
  const first = Math.max(
    known.findLastIndex(({ acceptedAt }) => acceptedAt <= written),
    0,
  );
  const origin = known[first] as AcceptedFieldPlace;
  // Taken there by the walk of where the field is now, it says nothing of where it was before.
  const taken = markedIn(field) === from && walkedPast(field, position, schemaVersion);
  // Nor does where every name the code dropped with the field was, of which was this one's: what is
  // still in one of those categories was there.
  const shared =
    !taken &&
    places.slice(first + 1).some(({ renamed }) => renamed !== undefined) &&
    origin.categories.includes(from);
  // Written before anything is known of the field, it was in what a move that waited left, if any.
  const start = shared
    ? from
    : origin.acceptedAt <= written
      ? markedIn(origin)
      : origin.categories[0];
  // Found where one of those moves went, it got there, as by a forgetting of its person.
  const told = from !== start && !taken;
  // One that was never anywhere else by then was there, but where a walk since took it on: a copy
  // from before it holds it there yet.
  if (from !== start && place.categories.slice(0, -1).includes(from)) return from;
  return known.slice(first + 1).reduce((category, next) => {
    if (category === undefined || next.categories.includes(category)) return category;
    const into = markedIn(next);
    const there = told && into === from;
    const put = next === place && (reached(category) || (into !== undefined && reached(into)));
    return put || there || walkedPast(next, position, schemaVersion) ? into : category;
  }, start);
};

export interface ClearAtFunction {
  (field: AcceptedField, written: string, position: number, asked?: string): string | undefined;
}

// Where the database a copy was taken from has what the copy holds of the field in the clear,
// `written` at `position` before the code marked it: where the first place since took it, which
// never tells how far its walk went, and those after it where theirs got to it, as of `asked`, now
// when left out, or where that first one took it when it came later. `undefined` when the field is
// nowhere since.
export const clearAt: ClearAtFunction = (field, written, position, asked) =>
  placesOf(field)
    .filter(({ acceptedAt }) => acceptedAt > written)
    .reduce<string | undefined>((there, place) => {
      if (there === undefined) return markedIn(place);
      const by = asked === undefined || place.acceptedAt <= asked;
      return by && walkedPast(place, position) ? takenBy(there, place) : there;
    }, undefined);

// The field as the ledger has it, each place the database did not have by itself told apart. None is
// when the ledger lacks one the database accepted, as while it could not be written: the database
// judged by that one, and nothing is left of how.
const takenFromLedger = (field: AcceptedField, had: AcceptedField | undefined): AcceptedField => {
  const places = had === undefined ? [] : placesOf(had);
  const kept = new Set(placesOf(field).map(({ acceptedAt }) => acceptedAt));
  if (places.some((place) => !place.fromLedger && !kept.has(place.acceptedAt))) return field;
  const own = new Map(places.map((place) => [place.acceptedAt, place.fromLedger]));
  const told = <Place extends AcceptedFieldPlace>(place: Place): Place =>
    own.has(place.acceptedAt) && own.get(place.acceptedAt) === undefined
      ? place
      : { ...place, fromLedger: true };
  return {
    ...told(field),
    ...(field.before === undefined ? {} : { before: field.before.map(told) }),
  };
};

// The field once a walk of the database itself went through it, which judged what every move up to
// there ended: what the ledger told of one it ended more for is told no longer.
const judgedHere = (field: AcceptedField): AcceptedField => {
  const here = <Place extends AcceptedFieldPlace>({ fromLedger: _, ...place }: Place) => {
    if (place.endedAgain === undefined) return place;
    const { endedAgain: __, whole: ___, ended: ____, own: _____, ...rest } = place;
    return rest;
  };
  return {
    ...here(field),
    ...(field.before === undefined ? {} : { before: field.before.map(here) }),
  };
};

// The field as the ledger has it, for a copy that knows nothing of it: the ledger never tells how
// far the walk went where the field is, so all the copy holds counts as walked there.
const walkedThere = ({ skipped: _, ...field }: AcceptedField, last: number): AcceptedField => ({
  ...field,
  walked: Math.max(last, STORED_AT),
});

export interface CategorySinceArgs
  extends Pick<CategoryAtArgs, "field" | "from" | "position" | "schemaVersion"> {
  readonly asked: string;
}

export interface CategorySinceFunction {
  (args: CategorySinceArgs): string;
}

// Where the walks since `asked` took a value of the field that was in `from` then.
export const categorySince: CategorySinceFunction = ({
  field,
  from,
  position,
  schemaVersion,
  asked,
}) =>
  placesOf(field)
    .filter(({ acceptedAt }) => acceptedAt > asked)
    .reduce(
      (category, next) =>
        !next.categories.includes(category) && walkedPast(next, position, schemaVersion)
          ? (markedIn(next) ?? category)
          : category,
      from,
    );

export interface LeftWaitingArgs {
  readonly declaration: AcceptedDeclaration;
  readonly categories: PersonalCategories;
  readonly field: AcceptedField;
  // The category a value of it, written at `position`, was in at `asked`.
  readonly from: string;
  readonly position: number;
  readonly schemaVersion?: number;
  readonly asked: string;
}

export interface LeftWaitingFunction {
  (args: LeftWaitingArgs): boolean;
}

// What a value in the category counted as at the place: where what was accepted of the field since
// it was last there took it, though no walk did.
const countedAs = (
  places: readonly AcceptedFieldPlace[],
  place: AcceptedFieldPlace,
  category: string,
): string => {
  const known = places.filter(({ acceptedAt }) => acceptedAt <= place.acceptedAt);
  const last = known.findLastIndex(({ categories }) => categories.includes(category));
  const there: Whereabouts = new Map([[category, category]]);
  return last === -1
    ? category
    : (known
        .slice(last + 1)
        .reduce(movedOn, there)
        .get(category) as string);
};

// Whether a value that was in `from` at `asked` has yet to be accepted where the field is now: that
// keeps less, and so does where some move since then goes, which nobody accepted. An acceptance is a
// place where the field no longer waits, after one where it did.
export const leftWaiting: LeftWaitingFunction = ({
  declaration,
  categories,
  field,
  from,
  position,
  schemaVersion,
  asked,
}) => {
  const marked = markedIn(field);
  const own = marked === undefined ? undefined : categories.of(marked);
  // Whatever it was moved through, it goes from here to what keeps it as much: nothing is asked.
  if (own !== undefined && changeOf(own, acceptedOf(declaration, from)) === null) return false;
  const places = placesOf(field);
  let category = from;
  let place = fieldPlace(field, asked);
  let as = countedAs(places, place, from);
  for (const next of places) {
    if (next.acceptedAt <= place.acceptedAt) continue;
    const into = markedIn(next);
    // An acceptance leaves the field marked where it was; another deploy moves it elsewhere.
    const accepted =
      next.unanswered !== true &&
      place.categories.slice(0, -1).includes(category) &&
      into === markedIn(place);
    place = next;
    if (into === undefined) continue;
    if (next.categories.includes(category)) {
      as = category;
      continue;
    }
    const declared = categories.of(into);
    const asks = (name: string): boolean =>
      declared !== undefined && changeOf(declared, acceptedOf(declaration, name)) !== null;
    if (asks(category) && asks(as) && !accepted) return true;
    as = into;
    if (walkedPast(next, position, schemaVersion)) category = into;
  }
  return field.categories.slice(0, -1).includes(category);
};

// The fields of the same event, command or process the code no longer marks.
const leftBeside = (
  declaration: AcceptedDeclaration | null,
  categories: PersonalCategories,
  id: string,
): readonly AcceptedField[] => {
  const owner = ownerOf(id);
  return Object.entries(declaration?.fields ?? {})
    .filter(([other]) => other.startsWith(owner) && !categories.fields.has(other))
    .map(([, field]) => field);
};

// The categories a field the code marks may still have values in, but the one it marks it in: a
// move the database has yet to accept leaves them there, kept as long as that one keeps them too,
// so they go only once both let them. A field the code does not mark, as of a retired type, moves
// no more.
const linksOf = (
  declaration: AcceptedDeclaration | null,
  categories: PersonalCategories,
  asked?: string,
): ReadonlyMap<string, ReadonlySet<string>> => {
  const links = new Map<string, Set<string>>();
  const link = (place: AcceptedFieldPlace, own: string | undefined): void => {
    if (own === undefined) return;
    for (const other of place.categories) {
      if (other !== own) links.set(other, (links.get(other) ?? new Set()).add(own));
    }
  };
  for (const [id, { category }] of categories.fields) {
    const field = acceptedFieldOf(declaration, id);
    if (field === undefined) continue;
    const place = fieldPlace(field, asked);
    if (asked === undefined) link(place, category);
    // Each name it may have had then waited on its own.
    else if (namedAt(field, asked)) link(place, markedIn(place));
    else {
      for (const former of leftBeside(declaration, categories, id)) {
        if (!namedAt(former, asked)) continue;
        const then = fieldPlace(former, asked);
        link(then, markedIn(then));
      }
    }
  }
  return links;
};

export interface KeepingUnderFunction {
  (
    declaration: AcceptedDeclaration | null,
    categories: PersonalCategories,
    asked?: string,
    done?: boolean,
  ): Keeping;
}

export const keepingUnder: KeepingUnderFunction = (declaration, categories, asked, done = true) => {
  const accepted = new Map(Object.entries(declaration?.categories ?? {}));
  const links = linksOf(declaration, categories, asked);
  const ownRulesOf = (name: string): readonly CategoryRule[] => {
    const known = accepted.get(name);
    const then = asked !== undefined && known !== undefined ? [categoryRuleAt(known, asked)] : [];
    if (then.length > 0 && done) return then;
    const category = categories.of(name);
    return [
      ...then,
      ...(category === undefined ? [] : [ruleOf(category)]),
      ...(known ? [known] : []),
    ];
  };
  const rulesOf = (name: string): readonly CategoryRule[] => [
    ...ownRulesOf(name),
    ...[...(links.get(name) ?? [])].flatMap(ownRulesOf),
  ];
  const keeps: Keeping["keeps"] = (name, reason) =>
    rulesOf(name).some(({ survivesObjection, survivesRequest }) =>
      reason === "objection" ? survivesObjection : survivesRequest,
    );
  return {
    keeps,
    ends: (reason) => (name) => {
      const category = categories.of(name);
      // No law tells a request from an objection where none can be made, so a rule that did was of a
      // category one reached, whatever its basis is now.
      const reached = category?.objectable || (asked !== undefined && keeps(name, "requested"));
      return (
        reason === "objection" && category !== undefined && reached === true && !keeps(name, reason)
      );
    },
    survivesTenant: (name) => rulesOf(name).some((rule) => rule.survivesTenant),
    outliving: [...new Set([...categories.all.map(({ name }) => name), ...accepted.keys()])].filter(
      (name) => keeps(name, "requested"),
    ),
    endOf: (name, start) => {
      const rules = rulesOf(name);
      return categories.of(name) === undefined
        ? Number.POSITIVE_INFINITY
        : Math.max(
            ...rules.map(({ retention }) =>
              retention === null ? Number.POSITIVE_INFINITY : retentionEnd(start, retention),
            ),
          );
    },
    startOf: (name, end) => {
      const starts = rulesOf(name).map(({ retention }) =>
        retention === null ? null : retentionStart(end, retention),
      );
      const ending = starts.filter((start) => start !== null);
      return ending.length === 0 || ending.length < starts.length ? null : Math.min(...ending);
    },
  };
};

export const keepingOf: KeepingOfFunction = async (
  { acceptedDeclaration },
  categories,
  asked,
  done,
) => keepingUnder(await acceptedDeclaration.get(), categories, asked, done);

export interface KeepingAgainFunction {
  (
    stores: Pick<StorageTransaction, "acceptedDeclaration">,
    categories: PersonalCategories,
    entry: {
      readonly forgottenAt?: string;
      readonly reason?: PersonalDataForgottenReason;
      readonly categories?: readonly string[] | null | undefined;
      readonly committed?: false | undefined;
      readonly outcome?: LedgerOutcome | undefined;
    },
  ): Promise<Keeping>;
}

// What a forgetting applied again keeps: what it kept, where its entry says so, else what the rules
// of then would, and those of now too while it may not have happened.
export const keepingAgain: KeepingAgainFunction = async (
  stores,
  categories,
  { forgottenAt, reason, categories: asked = null, committed, outcome },
) => {
  // One of what a retention found due names the keys it destroyed, and keeps nothing.
  const byKeys = reason === "retention" && asked !== null;
  const done = byKeys ? committed !== false : outcome !== undefined;
  const keeping = await keepingOf(stores, categories, forgottenAt, done);
  if (outcome === undefined || byKeys) return keeping;
  const { forgotten, retained } = outcome;
  return {
    ...keeping,
    keeps: (name) => retained.includes(name) && !forgotten.includes(name),
    ends: (why) => (name) => why === "objection" && !retained.includes(name),
  };
};

export interface DeclaredKeepingFunction {
  (categories: PersonalCategories): Keeping;
}

/**
 * What the code declares alone keeps, as once everything that waits is accepted.
 */
export const declaredKeeping: DeclaredKeepingFunction = (categories) =>
  keepingUnder(null, categories);

const DAY_MS = 86_400_000;

// The fewest and the most days a number of calendar months spans, whatever day they start on.
const fewestDays = (months: number): number => Math.floor(months / 12) * 365 + (months % 12) * 28;
const mostDays = (months: number): number => Math.floor(months / 12) * 366 + (months % 12) * 31;

// Whether `one` ends no earlier than `other` whenever both start: not told of months against days
// that some date would tell apart, such as a month against 30 days.
const lastsAsLong = (one: Retention | null, other: Retention | null): boolean => {
  if (one === null) return true;
  if (other === null) return false;
  const months = one.months - other.months;
  const ms = one.ms - other.ms;
  return months >= 0 ? fewestDays(months) * DAY_MS + ms >= 0 : ms >= mostDays(-months) * DAY_MS;
};

/**
 * What `bounda.personal-data.ts`, or `runtime.personalData.retention` for the category `default`,
 * declares of a category that keeps its data for less than the database accepted, or a field the
 * code moved to it from a category that keeps more: nothing is destroyed for it until
 * `acceptPersonalDataChanges`.
 */
export interface PersonalDataChange {
  readonly category: string;
  /**
   * For fields moved to `category`, the category their values come from and the fields, as
   * `customer.CustomerRegistered.email`, compared below with what it keeps; `null` for a change of
   * the category's own declaration.
   */
  readonly moved: { readonly from: string; readonly fields: readonly string[] } | null;
  /**
   * When the database accepted what it still applies, as an ISO timestamp.
   */
  readonly acceptedAt: string;
  /**
   * The retention in force and the shorter one declared, as configuration writes them, `"6y"` or
   * `"30d"`, `accepted` `null` for none; `null` when the retention is no shorter.
   */
  readonly retention: { readonly accepted: string | null; readonly declared: string } | null;
  /**
   * The forgettings the category would no longer outlive, as its erasure exemptions changed: those
   * a person requests, which also ends what earlier forgettings kept, those after an objection, the
   * tenant's, which no longer asks for `despiteLegalObligations`, or none.
   */
  readonly erasedBy: readonly ("requested" | "objection" | "tenant")[];
  /**
   * The laws the app declares since, which the database has not accepted yet, that do not let the
   * category outlive a forgetting on request or after an objection it outlived under the laws
   * accepted, in the order declared; none for a change of the category's own declaration.
   */
  readonly laws: readonly PrivacyLaw[];
}

export interface AcceptedFieldOfFunction {
  (declaration: AcceptedDeclaration | null, id: string): AcceptedField | undefined;
}

// A field's id is its own.
export const acceptedFieldOf: AcceptedFieldOfFunction = (declaration, id) =>
  declaration?.fields !== undefined && Object.hasOwn(declaration.fields, id)
    ? declaration.fields[id]
    : undefined;

export interface AcceptedRuleFunction {
  (declaration: AcceptedDeclaration | null, category: string): AcceptedCategory | undefined;
}

export interface WaitsInFunction {
  (declaration: AcceptedDeclaration | null, id: string, category: string): boolean;
}

// Whether the move of the field out of the category waits for its operator.
export const waitsIn: WaitsInFunction = (declaration, id, category) =>
  acceptedFieldOf(declaration, id)?.categories.slice(0, -1).includes(category) ?? false;

export interface FieldAcceptedAtFunction {
  (declaration: AcceptedDeclaration | null, id: string, category: string): string | null;
}

// When the database accepted the field where it is now, `null` for one it knows nothing of, or
// accepts in other categories than this one.
export const fieldAcceptedAt: FieldAcceptedAtFunction = (declaration, id, category) => {
  const field = acceptedFieldOf(declaration, id);
  return field?.categories.includes(category) ? field.acceptedAt : null;
};

// Whether the field's values are accepted in the category alone.
const solelyIn = (field: AcceptedField | undefined, category: string): boolean =>
  field !== undefined && field.categories.length === 1 && field.categories[0] === category;

const sameCategories = (one: readonly string[], other: readonly string[]): boolean =>
  one.length === other.length && one.every((name, at) => name === other[at]);

// A category may go by a name every object has, as `constructor`.
export const acceptedOf: AcceptedRuleFunction = (declaration, name) =>
  declaration !== null && Object.hasOwn(declaration.categories, name)
    ? declaration.categories[name]
    : undefined;

export interface RulesOverFunction {
  (
    declaration: AcceptedDeclaration | null,
  ): (category: string, at: string) => AcceptedRule | undefined;
}

export const rulesOver: RulesOverFunction = (declaration) => (name, at) => {
  const category = acceptedOf(declaration, name);
  return category === undefined ? undefined : categoryRuleAt(category, at);
};

export interface KindsEverInFunction {
  (kinds: AcceptedDeclaration["kinds"], category: string): readonly string[];
}

export const kindsEverIn: KindsEverInFunction = (kinds = {}, category) =>
  (Object.hasOwn(kinds, category) ? kinds[category] : undefined) ?? [];

// What a change is told against where no law the database accepted is still declared: the
// category kept what the change says it loses.
const ACCEPTED_KEPT = { request: true, objection: true };

// What the category declares against what the database accepted of it, or of the category fields
// moved to it come from.
const changeOf = (
  category: PersonalCategory,
  accepted: AcceptedCategory | undefined,
): Omit<PersonalDataChange, "moved" | "laws"> | null => {
  if (accepted === undefined) return null;
  const declared = ruleOf(category);
  const retention =
    declared.retention === null || lastsAsLong(declared.retention, accepted.retention)
      ? null
      : {
          accepted: accepted.retention === null ? null : formatRetention(accepted.retention),
          declared: formatRetention(declared.retention),
        };
  const erasedBy = [
    ...(accepted.survivesRequest && !declared.survivesRequest ? (["requested"] as const) : []),
    ...(accepted.survivesObjection && !declared.survivesObjection ? (["objection"] as const) : []),
    ...(accepted.survivesTenant && !declared.survivesTenant ? (["tenant"] as const) : []),
  ];
  return retention === null && erasedBy.length === 0
    ? null
    : {
        category: category.name,
        acceptedAt: accepted.acceptedAt,
        retention,
        erasedBy,
      };
};

export interface KeepsAsMuchArgs {
  readonly declaration: AcceptedDeclaration | null;
  readonly categories: PersonalCategories;
  readonly from: string;
  readonly into: string;
}

export interface KeepsAsMuchFunction {
  (args: KeepsAsMuchArgs): boolean;
}

// Whether what is in `from` would be kept as much in `into`.
export const keepsAsMuch: KeepsAsMuchFunction = ({ declaration, categories, from, into }) => {
  const category = categories.of(into);
  return (
    from === into ||
    (category !== undefined && changeOf(category, acceptedOf(declaration, from)) === null)
  );
};

export interface WaitingMovesOfFunction {
  (declaration: AcceptedDeclaration | null, categories: PersonalCategories): ReadonlySet<string>;
}

// Each move of a value, `[from, into]` as JSON, that waits for an operator: to a category that keeps
// less than one some field the code marks in it may have values in, as long as the database has not
// accepted that field in it alone. A field it knows nothing of yet may have values anywhere.
export const waitingMovesOf: WaitingMovesOfFunction = (declaration, categories) => {
  const waiting = new Set<string>();
  for (const [id, { category: into }] of categories.fields) {
    const field = acceptedFieldOf(declaration, id);
    const category = categories.of(into);
    if (solelyIn(field, into) || category === undefined) continue;
    for (const from of field?.categories ?? Object.keys(declaration?.categories ?? {})) {
      if (from !== into && changeOf(category, acceptedOf(declaration, from)) !== null) {
        waiting.add(JSON.stringify([from, into]));
      }
    }
  }
  return waiting;
};

// What the ids of the fields of one event, command or process start with.
const ownerOf = (id: string): string => id.slice(0, id.lastIndexOf(":") + 1);

// Whether both were in a place accepted at once, as those named one after another were.
const sharesPlace = (one: AcceptedField, other: AcceptedField): boolean =>
  placesOf(other).some(({ acceptedAt }) =>
    placesOf(one).some((place) => place.acceptedAt === acceptedAt),
  );

type SkippedEvents = NonNullable<AcceptedFieldPlace["skipped"]>;

export interface WalkedFieldsArgs {
  readonly declaration: AcceptedDeclaration | null;
  readonly categories: PersonalCategories;
  // The position the walk went on from and the one it went through, with whether it reached the end,
  // the stores included.
  readonly from: number;
  readonly through: number;
  readonly ended: boolean;
  // The first event it has yet to come back to, as it left it in an older shape, `0` for none, and
  // those it left so since `from`, by the owner of their fields.
  readonly waiting: number;
  readonly skipped: ReadonlyMap<string, SkippedEvents>;
  // The instance walking.
  readonly instance?: string | undefined;
}

// The events of the field's the walk left so: those known from before, but the ones it went through
// again since, and the new ones past what it told as brought. Of a place it tells nothing of yet,
// any up to `from` may be.
const skippedBy = (
  { walked = 0, skipped }: AcceptedField,
  { from, through, waiting }: Pick<WalkedFieldsArgs, "from" | "through" | "waiting">,
  now: SkippedEvents | undefined,
): SkippedEvents | undefined => {
  const told = skipped === undefined ? walked : skipped.first - 1;
  const known =
    skipped ??
    (walked === 0 && waiting > 0
      ? { first: waiting, last: from, version: Number.MAX_SAFE_INTEGER }
      : undefined);
  const left = [
    known !== undefined && {
      ...known,
      first: from < known.first ? Math.max(known.first, through + 1) : known.first,
      last: from >= known.first && through >= known.last ? Math.min(known.last, from) : known.last,
    },
    now !== undefined && { ...now, first: Math.max(now.first, told + 1) },
  ].filter((events) => events !== false && events.first <= events.last) as SkippedEvents[];
  return left.length === 0
    ? undefined
    : {
        first: Math.min(...left.map(({ first }) => first)),
        last: Math.max(...left.map(({ last }) => last)),
        version: Math.max(...left.map(({ version }) => version)),
      };
};

export interface WalkedFieldsFunction {
  (args: WalkedFieldsArgs): AcceptedDeclaration | null;
}

// The declaration once the walk brought the values of the fields that moved as far as `through`,
// `null` when that changes nothing of it: at the end, none is left where its field was, but for
// what waits there for some other field's move. A command's are brought last, so only the end tells.
export const walkedFields: WalkedFieldsFunction = ({
  declaration,
  categories,
  from,
  through,
  waiting,
  skipped: now,
  ended,
  instance,
}) => {
  const walked: Record<string, AcceptedField> = {};
  const moves = waitingMovesOf(declaration, categories);
  for (const [id, { category }] of categories.fields) {
    const field = acceptedFieldOf(declaration, id);
    if (field === undefined || markedIn(field) !== category) continue;
    if (field.behind === undefined && field.brought === undefined) continue;
    const { behind = {}, brought, ahead, skipped, begun, ended: sum, own, ...place } = field;
    const bringing = ended ? undefined : brought;
    const left = Object.entries(behind).filter(
      ([name]) => !ended || moves.has(JSON.stringify([name, category])),
    );
    const command = id.startsWith(COMMAND_FIELDS);
    const far = Math.max(
      field.walked ?? 0,
      command ? (ended ? Math.max(through, STORED_AT) : 0) : through,
    );
    const over = skippedBy(
      field,
      { from, through, waiting },
      now.get(id.slice(0, id.lastIndexOf(":"))),
    );
    const stands =
      left.length === Object.keys(behind).length &&
      far === (field.walked ?? 0) &&
      JSON.stringify(over) === JSON.stringify(skipped);
    const told = ended && placesOf(field).some(({ fromLedger }) => fromLedger);
    if (stands && ahead === undefined && bringing === brought && !told) continue;
    // What another instance ended here meanwhile, or the database of an earlier move did, this walk
    // tells nothing of, nor of what code that counted none ended before it.
    const counted =
      sum !== undefined &&
      (!ended ||
        ((begun === undefined || begun === instance) &&
          place.endedAgain === undefined &&
          !place.before?.some(({ fromLedger }) => fromLedger)));
    const whole = ended && counted && left.length === 0 && over === undefined;
    const walking = begun ?? instance;
    walked[id] = {
      ...(told ? judgedHere(place) : place),
      ...(far === 0 ? {} : { walked: far }),
      ...(whole ? { whole } : {}),
      ...(counted && !(whole && sum === 0) ? { ended: sum } : {}),
      ...(counted && own ? { own } : {}),
      ...(ended || walking === undefined ? {} : { begun: walking }),
      ...(over === undefined ? {} : { skipped: over }),
      ...(left.length === 0 ? {} : { behind: Object.fromEntries(left) }),
      ...(bringing === undefined ? {} : { brought: bringing }),
    };
  }
  // What a copy held of the names the code dropped went with the fields it brought in their places:
  // one marked later has nothing of theirs. One in none of those, as after a rollback, is still so.
  const broughtHere = Object.keys(walked).flatMap((id) => {
    const field = acceptedFieldOf(declaration, id);
    return ended && field?.brought !== undefined ? [{ owner: ownerOf(id), field }] : [];
  });
  for (const [id, one] of Object.entries(declaration?.fields ?? {})) {
    const { brought, ...field } = one;
    const isGone = broughtHere.some(
      (other) => other.owner === ownerOf(id) && sharesPlace(other.field, one),
    );
    if (brought !== undefined && !categories.fields.has(id) && isGone) walked[id] = field;
  }
  return declaration === null || Object.keys(walked).length === 0
    ? null
    : { ...declaration, fields: { ...declaration.fields, ...walked } };
};

const begunBy = <Place extends AcceptedFieldPlace>(
  place: Place,
  instance: string | undefined,
): Place =>
  instance === undefined || place.begun !== undefined ? place : { ...place, begun: instance };

export interface WithEndedArgs {
  // What each move ended, by when it was accepted: the digest of each value not told before, and
  // the ids of their fields, `undefined` among them for one nothing says the field of.
  readonly moves: readonly {
    readonly acceptedAt: string;
    readonly digests: readonly number[];
    readonly fields: ReadonlySet<string | undefined>;
  }[];
  readonly instance?: string | undefined;
}

export interface WithEndedFunction {
  (declaration: AcceptedDeclaration | null, args: WithEndedArgs): AcceptedDeclaration | null;
}

// The declaration once the transaction that ends the values tells which, under every place accepted
// with the move, `null` when that changes nothing of it. What the ledger tells whole of one stays as
// told, so a copy that stops halfway goes on by the same.
export const withEnded: WithEndedFunction = (declaration, { moves, instance }) => {
  if (declaration === null) return null;
  const byTime = new Map(moves.map((move) => [move.acceptedAt, move]));
  let changed = false;
  const told = <Place extends AcceptedFieldPlace>(id: string, place: Place): Place => {
    const move = byTime.get(place.acceptedAt);
    if (move === undefined || (place.ended === undefined && !place.whole)) return place;
    const mine = move.fields.has(id) || move.fields.has(undefined);
    const again = place.fromLedger === true && place.whole === true;
    if (again ? place.endedAgain : move.digests.length === 0 && (!mine || place.own)) return place;
    changed = true;
    return again
      ? { ...place, endedAgain: true }
      : {
          ...begunBy(place, instance),
          ended: addEnded(place.ended ?? 0, move.digests),
          ...(mine ? { own: true } : {}),
        };
  };
  const fields = Object.fromEntries(
    Object.entries(declaration.fields ?? {}).map(([id, field]) => [
      id,
      {
        ...told(id, field),
        ...(field.before === undefined
          ? {}
          : { before: field.before.map((place) => told(id, place)) }),
      },
    ]),
  );
  return changed ? { ...declaration, fields } : null;
};

export interface WalkedAheadFunction {
  (
    declaration: AcceptedDeclaration | null,
    // Each value moved, by the id of its field, with the category it is in now and the position of
    // its event.
    moved: readonly { readonly id: string; readonly into: string; readonly position: number }[],
    // The instance walking.
    instance?: string,
  ): AcceptedDeclaration | null;
}

// The declaration once the transaction that moves the values tells which, `null` when that changes
// nothing of it: a walk that stops before the end of its batch leaves the rest where it was.
export const walkedAhead: WalkedAheadFunction = (declaration, moved, instance) => {
  const told: Record<string, AcceptedField> = {};
  for (const { id, into, position } of moved) {
    const field = told[id] ?? acceptedFieldOf(declaration, id);
    if (field?.behind === undefined || markedIn(field) !== into || walkedPast(field, position)) {
      continue;
    }
    told[id] = { ...begunBy(field, instance), ahead: [...(field.ahead ?? []), position] };
  }
  return declaration === null || Object.keys(told).length === 0
    ? null
    : { ...declaration, fields: { ...declaration.fields, ...told } };
};

// Whether the code may have named the other after the one, as it took over the place it was in.
const mayFollow = (other: AcceptedField, one: AcceptedField): boolean =>
  other !== one &&
  lastNamedAt(other) > one.acceptedAt &&
  lastNamedAt(other) > lastNamedAt(one) &&
  placesOf(other).some(
    ({ acceptedAt, categories }) =>
      acceptedAt === one.acceptedAt && sameCategories(categories, one.categories),
  );

// The last name of each value: those no other was named after since. Where it may have been after
// any of several, nothing tells which are gone.
const lastNames = (fields: readonly AcceptedField[]): readonly AcceptedField[] =>
  fields
    .toSorted((one, other) => codePointOrder(lastNamedAt(one), lastNamedAt(other)))
    .reduce<readonly AcceptedField[]>((left, field) => {
      const before = left.filter((one) => mayFollow(field, one));
      return before.length === 1 ? left.filter((one) => one !== before[0]) : left;
    }, fields);

// Whether a field the code marks beside `id` may have been named after one of those.
const takenByMarked = (
  declaration: AcceptedDeclaration | null,
  categories: PersonalCategories,
  id: string,
  ones: readonly AcceptedField[],
): boolean =>
  Object.entries(declaration?.fields ?? {}).some(
    ([other, field]) =>
      other.startsWith(ownerOf(id)) &&
      categories.fields.has(other) &&
      ones.some((one) => mayFollow(field, one)),
  );

// The fields one the database knows nothing of may have been renamed from: those of the same event,
// command or process the code no longer marks.
const takenOver = (
  declaration: AcceptedDeclaration | null,
  categories: PersonalCategories,
  id: string,
): readonly AcceptedField[] => {
  const beside = leftBeside(declaration, categories, id);
  // One the code still has took them over, and may give this one its value: any may tell where.
  return takenByMarked(declaration, categories, id, beside) ? beside : lastNames(beside);
};

export interface TakenNamesFunction {
  (
    declaration: AcceptedDeclaration | null,
    categories: PersonalCategories,
    id: string,
  ): readonly (readonly string[])[];
}

// The values the field may have been named after, each by the names, no longer marked, it went by.
export const takenNames: TakenNamesFunction = (declaration, categories, id) => {
  const field = acceptedFieldOf(declaration, id);
  const owner = ownerOf(id);
  const formers = Object.entries(declaration?.fields ?? {}).filter(
    ([other, one]) =>
      field !== undefined &&
      other.startsWith(owner) &&
      !categories.fields.has(other) &&
      mayFollow(field, one),
  );
  return formers.map(([, one]) =>
    formers
      .filter(([, other]) => other === one || mayFollow(other, one) || mayFollow(one, other))
      .map(([other]) => other.slice(owner.length)),
  );
};

// Whether the ledger tells the field was marked beside those, which others took the place of.
const markedBeside = (
  told: Readonly<Record<string, AcceptedField>>,
  id: string,
  left: readonly AcceptedField[],
): boolean => {
  const field = told[id];
  return (
    field !== undefined &&
    left.every(
      (one) =>
        !sharesPlace(one, field) &&
        Object.entries(told).some(([other, taking]) => other !== id && mayFollow(taking, one)),
    )
  );
};

// Where the database accepted the values of such a field: in those of the ones it took over.
const inheritedOf = (
  declaration: AcceptedDeclaration | null,
  categories: PersonalCategories,
  id: string,
): AcceptedField | undefined => {
  const left = takenOver(declaration, categories, id);
  const [first] = left;
  if (first === undefined) return undefined;
  const { behind: _, brought: __, ...field } = first;
  const behind = Object.assign({}, ...left.map((each) => each.behind));
  const { brought } = left.find((one) => one.brought !== undefined) ?? {};
  return {
    ...field,
    ...(brought === undefined ? {} : { brought }),
    categories: [...new Set(left.flatMap(({ categories: held }) => held))],
    ...(Object.keys(behind).length === 0 ? {} : { behind }),
  };
};

// How far a walk brought the values of every one it took over, none left behind.
const walkedUnder = (formers: readonly AcceptedField[]): number | undefined =>
  formers.reduce<number | undefined>(
    (least, { walked, behind, skipped }) =>
      least === undefined || walked === undefined || behind !== undefined || skipped !== undefined
        ? undefined
        : Math.min(least, walked),
    formers.length === 0 ? undefined : Number.POSITIVE_INFINITY,
  );

const sameRule = (one: CategoryRule, other: CategoryRule): boolean =>
  one.survivesRequest === other.survivesRequest &&
  one.survivesObjection === other.survivesObjection &&
  one.survivesTenant === other.survivesTenant &&
  one.retention?.months === other.retention?.months &&
  one.retention?.ms === other.retention?.ms;

// What keeps as much as either, until the code or an operator's acceptance settles on one: of two
// retentions neither of which always lasts as long as the other, the one in force.
const widest = (known: CategoryRule, declared: CategoryRule): CategoryRule => ({
  retention: lastsAsLong(declared.retention, known.retention)
    ? declared.retention
    : known.retention,
  survivesRequest: known.survivesRequest || declared.survivesRequest,
  survivesObjection: known.survivesObjection || declared.survivesObjection,
  survivesTenant: known.survivesTenant || declared.survivesTenant,
});

export interface DeclarationAcceptance {
  /**
   * Takes in what the code declares: at once, what keeps as much as the database accepted or more
   * and what changes a category no data is held of; the rest waits. First, what the forget ledger
   * holds accepted since, as a database that went back to a copy lacks it. What the start does, and
   * a restore found while the app runs.
   */
  settle(): Promise<void>;
  /**
   * Settles again unless the last settle finished, and rejects while one does not: with
   * `ForgetLedgerUnavailableError` when the ledger could not be read, with the database's own error
   * otherwise. The database may have gone back to a copy that accepted less, so nothing is destroyed
   * before.
   */
  current(): Promise<void>;
  /**
   * Once this instance stored data under a key it made: settles again if it keeps the data for
   * longer than the database accepted, as other code may have started while none was held. Never
   * rejects.
   */
  stored(events: readonly StoredEvent[]): Promise<void>;
  /**
   * What waits for `accept`: the categories in the order they are declared, then the fields moved.
   */
  changes(): Promise<readonly PersonalDataChange[]>;
  /**
   * Accepts what `changes` lists, and resolves to it. Recorded in the forget ledger first, so it
   * rejects with `ForgetLedgerUnavailableError`, accepting nothing, when that takes no write.
   * `changing` runs before the first write.
   */
  accept(changing?: () => void): Promise<readonly PersonalDataChange[]>;
  /**
   * Tells the forget ledger how far the walks of the declaration's fields that ended went, so a
   * copy restored from before them takes its values where the database had brought them. Resolves
   * to whether the ledger tells it now: not without a ledger, nor while the tenant's fence is not
   * open, which hears nothing. Rejects when the ledger takes no read or write, nothing undone.
   */
  walked(declaration: AcceptedDeclaration): Promise<boolean>;
}

// Whether a copy has in the clear all it holds of a field that its database had marked.
const broughtNothing = ({ brought }: AcceptedField): boolean =>
  brought !== undefined && Object.keys(brought).length === 0;

// The categories of the field where the database a copy was taken from may have what the copy holds
// of it in the clear, written before the code marked it at all: in any the first place had, which has
// several once the field took over others renamed at once.
const takenInTheClear = (field: AcceptedField): readonly string[] => {
  const places = placesOf(field);
  const positions = [1, ...places.map(({ walked = 0 }) => walked + 1)];
  const there = new Set([
    ...(places[0]?.categories ?? []),
    ...positions.map((position) => clearAt(field, "", position)),
  ]);
  return field.categories.filter((category) => there.has(category));
};

export interface CreateDeclarationAcceptanceArgs extends ReadDeclarationLedgerArgs {
  /**
   * The database as the adapter opened it.
   */
  readonly storage: Pick<Storage, "transact" | "acceptedDeclaration" | "fence">;
  readonly categories: PersonalCategories;
  /**
   * The keys this instance made that no event it stored was sealed under yet.
   */
  readonly newKeys: Pick<NewKeys, "storedIn">;
  /**
   * Has the walk go through every value again, as those a copy restored holds are yet to be brought
   * where the database it was taken from had them.
   */
  readonly walkAll: (checkpoints: CheckpointStore) => Promise<void>;
  /**
   * What is told of what the moves taken in from the ledger ended, read once they are.
   */
  readonly endedTold?: Pick<EndedToldReader, "read"> | undefined;
  readonly clock: Pick<Clock, "now">;
  readonly logger: Logger;
}

export interface CreateDeclarationAcceptanceFunction {
  (args: CreateDeclarationAcceptanceArgs): DeclarationAcceptance;
}

export const createDeclarationAcceptance: CreateDeclarationAcceptanceFunction = ({
  storage,
  categories,
  ledger,
  formers,
  newKeys,
  walkAll,
  endedTold,
  clock,
  logger,
}) => {
  const declared = categories.all.map((category) => ({
    category,
    name: category.name,
    rule: ruleOf(category),
  }));
  const fields = [...categories.fields];
  const order = new Map(declared.map(({ name }, at) => [name, at]));
  const ownOf = (id: string): string => categories.fields.get(id)?.category as string;

  // When the database accepted the law, by a name any object may have a property of.
  const acceptedLaw = (laws: AcceptedDeclaration["laws"], name: string): string | undefined =>
    new Map(Object.entries(laws ?? {})).get(name);

  // Of the laws declared that the database has not accepted, those that end what the category kept
  // under the declared ones it has. With none of those, as where the code replaces every law, each
  // is judged against what the database accepted the category kept, which `erasedBy` is told
  // against: never against no law, under which everything would count as kept. A database that
  // knows of no law yet accepts them all with nothing to ask.
  const lawsEnding = (
    accepted: AcceptedDeclaration | null,
    category: PersonalCategory,
    erasedBy: PersonalDataChange["erasedBy"],
  ): readonly PrivacyLaw[] => {
    if (accepted?.laws === undefined) return [];
    const known = categories.laws.filter(
      ({ name }) => acceptedLaw(accepted.laws, name) !== undefined,
    );
    const arriving = categories.laws.filter((law) => !known.includes(law));
    const kept = known.length === 0 ? ACCEPTED_KEPT : survives(known, category);
    return arriving
      .filter((law) => {
        const lets = law.keeps(category);
        return (
          (erasedBy.includes("requested") && kept.request && !lets.request) ||
          (erasedBy.includes("objection") && kept.objection && !lets.objection)
        );
      })
      .map(({ name }) => name);
  };

  const ownChangesIn = (
    accepted: AcceptedDeclaration | null,
  ): ReadonlyMap<string, PersonalDataChange> =>
    new Map(
      categories.all.flatMap((category) => {
        const change = changeOf(category, acceptedOf(accepted, category.name));
        return change === null
          ? []
          : [
              [
                category.name,
                { ...change, moved: null, laws: lawsEnding(accepted, category, change.erasedBy) },
              ],
            ];
      }),
    );

  // A field's values the database accepted in a category that keeps more than the one the code
  // moved it to, by both, with the ids of the fields.
  const movesIn = (
    accepted: AcceptedDeclaration | null,
  ): readonly { readonly change: PersonalDataChange; readonly ids: readonly string[] }[] => {
    const moves = new Map<
      string,
      { readonly change: Omit<PersonalDataChange, "moved">; readonly from: string; ids: string[] }
    >();
    const ending = (
      category: PersonalCategory,
      change: Omit<PersonalDataChange, "moved" | "laws">,
    ) => ({
      ...change,
      laws: lawsEnding(accepted, category, change.erasedBy),
    });
    for (const [id, { category: to }] of fields) {
      const field = acceptedFieldOf(accepted, id);
      const category = categories.of(to);
      if (field === undefined || category === undefined) continue;
      for (const from of field.categories) {
        const change = from === to ? null : changeOf(category, acceptedOf(accepted, from));
        if (change === null) continue;
        const pair = JSON.stringify([to, from]);
        const known = moves.get(pair);
        if (known === undefined)
          moves.set(pair, { change: ending(category, change), from, ids: [id] });
        else known.ids.push(id);
      }
    }
    return [...moves.values()]
      .sort(
        (one, other) =>
          (order.get(one.change.category) ?? 0) - (order.get(other.change.category) ?? 0) ||
          codePointOrder(one.from, other.from),
      )
      .map(({ change, from, ids }) => ({
        change: {
          ...change,
          moved: {
            from,
            fields: ids.map((id) => categories.fields.get(id)?.name as string).sort(codePointOrder),
          },
        },
        ids,
      }));
  };

  const changesIn = (accepted: AcceptedDeclaration | null): readonly PersonalDataChange[] => [
    ...ownChangesIn(accepted).values(),
    ...movesIn(accepted).map(({ change }) => change),
  ];

  // The laws the database has accepted once it holds `accepted`: those it had, each with when it
  // first took it, and of the others declared each one that ends nothing still waiting. One the
  // code no longer declares stays, so that an instance still on the code before a law, or after
  // one, neither moves its date nor makes the database ask for it again: what the app is under is
  // what the code declares, and what such a law alone required kept waits by its category.
  const lawsOver = (accepted: AcceptedDeclaration): Readonly<Record<string, string>> => {
    const at = clock.now().toISOString();
    const ending = new Set(changesIn(accepted).flatMap(({ laws }) => laws));
    return Object.fromEntries([
      ...Object.entries(accepted.laws ?? {}),
      ...categories.laws.flatMap(({ name }): [string, string][] =>
        acceptedLaw(accepted.laws, name) !== undefined || ending.has(name) ? [] : [[name, at]],
      ),
    ]);
  };

  const sameLaws = (
    known: AcceptedDeclaration["laws"],
    laws: Readonly<Record<string, string>>,
  ): boolean =>
    known !== undefined &&
    Object.keys(known).length === Object.keys(laws).length &&
    Object.entries(laws).every(([name, at]) => acceptedLaw(known, name) === at);

  // The kinds each category ever held once the declared ones are in, `null` where they already are.
  const kindsOver = (
    known: AcceptedDeclaration["kinds"],
  ): NonNullable<AcceptedDeclaration["kinds"]> | null => {
    const more = categories.all.flatMap(({ name, holds }): [string, readonly string[]][] => {
      const before = kindsEverIn(known, name);
      const kinds = [...new Set([...before, ...(holds ?? [])])];
      return kinds.length === before.length ? [] : [[name, kinds.sort(codePointOrder)]];
    });
    return more.length === 0 ? null : Object.fromEntries([...Object.entries(known ?? {}), ...more]);
  };

  // Whether the database accepted every law declared.
  const underDeclared = (accepted: AcceptedDeclaration | null): boolean =>
    categories.laws.every(({ name }) => acceptedLaw(accepted?.laws, name) !== undefined);

  // Replaces the rules and fields `next` gives, leaving every other as it is, and the laws by what
  // then waits.
  const replace = async (
    next: (
      transaction: StorageTransaction,
      accepted: AcceptedDeclaration,
    ) => Promise<{
      readonly categories: Readonly<Record<string, AcceptedCategory>>;
      readonly fields: Readonly<Record<string, AcceptedField>>;
    }>,
  ): Promise<void> =>
    storage.transact(async (transaction) => {
      const accepted = (await transaction.acceptedDeclaration.get()) ?? { categories: {} };
      const replaced = await next(transaction, accepted);
      const rules = Object.fromEntries(
        Object.entries(replaced.categories).map(([name, rule]) => [
          name,
          ruledBy(rule, acceptedOf(accepted, name)),
        ]),
      );
      const moved = Object.keys(replaced.fields).length > 0;
      const taken: AcceptedDeclaration = {
        ...accepted,
        categories: { ...accepted.categories, ...rules },
        ...(moved ? { fields: { ...accepted.fields, ...replaced.fields } } : {}),
      };
      const laws = lawsOver(taken);
      const kinds = kindsOver(accepted.kinds);
      if (
        Object.keys(replaced.categories).length === 0 &&
        !moved &&
        kinds === null &&
        sameLaws(accepted.laws, laws)
      ) {
        return;
      }
      if (Object.values(replaced.fields).some(({ brought }) => brought !== undefined)) {
        await walkAll(transaction.checkpointStore);
      }
      await transaction.acceptedDeclaration.put({
        ...taken,
        laws,
        ...(kinds === null ? {} : { kinds }),
      });
    });

  // What the database holds and the ledger does not: never in the way of a start, whose next tries
  // again.
  const recordIn = async (held: DeclarationLedger): Promise<void> => {
    const accepted = await storage.acceptedDeclaration.get();
    await held.record(accepted ?? { categories: {} }).catch((error: unknown) => {
      logger.error("the forget ledger did not take the personal data declaration accepted", {
        error,
      });
    });
  };

  const fromLedger = async <T>(read: () => Promise<T>): Promise<T> => {
    try {
      return await read();
    } catch (error) {
      throw new ForgetLedgerUnavailableError(error);
    }
  };
  let warnedOf = "";
  // By itself, as what follows waits for a ledger that may not answer while data goes on coming.
  const takeKinds = async (current: AcceptedDeclaration | null): Promise<void> => {
    if (current === null || kindsOver(current.kinds) === null) return;
    await storage.transact(async ({ acceptedDeclaration }) => {
      const accepted = (await acceptedDeclaration.get()) ?? current;
      const kinds = kindsOver(accepted.kinds);
      if (kinds !== null) await acceptedDeclaration.put({ ...accepted, kinds });
    });
  };
  const takeIn = async (): Promise<void> => {
    const current = await storage.acceptedDeclaration.get();
    await takeKinds(current);
    const held = await fromLedger(() => readDeclarationLedger({ ledger, formers }));
    const behind = held.latest > latestOf(current);
    const known = [
      ...new Set([...declared.map(({ name }) => name), ...Object.keys(current?.categories ?? {})]),
    ];
    const since: ReadonlyMap<string, AcceptedCategory> = behind
      ? await fromLedger(() => held.rules(known))
      : new Map();
    // With where each name the code no longer marks went, as what the copy holds may be under it.
    const sinceFields: ReadonlyMap<string, AcceptedField> = behind
      ? await fromLedger(async () =>
          held.fields(
            [
              ...new Set([
                ...fields.map(([id]) => id),
                ...Object.keys(current?.fields ?? {}),
                ...(await held.named()),
              ]),
            ],
            known,
          ),
        )
      : await fromLedger(async () => {
          const further = await held.further(
            Object.fromEntries(
              Object.entries(current?.fields ?? {}).filter(([id]) => categories.fields.has(id)),
            ),
          );
          if (further.size === 0) return new Map<string, AcceptedField>();
          const told = await held.fields([...further.keys()], known);
          return new Map(
            [...told].filter(([id, listed]) => wentFurther(current?.fields?.[id], listed)),
          );
        });
    const differs =
      declared.some(({ name, rule }) => {
        const known = since.get(name) ?? acceptedOf(current, name);
        return known === undefined || !sameRule(known, rule);
      }) ||
      fields.some(
        ([id, { category }]) =>
          !solelyIn(sinceFields.get(id) ?? acceptedFieldOf(current, id), category),
      );
    if (since.size > 0 || sinceFields.size > 0 || differs || !underDeclared(current)) {
      await replace(async ({ personalKeys, eventStore, scheduler }, accepted) => {
        // Another instance may have taken it meanwhile, and gone on from there.
        const taking = held.latest > latestOf(accepted);
        const replaced = new Map(taking ? since : []);
        const replacedFields = new Map<string, AcceptedField>();
        // Past every other, as the clock of the instance that accepted one may run ahead: of two
        // declarations, the one accepted last is in force.
        const acceptedAt = new Date(
          Math.max(clock.now().getTime(), latestOf(accepted) + 1, held.latest + 1),
        ).toISOString();
        const holding = await personalKeys.categories();
        // Inactivity past the app's own retention forgets a person as a whole, one who holds no
        // key too, whom any event may name.
        const last = await eventStore.lastPosition();
        const anyEvent = last > 0;
        // No dead letter is filed without an event beside it or before it.
        const holdsAny = anyEvent || (taking && (await scheduler.list({ limit: 1 })).length > 0);
        const sealed = (name: string): boolean =>
          name === DEFAULT_PERSONAL_CATEGORY ? anyEvent : holding.includes(name);
        // What the ledger was never told of, as a new name moves nothing, by the names it took over.
        const toldOf: AcceptedDeclaration = {
          ...accepted,
          fields: { ...accepted.fields, ...Object.fromEntries(sinceFields) },
        };
        const placedOf = fields.map(([id, { category: own }]) => {
          const inCopy = acceptedFieldOf(accepted, id);
          const inherited =
            inCopy === undefined &&
            !markedBeside(toldOf.fields ?? {}, id, takenOver(accepted, categories, id))
              ? inheritedOf(accepted, categories, id)
              : undefined;
          const former = inCopy ?? inherited;
          const unnamed = taking && inCopy === undefined;
          const told =
            sinceFields.get(id) ?? (unnamed ? inheritedOf(toldOf, categories, id) : undefined);
          const midWalk = wentFurther(inCopy, told);
          const listed = taking || midWalk ? told : undefined;
          // Of a place the copy is in too, the copy knows more: how far its own walk went, unless
          // the database's went on.
          const inLedger =
            listed === undefined || (listed.acceptedAt === inCopy?.acceptedAt && !midWalk)
              ? undefined
              : takenFromLedger(withEarlier(listed, inCopy), former);
          // A copy that knows nothing of the field has in the clear what it holds of it, until its
          // walk ends, whatever deploys come before that.
          const unsealed =
            former === undefined ? holdsAny && inLedger !== undefined : broughtNothing(former);
          const taken = inLedger ?? former;
          // One left as told while the code did not mark it says as little of where its walk went.
          const isTold =
            inLedger !== undefined || (taken?.fromLedger === true && taken.walked === undefined);
          const placed =
            unsealed && taken !== undefined && isTold ? walkedThere(taken, last) : taken;
          const values: Whereabouts =
            inLedger === undefined
              ? placed === undefined
                ? new Map()
                : whereaboutsOf(placed)
              : whereaboutsIn(former, inLedger);
          const brought: ReadonlyMap<string, readonly Brought[]> =
            inLedger === undefined
              ? new Map(
                  Object.entries(placed?.brought ?? {}).map(([name, theirs]) => [
                    name,
                    theirs.map((there) => ({ there, as: there })),
                  ]),
                )
              : broughtIn(former, inLedger, last);
          const clear = unsealed && placed !== undefined ? takenInTheClear(placed) : [];
          return {
            id,
            own,
            inCopy,
            inLedger,
            placed,
            values,
            brought,
            unsealed,
            clear,
            midWalk,
          };
        });
        // A category holds what is on its way there too: what a move that no walk followed yet took,
        // and what waits to go where the code still marks it.
        const counted = new Set(
          placedOf.flatMap(({ own, placed, values }) =>
            [...values].flatMap(([name, as]) =>
              sealed(name) ? [as, ...(placed && markedIn(placed) === own ? [own] : [])] : [],
            ),
          ),
        );
        const holds = (name: string): boolean => sealed(name) || counted.has(name);
        for (const { category, name, rule } of declared) {
          const known = replaced.get(name) ?? acceptedOf(accepted, name);
          const settled =
            known === undefined || !holds(name) || changeOf(category, known) === null
              ? rule
              : widest(known, rule);
          if (known === undefined || !sameRule(known, settled)) {
            replaced.set(name, ruledBy({ ...settled, acceptedAt }, known));
          }
        }
        // A field's values stay in a category that keeps more than the one the code marks it in,
        // until an operator accepts their move: only one no data is held of goes. To one that
        // keeps as much, they move with nothing to accept.
        const ruleIn = (name: string): AcceptedCategory | undefined =>
          replaced.get(name) ?? acceptedOf(accepted, name);
        for (const { id, own, inCopy, inLedger, placed, values, brought, ...held } of placedOf) {
          if (placed === undefined) {
            replacedFields.set(id, { categories: [own], acceptedAt });
            continue;
          }
          const category = categories.of(own);
          const asks = (name: string): boolean =>
            category !== undefined && changeOf(category, ruleIn(name)) !== null;
          // Judged by where they may be, where the database a copy was taken from had brought them
          // in one, and by what was accepted of them there since.
          const asking = [...values].flatMap(([name, counted]) => {
            const waiting = (brought.get(name) ?? [{ there: name, as: counted }])
              .filter(
                ({ there, as }) =>
                  there !== own && asks(there) && asks(there === name ? counted : as),
              )
              .map(({ there }) => there);
            return sealed(name) && waiting.length > 0 ? [[name, waiting] as const] : [];
          });
          // What it holds in the clear waits where the database has it.
          const clear = held.clear.filter((there) => there !== own && asks(there));
          const next = [...new Set([...clear, ...asking.flatMap(([, waiting]) => waiting), own])];
          const apart = asking.filter(([name, waiting]) => waiting.some((there) => there !== name));
          // As the database itself does, which recorded it once its walk brought them there.
          checkRecordedCategories({
            categories,
            recorded: [],
            unread: [...new Set([...clear, ...apart.flatMap(([, waiting]) => waiting)])],
          });
          const bringing = (field: AcceptedField): AcceptedField =>
            apart.length === 0 && !held.unsealed
              ? field
              : { ...field, brought: Object.fromEntries(apart) };
          const renamed =
            inCopy === undefined && !sinceFields.has(id) ? { renamed: acceptedAt } : {};
          if (!sameCategories(placed.categories, next)) {
            // A move that waited and has nothing to wait for in the copy was accepted by nobody.
            const unanswered = inLedger !== undefined && markedIn(placed) === own;
            replacedFields.set(
              id,
              bringing({
                ...movedTo(placed, next, acceptedAt, values),
                ...(unanswered ? { unanswered } : {}),
                ...renamed,
              }),
            );
          } else if (placed !== inCopy && !held.midWalk) {
            // One taken mid-walk whose field stays in that place goes on with its own walk, which
            // takes its values where the database's did, at every start.
            // One the code only calls otherwise is where a walk had brought it all the same.
            const walked = held.unsealed
              ? placed.walked
              : inCopy === undefined && inLedger === undefined
                ? walkedUnder(takenOver(accepted, categories, id))
                : undefined;
            replacedFields.set(
              id,
              bringing({
                ...inPlace(placed, values),
                ...(walked === undefined ? {} : { walked }),
                ...renamed,
              }),
            );
          }
        }
        for (const [id, listed] of taking ? sinceFields : []) {
          const inCopy = acceptedFieldOf(accepted, id);
          if (categories.fields.has(id) || listed.acceptedAt === inCopy?.acceptedAt) continue;
          const went = takenFromLedger(withEarlier(listed, inCopy), inCopy);
          const { behind } = inPlace(went, whereaboutsIn(inCopy, listed));
          const unsealed = inCopy === undefined ? holdsAny : broughtNothing(inCopy);
          // It moves no more, so how far the walk went there stays told, and that the copy has in
          // the clear what it holds of it, for the code that marks it, or what it became.
          replacedFields.set(id, {
            ...went,
            ...(unsealed ? { brought: {} } : {}),
            ...(behind === undefined ? {} : { behind }),
          });
        }
        return {
          categories: Object.fromEntries(replaced),
          fields: Object.fromEntries(replacedFields),
        };
      });
    }
    await recordIn(held);
    const left = [
      ...new Set(
        changesIn(await storage.acceptedDeclaration.get()).map(({ category }) => category),
      ),
    ];
    if (left.length > 0 && warnedOf !== left.join()) {
      logger.warn(
        "the personal data declaration keeps less than what the database accepted: nothing is destroyed for it until an operator accepts it, as bounda personal-data changes --apply does",
        { categories: left },
      );
    }
    warnedOf = left.join();
  };

  // Whether the last settle begun finished: one that failed, or that the start of a frozen tenant
  // left for its thaw, did not. One begun earlier proves nothing, as a restore may have come since.
  let settled = false;
  let begun = 0;
  const finish = async (): Promise<void> => {
    settled = false;
    begun += 1;
    const mine = begun;
    await takeIn();
    if (endedTold !== undefined) {
      const accepted = await storage.acceptedDeclaration.get();
      await fromLedger(() => endedTold.read(accepted, true));
    }
    if (mine === begun) settled = true;
  };
  const settle = async (): Promise<void> => {
    try {
      await finish();
    } catch (error) {
      if (error instanceof ForgetLedgerUnavailableError) {
        logger.error(
          "what was accepted of the personal data declaration could not be read of the forget ledger: no personal data is destroyed until it is",
          { error: error.cause },
        );
        return;
      }
      logger.error(
        "the database could not take in the personal data declaration: no personal data is destroyed until it does",
        { error },
      );
      throw error;
    }
  };
  const current = async (): Promise<void> => {
    if (!settled) await finish();
  };

  // Whether the database would accept something of what this instance declares by itself.
  const keepsMore = (accepted: AcceptedDeclaration | null): boolean =>
    declared.some(({ name, rule }) => {
      const known = acceptedOf(accepted, name);
      return known === undefined || !sameRule(known, widest(known, rule));
    }) ||
    fields.some(([id, { category }]) => {
      const known = acceptedFieldOf(accepted, id);
      return known === undefined || !known.categories.includes(category);
    });

  const walked: DeclarationAcceptance["walked"] = async (declaration) => {
    if (ledger === null || (await storage.fence.read()).state !== "open") return false;
    await (await readDeclarationLedger({ ledger, formers })).walked(declaration);
    return true;
  };
  return {
    settle,
    current,
    stored: async (events) => {
      if (!newKeys.storedIn(events)) return;
      try {
        if (keepsMore(await storage.acceptedDeclaration.get())) await settle();
      } catch (error) {
        settled = false;
        logger.error("the personal data declaration could not be checked again", { error });
      }
    },
    changes: async () => changesIn(await storage.acceptedDeclaration.get()),
    walked,
    accept: async (changing) => {
      // Told before the ledger hears of it, which a fence may not cover.
      const fence = await storage.fence.read();
      if (fence.state !== "open") throw fenceError(fence);
      const recorded = async <T>(work: () => Promise<T>): Promise<T> => {
        try {
          return await work();
        } catch (error) {
          if (isFenceError(error)) throw error;
          throw new ForgetLedgerUnavailableError(error, "declaration");
        }
      };
      await current().catch((error: unknown) => {
        throw error instanceof ForgetLedgerUnavailableError
          ? new ForgetLedgerUnavailableError(error.cause, "declaration")
          : error;
      });
      const listed = await storage.acceptedDeclaration.get();
      const waiting = ownChangesIn(listed);
      const moves = movesIn(listed);
      if (listed === null || (waiting.size === 0 && moves.length === 0)) return [];
      const held = await recorded(() => readDeclarationLedger({ ledger, formers }));
      const accepting = declared.filter(({ name }) => waiting.has(name));
      const moving = [...new Set(moves.flatMap(({ ids }) => ids))];
      const at = Math.max(clock.now().getTime(), latestOf(listed) + 1, held.latest + 1);
      const acceptingAt = (
        from: AcceptedDeclaration,
        time: number,
      ): Readonly<Record<string, AcceptedCategory>> =>
        Object.fromEntries(
          accepting.map(({ name, rule }) => [
            name,
            ruledBy({ ...rule, acceptedAt: new Date(time).toISOString() }, acceptedOf(from, name)),
          ]),
        );
      const movingAt = (
        from: AcceptedDeclaration,
        time: number,
      ): Readonly<Record<string, AcceptedField>> =>
        Object.fromEntries(
          moving.map((id) => [
            id,
            movedTo(
              acceptedFieldOf(from, id) as AcceptedField,
              [ownOf(id)],
              new Date(time).toISOString(),
            ),
          ]),
        );
      changing?.();
      // A walk that ended since the declaration was read told the ledger under the change before
      // this one, which the ledger now takes as read then: whether the writes below take or not,
      // the ledger is told again of the walks that ended in what the database holds by then.
      // Not one that refused the change, which holds what that walk told it.
      const tellEnded = async (): Promise<void> => {
        try {
          const now = ledger === null ? null : await storage.acceptedDeclaration.get();
          if (now !== null) await walked(now);
        } catch (error) {
          logger.error("the forget ledger was not told how far the walks of personal data went", {
            error,
          });
        }
      };
      let taken: readonly string[] = [];
      let movedNow: readonly string[] = [];
      let mayHold = false;
      try {
        await recorded(() =>
          held.record(
            {
              ...listed,
              categories: { ...listed.categories, ...acceptingAt(listed, at) },
              fields: { ...listed.fields, ...movingAt(listed, at) },
            },
            () => {
              mayHold = true;
            },
          ),
        );
        // Only what was listed: a category that code keeping it for longer widened meanwhile, and a
        // field code marked in another category meanwhile, wait on. Accepted past what the ledger
        // just took, which lacks what changed meanwhile.
        await replace(async (_, accepted) => {
          const known = (name: string) => acceptedOf(accepted, name) as AcceptedCategory;
          taken = accepting
            .filter(
              ({ name, rule }) =>
                sameRule(known(name), rule) ||
                sameRule(known(name), acceptedOf(listed, name) as AcceptedCategory),
            )
            .map(({ name }) => name);
          const knownField = (id: string) => acceptedFieldOf(accepted, id) as AcceptedField;
          movedNow = moving.filter(
            (id) =>
              solelyIn(knownField(id), ownOf(id)) ||
              sameCategories(
                knownField(id).categories,
                (acceptedFieldOf(listed, id) as AcceptedField).categories,
              ),
          );
          const latest = latestOf(accepted);
          const unchanged = latest === latestOf(listed);
          const time = unchanged ? at : Math.max(latest, at) + 1;
          const rules = acceptingAt(accepted, time);
          const placed = movingAt(accepted, time);
          return {
            categories: Object.fromEntries(
              accepting.map(({ name }) => [
                name,
                taken.includes(name)
                  ? (rules[name] as AcceptedCategory)
                  : { ...known(name), acceptedAt: new Date(time).toISOString() },
              ]),
            ),
            fields: Object.fromEntries(
              moving.map((id) => [
                id,
                movedNow.includes(id)
                  ? (placed[id] as AcceptedField)
                  : movedTo(
                      knownField(id),
                      knownField(id).categories,
                      new Date(time).toISOString(),
                    ),
              ]),
            ),
          };
        });
        await recordIn(held);
      } finally {
        if (mayHold) await tellEnded();
      }
      const done = [
        ...[...waiting.values()].filter(({ category }) => taken.includes(category)),
        ...moves
          .filter(({ ids }) => ids.every((id) => movedNow.includes(id)))
          .map(({ change }) => change),
      ];
      logger.info("personal data declaration accepted", {
        categories: [...new Set(done.map(({ category }) => category))],
      });
      return done;
    },
  };
};
