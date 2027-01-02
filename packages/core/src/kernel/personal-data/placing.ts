import type { Storage, StorageTransaction } from "../../adapter/adapter.ts";
import type {
  AcceptedDeclaration,
  AcceptedField,
} from "../../adapter/storage/accepted-declaration-store.ts";
import type { EndedMove } from "../../adapter/storage/ended-moves.ts";
import type { ResealedEvent } from "../../adapter/storage/event-store.ts";
import type { KeyOrigin } from "../../adapter/storage/key-origins.ts";
import {
  DEFAULT_PERSONAL_CATEGORY,
  type HeldPersonalKey,
  type RetainKeyArgs,
} from "../../adapter/storage/personal-key-store.ts";
import type { Clock } from "../../contracts/clock.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { BOUNDA_AGGREGATE, type PersonalDataForgottenReason } from "../../modules/bounda-events.ts";
import { keepingUnread } from "../aggregate/unread.ts";
import { recordSealedForGood } from "../read-model/settled-scrubs.ts";
import { isRecord } from "../shared/merge-fields.ts";
import {
  acceptedFieldOf,
  acceptedOf,
  categoryAt,
  categorySince,
  fieldAcceptedAt,
  fieldPlace,
  keepingUnder,
  keepsAsMuch,
  leftWaiting,
  rulesOver,
  waitingMovesOf,
  waitsIn,
  walkedPast,
} from "./accepted-declaration.ts";
import { type LastActivityArgs, lastActivity } from "./activity.ts";
import { walkAgain, walkBegun, walkedStores, walkedThrough } from "./backfill.ts";
import {
  besideIn,
  firstMarked,
  hasBeside,
  itsDatabaseTookApart,
  markedSince,
  marksBeside,
  tookApart,
} from "./copied-fields.ts";
import {
  categoriesSealedIn,
  categoryOf,
  isSealed,
  type PersonalKey,
  type SealedValue,
} from "./crypto.ts";
import { endedCommandId } from "./ended-moves.ts";
import type { EndedTold } from "./ended-told.ts";
import { COMMAND_FIELDS } from "./field-categories.ts";
import {
  isCopy,
  markedIn,
  placesOf,
  sealedThrough,
  sealedUnderItsName,
  sinceMarked,
  whereaboutsOf,
} from "./field-moves.ts";
import { type Forgetting, forgettingsAmong } from "./forgettings.ts";
import {
  heldKeyOf,
  rewriteWaitsFor,
  sealedBeforeIn,
  waitsBehind,
  waitsBehindIn,
  wasIn as wasInBy,
} from "./held-moves.ts";
import {
  eventRecord,
  type HeldRecord,
  holdsCommand,
  letterRecord,
  type PlacedValuesArgs,
  scheduledRecord,
} from "./held-records.ts";
import { fieldCategory } from "./marks.ts";
import { fedFrom, namesThrough } from "./older-shapes.ts";
import { pastItsDays } from "./past-its-days.ts";
import { lifecycleStateOf } from "./process-state.ts";
import type { RetentionDueFunction } from "./reconciliation.ts";
import { createRenamedOrigins, type RenamedOriginsFunction } from "./renamed-origins.ts";
import { openedOrUnread, personsAfter } from "./reseal-batches.ts";
import {
  type ChosenKey,
  createResealKeys,
  doneWhereItWas,
  type FieldToSeal,
  type OpenSealedFunction,
  openSealedWith,
  planUpcastReseal,
  type ResealKeys,
  type SealedBefore,
  stoodThrough,
} from "./resealing.ts";
import { sealCopy } from "./sealed-copy.ts";
import { unlessElsewhere } from "./sealed-place.ts";
import type { PersonalKeys, PersonalKeyWrapping } from "./wrapped-keys.ts";
import { createYetNamed, type YetNamed } from "./yet-named.ts";

/**
 * Puts a person's values where their fields were accepted to be when a forgetting was asked for,
 * before it runs. A forgetting destroys keys, and until the walk moves a value it is under the key
 * of the category its field left: forgetting that category would take it along, and forgetting the
 * one it moved to would miss it.
 */
export interface ValuePlacing {
  /**
   * Before a forgetting asked for now is written down, so it names the keys the values moved to.
   * A value it reaches neither where it is nor where its field is stays for the walk, as nothing
   * the forget ledger holds would tell a copy restored that it moved. One for `reason` keeps what an
   * exemption does, and one without destroys all it covers.
   */
  now(
    personId: string,
    covers: (key: HeldPersonalKey) => boolean,
    reason?: PersonalDataForgottenReason,
  ): Promise<void>;
  /**
   * In a copy restored, takes the values of the persons' events between the two positions where the
   * database it was taken from had brought them, and with `null` those of what they scheduled, for
   * the walk to go on from there. An event is written in its current shape only where the walk
   * `rewrites` it, as what holds the walk off holds this off too.
   */
  bring(
    persons: Iterable<string>,
    between: {
      readonly after: number;
      readonly through: number;
      readonly rewrites: (position: number) => boolean;
    } | null,
  ): Promise<void>;
  /**
   * Unwraps the person's keys, so the transaction `asOf` runs in waits for no remote key service.
   */
  unwrap(personId: string, origins?: readonly KeyOrigin[]): Promise<void>;
  // What tells the walk that seals each value where the code marks its field.
  readonly marks: string;
  /**
   * In the transaction that applies a forgetting again, `committed` to be called once it did.
   */
  asOf(transaction: StorageTransaction, forgetting: AppliedAgain): Promise<PlacedAsOf>;
  readonly reaches: ReachesFunction;
  // What an entry of the ledger calls the fields this code has renamed since, as it does.
  readonly renamed: RenamedOriginsFunction;
  readonly yetNamed: YetNamed;
}

// Where the database that wrote a forgetting had what this one holds under a key.
export interface HeldOrigin extends KeyOrigin {
  // For a key this database took the value to for a forgetting in between, which may seal others the
  // other database had elsewhere, or never.
  readonly since?:
    | {
        readonly category: string;
        // When it was kept.
        readonly kept: string;
        // Whether what the other database had come to where the forgetting reached it may have been
        // in the category: it is that one, or it had been under another key on its way.
        readonly through: boolean;
      }
    | undefined;
}

// The same of what the forgetting kept.
export interface KeptOrigin extends HeldOrigin {
  // Whether not all of it had gone there, as far as the forgetting tells: it names the key it was
  // under too, which then still sealed something, or was not asked for that one's category.
  readonly some: boolean;
}

// A forgetting as it is applied again.
export interface AppliedAgain {
  readonly personId: string;
  readonly asked: string;
  // The keys it names, any when left out.
  readonly fingerprints?: readonly string[] | undefined;
  // What moves had ended under those keys before it was asked for.
  readonly endedMoves?: readonly EndedMove[] | undefined;
  // Where what those keys sealed was before, of what it ends here too.
  readonly origins?: readonly HeldOrigin[] | undefined;
  // The same of what it kept.
  readonly keptFrom?: readonly KeptOrigin[] | undefined;
  // The categories of what it kept that is in the clear here, for which the person holds no key.
  readonly clearKept?: readonly string[] | undefined;
  /**
   * Whether all it reached was in the clear: what is sealed here it never did, wherever it was then.
   */
  readonly clearOnly?: boolean | undefined;
  // Whether it is applied to nothing else than what moves had ended, or what was elsewhere.
  readonly endedAlone?: boolean | undefined;
  // Whether it was no retention's.
  readonly requested: boolean;
  // Whether it was an objection's.
  readonly objected?: boolean | undefined;
  // The keys this copy made that hold what the ones it names did, where the database had it.
  readonly standing?: readonly string[] | undefined;
  covers(key: HeldPersonalKey): boolean;
  // Whether it reached one like the key when it was asked for, as what it left alone stayed.
  reached(key: HeldPersonalKey): boolean;
  // Whether it kept what it reached of the category, under an exemption.
  kept(category: string): boolean;
}

export interface PlacedAsOf {
  // The keys of the values that were where a moved field was then, which the forgetting reached
  // under keys a copy restored from before the move never had, and so names no other way.
  readonly keys: readonly string[];
  // Of those, the ones made for it, kept already as it would keep them: the key in force of their
  // category was given to the person since, and stays.
  readonly own: readonly string[];
  // The ones made for what it ended under a key that is elsewhere here, whatever it keeps, and those
  // this database had made for a forgetting in between that seal nothing any more.
  readonly ended: readonly string[];
  // The ones made for what it kept that is in the clear here, kept already, which stay.
  readonly kept: readonly string[];
  // Those of what it kept that a move took elsewhere since, before the days of where it was then were
  // over.
  readonly movedOn?: ReadonlySet<string>;
  // The categories of what it reached that is sealed with something else it did not, for the walk to
  // end as it takes them apart.
  readonly parted?: readonly string[];
  // Those some event of the person is still sealed under, left out where no field had moved.
  readonly sealing?: ReadonlySet<string>;
  committed(): void;
}

type PlacedStores = Pick<
  StorageTransaction,
  | "acceptedDeclaration"
  | "eventStore"
  | "personalKeys"
  | "persons"
  | "scheduler"
  | "deadLetterStore"
  | "checkpointStore"
>;

export interface ReachesFunction {
  (
    stores: PlacedStores,
    personId: string,
    asked: string,
    covers: (key: HeldPersonalKey) => boolean,
    endedMoves?: readonly EndedMove[],
    origins?: readonly HeldOrigin[],
    keptFrom?: readonly KeptOrigin[],
  ): Promise<boolean>;
}

interface PlacedValue {
  readonly field: string;
  // The name the event holds it under, its field's but in an older shape.
  readonly stored: string;
  readonly value: SealedValue;
  // The names it went by, left out where nothing tells.
  readonly names?: readonly string[] | undefined;
  // Where it belongs, its own category when it is there already.
  readonly into: string;
  // Whether that is where the code marks the field.
  readonly own: boolean;
  // Whether it is where a move that ended it took it from, or where the key the forgetting names took
  // it on, which it never leaves.
  readonly ended?: "moved" | "taken";
  // Where the field was, the value's earlier names included.
  readonly history: AcceptedField;
  // The other fields the value gives that were elsewhere than where it goes.
  readonly beside?: readonly PlacedValue[];
  // Those that go where it does.
  readonly along?: readonly PlacedValue[];
}

interface PlacedRecord {
  readonly owner: string;
  readonly values: readonly PlacedValue[];
  written(sealed: Readonly<Record<string, unknown>>): unknown;
}

interface OpenHeldFunction {
  (
    keys: Pick<PersonalKeys, "open" | "opened">,
    person: string,
    held: readonly HeldPersonalKey[],
  ): OpenSealedFunction;
}

// Opens a value of the person under one of the keys listed, without reading it from the store
// again for each value, and one of anybody else under theirs. `null` for one sealed elsewhere, as
// for one whose key is gone: it stays as it is stored, and the forgetting never waits for it.
const openHeld: OpenHeldFunction = (keys, person, held) => {
  const listed = new Map(held.map(({ key }) => [key.fingerprint, key]));
  const open = openSealedWith({
    opened: async (of, fingerprint) => {
      if (of !== person) return keys.opened(of, fingerprint);
      const key = listed.get(fingerprint);
      // Awaited for the reason `open` in wrapped-keys.ts gives.
      return key === undefined ? null : await keys.open(person, key);
    },
  });
  return (sealed, at) => unlessElsewhere(open(sealed, at));
};

interface FieldOfValue {
  readonly stored: string;
  readonly field: string;
  // The names it went by, from the one it is stored under to its field's, `null` where the upcasts
  // do not tell.
  readonly names?: readonly string[] | null;
}

interface FieldsOfValuesArgs {
  readonly record: HeldRecord;
  readonly person: string;
  readonly open: OpenSealedFunction | null;
}

// The marked fields each value the record holds of the person gives once upcast. The one of its
// name in the current shape, where the upcasts cannot read it, and where they take it nowhere. With
// no key to `open` them with, nothing tells, so each may give any.
const fieldsOfValues = async ({
  record: { marks, held, places, older },
  person,
  open,
}: FieldsOfValuesArgs): Promise<readonly FieldOfValue[]> => {
  const named = marks.fields.map((field) => ({ stored: field, field }));
  const shape = older();
  if (shape === null) return named;
  const payload: Record<string, unknown> = { ...held };
  const theirs: string[] = [];
  for (const [stored, value] of Object.entries(held)) {
    if (!isSealed(value)) continue;
    if (value.$personal.person === person) theirs.push(stored);
    if (open !== null) payload[stored] = (await open(value, places(stored)))?.value ?? null;
  }
  if (open === null) {
    return theirs.flatMap((stored) => marks.fields.map((field) => ({ stored, field })));
  }
  if (shape.shapesOf(payload) === null) return named;
  const feeding = fedFrom({ shape, payload, fields: theirs });
  const fed = marks.fields.flatMap((field) =>
    (feeding.get(field) ?? []).map((stored) => ({
      stored,
      field,
      names: namesThrough({ shape, payload, stored, field }),
    })),
  );
  const taken = new Set(fed.map(({ stored }) => stored));
  return [...fed, ...named.filter(({ stored }) => !taken.has(stored))];
};

// Whether a forgetting reaches the value, were it in the category.
interface CoversValueFunction {
  (value: SealedValue, category: string): boolean;
}

interface PlacedInArgs {
  readonly declaration: AcceptedDeclaration | null;
  readonly person: string;
  readonly record: HeldRecord;
  readonly asked: string | undefined;
  readonly reached?: CoversValueFunction | undefined;
  // `null` where no key is at hand, as in a prune.
  readonly open: OpenSealedFunction | null;
  // The key of the person of that fingerprint.
  readonly keyOf?: (fingerprint: string) => HeldPersonalKey | undefined;
  // Whether the person holds one of the category.
  readonly heldIn?: (category: string) => boolean;
  // Whether a value that gives several fields goes where the one it is stored under is.
  readonly whole?: boolean;
  // What the forgetting the values are placed for reaches: a value that gives several fields then
  // goes to one place. It has a place for each of them without.
  readonly sparing?: CoversValueFunction;
  // Takes the category of each field it reaches of one that goes elsewhere.
  readonly parted?: Set<string> | undefined;
  // Takes every field each value gives, those that stay where they are too.
  readonly gives?: PlacedValue[] | undefined;
  // Whether the forgetting keeps what it reaches of the category.
  readonly keeps?: (category: string) => boolean;
  // Whether the law keeps the category through a request, as declared now.
  readonly exempts?: (category: string) => boolean;
  // Those of the person so far, for one asked for now.
  readonly forgettings?: (() => Promise<readonly Forgetting[]>) | undefined;
  readonly endedThere?: EndedElsewhere | undefined;
  readonly origins?: readonly HeldOrigin[] | undefined;
  readonly keptFrom?: readonly KeptOrigin[] | undefined;
  readonly standing?: ReadonlySet<string> | undefined;
}

// What moves had ended, in the database that wrote the forgetting, of what its keys sealed.
interface EndedElsewhere {
  readonly moves: readonly EndedMove[];
  // Whether the move ends the value here too, by when it was accepted and what it left.
  ends(value: SealedValue, move: EndedMove): boolean;
}

interface EndedElsewhereArgs {
  readonly stores: Parameters<RetentionDueFunction>[0] &
    Pick<LastActivityArgs, "persons" | "eventStore">;
  readonly batchSize: number;
  readonly retentionDue: RetentionDueFunction;
  readonly declaration: AcceptedDeclaration | null;
  readonly person: string;
  readonly held: readonly HeldPersonalKey[];
  readonly moves: readonly EndedMove[] | undefined;
}

// Another database on the same ledger may have written it, as an older backup started beside this
// one, which knows nothing of what its person did since: a move ends here only what it would by the
// activity this database holds. A key the person no longer holds seals nothing.
const endedElsewhere = async ({
  stores,
  batchSize,
  retentionDue,
  declaration,
  person,
  held,
  moves = [],
}: EndedElsewhereArgs): Promise<EndedElsewhere> => {
  const id = (fingerprint: string, { acceptedAt, category }: EndedMove): string =>
    JSON.stringify([fingerprint, acceptedAt, category]);
  const past = new Set<string>();
  // A copy may not have noted on the key yet what its person did, which the events tell.
  const unnoted = ({ lastActiveAt, retainedSince }: HeldPersonalKey): boolean =>
    lastActiveAt === null && retainedSince === null;
  const { persons, eventStore } = stores;
  const activity =
    moves.length > 0 && held.some(unnoted)
      ? await lastActivity({
          persons,
          eventStore: { readByPerson: (args) => eventStore.readByPerson(keepingUnread(args)) },
          person,
          batchSize,
        })
      : null;
  for (const move of moves) {
    const { acceptedAt, category } = move;
    for (const key of held) {
      const judged = await pastItsDays({
        stores,
        due: retentionDue,
        person,
        held: [
          {
            ...key,
            category,
            ...(unnoted(key) ? { retainedSince: acceptedAt, lastActiveAt: activity } : {}),
          },
        ],
        acceptedAt,
        ruleOf: rulesOver(declaration),
      });
      if (judged) past.add(id(key.key.fingerprint, move));
    }
  }
  return { moves, ends: ({ $personal }, move) => past.has(id($personal.key, move)) };
};

// What it returns, `null` where it throws.
const unlessThrown = <Value>(read: () => Value): Value | null => {
  try {
    return read();
  } catch {
    return null;
  }
};

// The person's values a record holds of fields that moved, and where each belongs: where its field
// was at `asked` for what was written by then, and where it is now for the rest.
const placedIn = async (
  { categories }: Pick<PlacedValuesArgs, "categories">,
  {
    declaration,
    person,
    record,
    asked,
    reached,
    open,
    sparing,
    keeps,
    exempts,
    endedThere,
    keyOf,
    heldIn,
    forgettings,
    parted,
    gives,
    whole = false,
    origins = [],
    keptFrom = [],
    standing,
  }: PlacedInArgs,
): Promise<PlacedRecord | null> => {
  const { owner, marks, held, timestamp, position, schemaVersion } = record;
  const endedHere = endedThere?.moves.filter(({ records }) => records.includes(record.id)) ?? [];
  const acceptedOfField = (field: string) => acceptedFieldOf(declaration, `${owner}:${field}`);
  const moved = (field: string): boolean => acceptedOfField(field)?.before !== undefined;
  const tookName = (field: string): boolean => {
    const accepted = acceptedOfField(field);
    return (
      accepted !== undefined && placesOf(accepted).some(({ renamed }) => renamed !== undefined)
    );
  };
  const theirs = origins.filter(({ field }) => field.startsWith(`${owner}:`));
  // One of a field that never moved may be sealed where another its value gives is.
  const elsewhere = Object.entries(held).some(
    ([name, value]) =>
      isSealed(value) &&
      (!marks.fields.includes(name) || categoryOf(value) !== fieldCategory(marks, name)),
  );
  // One asked for now finds each value where this database holds it, as any other database's does.
  const placing = asked !== undefined || whole;
  // One the code marked since may be given what another was, and the forgetting reached one alone.
  const given =
    (placing ? hasBeside(declaration) : marksBeside(declaration)) &&
    marks.fields.some((field) => (acceptedOfField(field)?.acceptedAt ?? "") > timestamp);
  if (theirs.length + keptFrom.length === 0 && !elsewhere && !given && !marks.fields.some(moved)) {
    return null;
  }
  const at = asked !== undefined && timestamp <= asked ? asked : undefined;
  const historyOf = (names: readonly string[] | null): AcceptedField | null =>
    names &&
    sealedThrough(
      names.map(acceptedOfField),
      timestamp,
      placing ? besideIn(declaration, owner) : undefined,
    );
  // Whether the walks took one that was in the category out of it, though its field waits there now.
  const cameBack = (accepted: AcceptedField, from: string): boolean =>
    isCopy(declaration) &&
    placesOf(accepted).some(
      (place) =>
        place.acceptedAt > timestamp &&
        !place.categories.includes(from) &&
        walkedPast(place, position, schemaVersion),
    );
  // Where one was before the code marked its field, as an upcast made it of another's that the event
  // no longer tells: under the first of the keys the walks took it from. `null` for one that was in
  // the clear.
  const beforeMarked = (field: string, value: SealedValue): string | null => {
    let there = categoryOf(value);
    const seen = new Set<string>();
    let key = keyOf?.(value.$personal.key);
    while (key !== undefined) {
      const { category, origins: taken = [] }: HeldPersonalKey = key;
      there = category;
      // Its own walk may have brought it back to one it was under.
      if (seen.has(key.key.fingerprint)) break;
      seen.add(key.key.fingerprint);
      const from: KeyOrigin["from"] =
        taken.find((one) => one.field === `${owner}:${field}` && one.category === category)?.from ??
        [];
      if (from.includes(null)) return null;
      key = typeof from[0] === "string" ? keyOf?.(from[0]) : undefined;
    }
    return there;
  };
  const wasTakenFor = (value: SealedValue, isField: (id: string) => boolean): boolean =>
    (keyOf?.(value.$personal.key)?.origins ?? []).some(
      ({ category, field }) =>
        category === categoryOf(value) && field.startsWith(`${owner}:`) && isField(field),
    );
  const belongsIn = (field: string, value: SealedValue, accepted: AcceptedField): string => {
    const from = categoryOf(value);
    const marked = fieldCategory(marks, field);
    const now = acceptedOfField(field);
    const isThere =
      at === undefined ||
      (standing?.has(value.$personal.key) === true &&
        fieldPlace(accepted, at).categories.includes(from));
    const behind =
      isThere && keyOf !== undefined && !whole
        ? waitsBehind({
            declaration,
            id: `${owner}:${field}`,
            written: timestamp,
            value,
            keyOf,
          })
        : undefined;
    if (behind !== undefined) return behind;
    // Where a move waits, one is where the database had it, not where it was before that one put it.
    if (at !== undefined && isThere) return from;
    // Put there for another field its value gives, by a forgetting that kept both: this one is where
    // its database had taken it, unless the other waits there, as the event then stays whole.
    const forAnother =
      whole &&
      keyOf?.(value.$personal.key)?.retainedSince != null &&
      wasTakenFor(value, (one) => one !== `${owner}:${field}`) &&
      !wasTakenFor(value, (one) => one === `${owner}:${field}` || waitsIn(declaration, one, from));
    if (forAnother) {
      const start = markedIn(fieldPlace(accepted, timestamp));
      const there =
        start &&
        categoryAt({ field: accepted, from: start, written: timestamp, position, schemaVersion });
      if (there !== undefined && categories.of(there)) return there;
    }
    // What the copy itself moved since is for its walk alone.
    if (
      whole &&
      now?.brought === undefined &&
      placesOf(accepted).every(({ fromLedger }) => fromLedger === undefined)
    ) {
      return from;
    }
    const [first] = placesOf(accepted);
    if (at !== undefined && first !== undefined && at < first.acceptedAt) {
      const before = beforeMarked(field, value);
      // Where the walk of a field marked anew ends, it came back from there: nothing tells whence.
      if (before !== null) return before === markedIn(first) && !tookName(field) ? from : before;
    }
    // Of a field marked where it is from the first, one elsewhere went with another it gives too.
    if (now?.before === undefined && accepted.before === undefined) {
      return now === undefined || now.categories.includes(from) ? from : marked;
    }
    const stays =
      at === undefined &&
      acceptedOfField(field)?.brought?.[from] === undefined &&
      ((accepted.categories.includes(from) && !cameBack(accepted, from)) ||
        // The walk holds there what some other field's move waits to take where this one is.
        waitingMovesOf(declaration, categories).has(JSON.stringify([from, marked])) ||
        // The code before the deploy still wrote it there, and nobody accepted that it leaves.
        (timestamp > accepted.acceptedAt &&
          !keepsAsMuch({ declaration, categories, from, into: marked })));
    const then = stays
      ? from
      : categoryAt({
          field: accepted,
          from,
          written: timestamp,
          position,
          schemaVersion,
          asked: at,
          reached: reached && ((category) => reached(value, category)),
        });
    // A category the code no longer declares is no place to seal in.
    return then === from || (then !== undefined && categories.of(then)) ? then : marked;
  };
  // Where the database had the value as a move ended it, for one the moves name: from there the
  // forgetting reaches it, though its field is in another category by then.
  const endedIn = (value: SealedValue, accepted: AcceptedField): string | undefined => {
    const { before = [] } = accepted;
    // Its own walk took it on to where its field is.
    if (markedIn(accepted) === categoryOf(value) && walkedPast(accepted, position, schemaVersion)) {
      return undefined;
    }
    for (const move of endedHere) {
      const { acceptedAt, category } = move;
      const place = [...before.slice(1), accepted].find((one) => one.acceptedAt === acceptedAt);
      if (before.length === 0 || place?.fromLedger === undefined) continue;
      const then = categoryAt({
        field: accepted,
        from: categoryOf(value),
        written: timestamp,
        position,
        schemaVersion,
        asked: new Date(Date.parse(acceptedAt) - 1).toISOString(),
        reached: () => false,
      });
      if (then !== category || place.categories.includes(category)) continue;
      if (categories.of(category) && endedThere?.ends(value, move)) return category;
    }
    return undefined;
  };
  // Whether it is one the other database had too: this one took it to the category, where nothing its
  // field was marked in then put it, or whence it went and came back.
  const isTheirs = (history: AcceptedField, { since }: HeldOrigin): boolean => {
    if (since === undefined) return true;
    const cameBack = placesOf(history).some(
      (place) =>
        place.acceptedAt > timestamp &&
        place.acceptedAt <= since.kept &&
        !place.categories.includes(since.category) &&
        walkedPast(place, position, schemaVersion),
    );
    const wasThere = markedIn(fieldPlace(history, timestamp)) === since.category;
    return wasThere ? cameBack : since.through;
  };
  // Where the database had taken the value, under a key the forgetting names, when it was asked for.
  const takenTo = <Origin extends HeldOrigin>(
    told: readonly Origin[],
    history: AcceptedField,
    value: SealedValue,
    names: readonly string[],
  ): readonly Origin[] =>
    at === undefined
      ? []
      : told.filter(
          (origin) =>
            origin.from.includes(value.$personal.key) &&
            names.some((name) => `${owner}:${name}` === origin.field) &&
            isTheirs(history, origin),
        );
  const fields = await fieldsOfValues({ record, person, open });
  // One a forgetting asked for now finds whole gives each field by what the database took of that one.
  const isSplit = ({ stored, field }: FieldOfValue): boolean =>
    !whole &&
    acceptedOfField(field) !== undefined &&
    fields.filter((one) => one.stored === stored).length > 1;
  const tells = (value: FieldOfValue): boolean => {
    const { names } = value;
    return (
      names === undefined ||
      (names !== null && (names.length === 1 || historyOf(names) !== null || isSplit(value)))
    );
  };
  // One stored in the clear, under a name the code marked since at most, was sealed there as others
  // of its event waited: what it gives tells, or where it is.
  const sealedSince = (value: FieldOfValue): boolean => {
    const { stored, field } = value;
    const name = acceptedOfField(stored);
    const sealed = held[stored];
    const wasClear =
      name === undefined || placesOf(sinceMarked(name)).every((one) => one.acceptedAt > timestamp);
    const isThere =
      at === undefined && isSealed(sealed) && categoryOf(sealed) === fieldCategory(marks, field);
    return wasClear && (tells(value) || isThere);
  };
  // All it gives, or none: one left out would go where the others alone let it.
  const untold = new Set(fields.filter((value) => !sealedSince(value)).map(({ stored }) => stored));
  const since = fields.filter(({ stored }) => !untold.has(stored));
  // Where nothing tells the names one went by, each is taken by the one it is stored under.
  const taking = fields.every((value) => tells(value) || since.includes(value))
    ? fields
    : [
        ...since,
        ...marks.fields
          .filter((field) => since.every(({ stored }) => stored !== field))
          .map((field): FieldOfValue => ({ stored: field, field })),
      ];
  // Whether a walk left events of its shape whole on both sides of it.
  const isLeftAmong = (history: AcceptedField): boolean =>
    placesOf(history).some(
      ({ skipped, ...place }) =>
        skipped !== undefined &&
        walkedPast(place, position, schemaVersion) &&
        !walkedPast({ ...place, skipped }, position, schemaVersion),
    );
  // Whether a walk that left events of its shape whole around it may have left this one so: only for
  // another field it holds, which waited somewhere since. Nothing in the ledger tells which.
  const mayBeLeft = (stored: string, field: string): boolean =>
    fields.some(
      (other) =>
        (other.stored !== stored || other.field !== field) &&
        isSealed(held[other.stored]) &&
        placesOf(acceptedOfField(other.field) ?? { categories: [], acceptedAt: "" }).some(
          ({ acceptedAt, categories: there }) => acceptedAt > timestamp && there.length > 1,
        ),
    );
  const byStored = new Map<string, PlacedValue[]>();
  for (const { stored, field, names } of taking) {
    const value = held[stored];
    if (!isSealed(value) || value.$personal.person !== person) continue;
    const known = acceptedOfField(field) ?? { categories: [categoryOf(value)], acceptedAt: "" };
    // One under its field's name all along was never where the names that field took over were.
    const accepted = names?.length === 1 ? sealedUnderItsName(known) : known;
    // With no key to tell which name is the value's, wherever any may have been.
    const through = open === null && stored !== field ? [stored, field] : (names ?? [field]);
    for (const history of new Set([
      through.length === 1 || open === null ? accepted : null,
      through.length === 1
        ? null
        : (historyOf(through) ?? (names && isSplit({ stored, field, names }) ? known : null)),
    ])) {
      if (history === null) continue;
      // One of several an upcast makes a value of goes with the others, as they come together.
      const joined = fields.some(
        (other) => other.field === field && other.stored !== stored && isSealed(held[other.stored]),
      );
      // What the database took of another field the same value gives says nothing of this one, nor
      // what it took under a name that one has taken over since, and this one has not. Of one
      // kept that goes now where the law keeps too it does: nothing would tell the walk it had ended.
      const isKept = keyOf?.(value.$personal.key)?.retainedSince != null;
      const itsOwn = (name: string): boolean =>
        name === field ||
        !fields.some(
          (other) =>
            other.stored === stored &&
            other.field !== field &&
            (other.field === name ||
              (other.names?.includes(name) === true &&
                tookName(other.field) &&
                !tookName(field) &&
                !(isKept && exempts?.(fieldCategory(marks, other.field)) !== false))),
        );
      const [taken] = joined
        ? []
        : takenTo(theirs, history, value, [...through, field].filter(itsOwn)).map(
            ({ category }) => category,
          );
      const gone = taken ?? endedIn(value, history);
      const belongs = belongsIn(field, value, history);
      // Without a key to tell which it gives, one that may be there counts as there.
      const kept = takenTo(keptFrom, history, value, [...through, field])
        .filter(
          ({ some }) =>
            open === null || !some || (isLeftAmong(history) && !mayBeLeft(stored, field)),
        )
        .map(({ category }) => category);
      const into = gone ?? (kept.includes(belongs) ? belongs : (kept[0] ?? belongs));
      const own = gone === undefined && into === fieldCategory(marks, field);
      byStored.set(stored, [
        ...(byStored.get(stored) ?? []),
        {
          field,
          stored,
          value,
          names: names ?? undefined,
          into,
          own,
          history,
          ...(gone === undefined ? {} : { ended: taken === undefined ? "moved" : "taken" }),
        },
      ]);
    }
  }
  const leaves = ({ field, value, into }: PlacedValue): boolean =>
    moved(field) || into !== categoryOf(value);
  // What an earlier forgetting did to a value for some of the fields it gives, as it went on for
  // another: for one asked for now, by where each field had it.
  const several = [...byStored.values()].filter((given) => given.length > 1).flat();
  const earlier =
    several.length === 0
      ? []
      : ((await forgettings?.()) ?? []).filter(
          (one) =>
            (asked === undefined || one.timestamp < asked) &&
            (record.stored === true || asked !== undefined
              ? one.timestamp > timestamp
              : one.position > position),
        );
  const doneBefore = new Map(
    several.map((one) => {
      const { field, names, value, into } = one;
      const id = `${owner}:${field}`;
      const was = names ? wasInBy(declaration, owner, { names, written: timestamp }) : undefined;
      const [accepted, rule] = [
        fieldAcceptedAt(declaration, id, into),
        acceptedOf(declaration, into),
      ];
      // Where nothing tells, as of a copy, it was where its field is since the database had it there.
      const had = (from: string, at: string): ReturnType<NonNullable<typeof was>> =>
        was?.(from, at) ??
        (accepted !== null && accepted < at
          ? { category: into, ...(rule === undefined ? {} : { rule }) }
          : undefined);
      const isKept = keyOf?.(value.$personal.key)?.retainedSince != null;
      const since = isKept
        ? earlier.filter((by) => !stoodThrough(had, categoryOf(value), by))
        : earlier;
      return [one, doneWhereItWas(had, categoryOf(value), since)];
    }),
  );
  // For one applied again, by the keys too: the person holds none where the field was, nor the one
  // it was taken from.
  const wasEnded = (one: PlacedValue): boolean => {
    const done = doneBefore.get(one) ?? null;
    if (done !== null || asked === undefined) return done === "forgot";
    const { value, into } = one;
    const key = keyOf?.(value.$personal.key);
    return (
      into !== categoryOf(value) &&
      heldIn?.(into) === false &&
      (key?.origins ?? []).some(
        ({ field, from }) =>
          field.startsWith(`${owner}:`) &&
          from.some((former) => former !== null && keyOf?.(former) === undefined),
      )
    );
  };
  // Whether a forgetting put what it gives where another field of it is, for that one to be kept.
  const wentWithAnother = (own: PlacedValue, given: readonly PlacedValue[]): boolean => {
    const from = categoryOf(own.value);
    const taken = keyOf?.(own.value.$personal.key)?.origins ?? [];
    return given.some(
      (one) =>
        one !== own &&
        one.into === from &&
        taken.some(
          ({ field, category }) =>
            category === from &&
            field !== `${owner}:${own.field}` &&
            [...(one.names ?? []), one.field].some((name) => field === `${owner}:${name}`),
        ),
    );
  };
  // When the others of what gives several fields were first marked, once it was written.
  const splitAt = (own: PlacedValue | undefined, given: readonly PlacedValue[]) =>
    given
      .filter((one) => one !== own)
      .map(({ field }) => firstMarked(declaration, `${owner}:${field}`))
      .filter((marked) => marked > timestamp && (at === undefined || marked <= at));
  // Whether the database had taken apart by then what gives several fields.
  const isApart = (marked: readonly string[]): boolean =>
    at === undefined
      ? itsDatabaseTookApart({ declaration, owner, marks: marked, written: timestamp })
      : tookApart({
          declaration,
          owner,
          marks: marked,
          during: ({ acceptedAt }) => acceptedAt <= at,
          walked: (place) => walkedPast(place, position, schemaVersion),
        });
  // The walk leaves one that gives several fields where it is until it rewrites the event: where the
  // field it is stored under, or the one that took over its name, was before the others were marked.
  const leftWhole = (given: readonly PlacedValue[]): PlacedValue | undefined => {
    const own =
      given.find(({ field, stored }) => field === stored) ??
      given.find(({ field }) => tookName(field));
    if (own === undefined || !leaves(own) || wentWithAnother(own, given)) return undefined;
    // The walk judges each from where it finds the value: with all of it where this one goes, what a
    // forgetting did to another would be lost, or what it did to this one done to all.
    const done = doneBefore.get(own);
    if (done !== "kept" && given.some((one) => doneBefore.get(one) !== done)) return undefined;
    const from = categoryOf(own.value);
    const marked = splitAt(own, given);
    if (own.into === from || marked.length === 0 || (at === undefined && isApart(marked))) {
      return own;
    }
    const [split = ""] = marked.toSorted();
    const asked = new Date(Date.parse(split) - 1).toISOString();
    if ((placesOf(own.history)[0]?.acceptedAt ?? "") > asked) return undefined;
    const into = categoryAt({
      field: own.history,
      from,
      written: timestamp,
      position,
      schemaVersion,
      asked,
      reached: () => false,
    });
    return into === undefined || into === from || !categories.of(into)
      ? undefined
      : { ...own, into, own: into === fieldCategory(marks, own.field) };
  };
  // Of those the forgetting does not reach, where it is kept the most: the walk then seals each
  // field in its own category, and the forgetting ends the ones it does reach. Where a move waits in
  // what the forgetting reaches and keeps, there, if it would keep what the others give as well: it
  // is then kept for what the law says alone, whichever field it gives.
  const placeOf = (given: readonly PlacedValue[]): readonly PlacedValue[] => {
    if (sparing === undefined) return given;
    const left = given.length > 1 && placing ? leftWhole(given) : undefined;
    if (whole && given.length > 1) return left === undefined ? [] : [left];
    // Where the database still had it whole as the forgetting applied again was asked for.
    const marked = at === undefined || given.length < 2 ? [] : splitAt(undefined, given);
    const wasIn =
      marked.length > 0 && !isApart(marked)
        ? (left?.into ?? categoryOf((given[0] as PlacedValue).value))
        : undefined;
    // What this one or an earlier one ended of it is no reason to put the rest anywhere.
    const lasting = given.filter(
      (one) => one.ended === undefined && doneBefore.get(one) !== "forgot",
    );
    const spared = lasting.filter((one) => !sparing(one.value, one.into) && !wasEnded(one));
    // What it reached goes where it keeps it, and of one applied again can only have been there.
    const kept = lasting.filter(({ into }) => keeps?.(into) === true);
    // None of those it leaves would have taken it from here unasked: it waits here, kept with the rest.
    const { value: stored } = given[0] as PlacedValue;
    const stood = at === undefined && !placing ? categoryOf(stored) : wasIn;
    if (
      given.length > 1 &&
      stood !== undefined &&
      keeps?.(stood) === true &&
      sparing(stored, stood) &&
      given.some((one) => one.into === stood || !one.own) &&
      !lasting.some(
        (one) =>
          one.into !== stood &&
          (spared.includes(one) || keeps(one.into)) &&
          keepsAsMuch({ declaration, categories, from: stood, into: one.into }),
      )
    ) {
      return left === undefined ? [] : [left];
    }
    // Kept for what the law says alone, it would end for the others: the walk keeps it so again.
    const active = spared.filter((one) => doneBefore.get(one) !== "kept");
    const among = [active, spared, kept, lasting].find((some) => some.length > 0) ?? given;
    // Of what that one did not reach, the ledger does not tell whether the law kept it.
    const isKept = ({ value, into }: PlacedValue): boolean =>
      keeps?.(into) === true ||
      (wasIn !== undefined && !sparing(value, into) && exempts?.(into) === true);
    const waited = ({ own, into, history }: PlacedValue): boolean =>
      at === undefined ? !own : into !== markedIn(fieldPlace(history, at));
    const lawful = lasting.every(isKept)
      ? lasting.find((one) => waited(one) && sparing(one.value, one.into))
      : undefined;
    const most =
      lawful ??
      among.find((one) =>
        among.every(({ into }) =>
          keepsAsMuch({ declaration, categories, from: into, into: one.into }),
        ),
      ) ??
      // Where two keep it apart, one for longer and the other past a request, past it.
      among.find(({ into }) => acceptedOf(declaration, into)?.survivesRequest) ??
      among[0];
    // One it reached neither there nor where it goes stayed there.
    if (
      wasIn !== undefined &&
      most !== undefined &&
      !sparing(most.value, most.into) &&
      !sparing(most.value, wasIn)
    ) {
      return left === undefined ? [] : [left];
    }
    for (const { value, into } of at === undefined ? [] : given) {
      if (into !== most?.into && sparing(value, into) && keeps?.(into) !== true) parted?.add(into);
    }
    // Asked for now, by one that lasts: what ended for another that goes there says nothing of it.
    const first = asked === undefined ? lasting : [];
    const there = [...first, ...given.filter((one) => !first.includes(one))].filter(
      ({ into }) => into === most?.into,
    );
    const beside = given.filter((one) => leaves(one) && !one.own && one.into !== most?.into);
    return there
      .filter((one) => one.ended === "taken" || leaves(one))
      .slice(0, 1)
      .map((one) => ({ ...one, beside, along: there.filter((other) => other !== one) }));
  };
  gives?.push(...[...byStored.values()].flat());
  const values = [...byStored.values()]
    .flatMap(placeOf)
    .filter((one) => one.ended === "taken" || leaves(one));
  if (values.length === 0) return null;
  return { owner, values, written: record.written };
};

const hasMoved = (declaration: AcceptedDeclaration | null, ids = ""): boolean =>
  Object.entries(declaration?.fields ?? {}).some(
    ([id, { before }]) => before !== undefined && id.startsWith(ids),
  );

// Whether a command may hold a value of a field that moved.
const holdsCommandFields = (
  declaration: AcceptedDeclaration | null,
  origins: readonly KeyOrigin[] = [],
): boolean =>
  hasMoved(declaration, COMMAND_FIELDS) ||
  origins.some(({ field }) => field.startsWith(COMMAND_FIELDS));

export interface CreateReachesArgs extends PlacedValuesArgs {
  readonly batchSize: number;
  readonly retentionDue: RetentionDueFunction;
  // Left out where no key is at hand, as in a prune: an event in an older shape then counts as
  // reached wherever any field its values may give was, so nothing due is taken as applied.
  readonly wrapping?: PersonalKeyWrapping;
}

export interface CreateReachesFunction {
  (args: CreateReachesArgs): ReachesFunction;
}

// Whether a forgetting asked for at `asked` reached a value the person still holds, by where the
// value's field was then, `covers` telling whether it reached a key of that category.
export const createReaches: CreateReachesFunction =
  ({ batchSize, retentionDue, wrapping, ...declared }) =>
  async (stores, person, asked, covers, endedMoves, origins = [], keptFrom = []) => {
    const declaration = await stores.acceptedDeclaration.get();
    if (
      origins.length + keptFrom.length === 0 &&
      !hasMoved(declaration) &&
      !hasBeside(declaration)
    ) {
      return false;
    }
    const listed = await stores.personalKeys.list(person);
    const held = new Map(listed.map((key) => [key.key.fingerprint, key]));
    const keyOf = await heldKeyOf(stores.personalKeys, person, listed);
    const open =
      wrapping === undefined ? null : openHeld(wrapping.over(stores.personalKeys), person, listed);
    const endedThere = await endedElsewhere({
      stores,
      batchSize,
      retentionDue,
      declaration,
      person,
      held: listed,
      moves: endedMoves,
    });
    const reached = async (record: HeldRecord | null): Promise<boolean> => {
      if (record === null || record.timestamp > asked) return false;
      // One it found where the field no longer was, it moved to where it was.
      let found = false;
      const covered = ({ $personal }: SealedValue, category: string): boolean => {
        const key = held.get($personal.key);
        return key !== undefined && covers({ ...key, category });
      };
      const placed = await placedIn(declared, {
        declaration,
        person,
        record,
        asked,
        open,
        keyOf,
        endedThere,
        origins,
        keptFrom,
        reached: (value, category) => {
          const reaches = covered(value, category);
          found ||= reaches;
          return reaches;
        },
      });
      return (
        found ||
        (placed?.values.some(
          ({ value, into, ended }) => ended !== undefined || covered(value, into),
        ) ??
          false)
      );
    };
    if (held.size === 0) return false;
    for (let after: number | null = 0; after !== null; ) {
      const events: readonly StoredEvent[] = await stores.eventStore.readByPerson(
        keepingUnread({ person, afterPosition: after, limit: batchSize }),
      );
      for (const event of events) {
        if (await reached(eventRecord(declared, event))) return true;
      }
      after = events[batchSize - 1]?.position ?? null;
    }
    if (!holdsCommandFields(declaration, [...origins, ...keptFrom])) return false;
    for (const entry of await stores.scheduler.listByPerson({ person })) {
      if (await reached(scheduledRecord(declared, entry))) return true;
    }
    for (const letter of await stores.deadLetterStore.listByPerson({ person })) {
      if (await reached(letterRecord(declared, letter))) return true;
    }
    return false;
  };

// What one transaction that placed values of the person came to.
interface PlacedSoFar {
  // The keys of what was written by then and is now where its field was.
  readonly named: readonly string[];
  // Whether it sealed a value for good.
  readonly discarded: boolean;
}

interface PlacedPage<Position> extends PlacedSoFar {
  // The keys its events are still sealed under.
  readonly sealing: readonly string[];
  // Where the next one starts, `null` past the last.
  readonly next: Position | null;
}

interface PutRecord {
  readonly payload: unknown;
  readonly sealing: readonly FieldToSeal[];
  readonly discarded: boolean;
}

interface PlacingIn {
  // The event in its current shape, as its database wrote it once it took apart what the event holds:
  // `null` where it had yet to, and `"left"` where the walk of this one does.
  apart(
    record: HeldRecord,
    event: StoredEvent,
  ): Promise<(PutRecord & { readonly schemaVersion: number }) | "left" | null>;
  // What the record holds once its values are in place, `null` when they were.
  put(
    record: HeldRecord,
    keyFor: (keys: ResealKeys, category: string, before?: SealedBefore) => Promise<ChosenKey>,
  ): Promise<PutRecord | null>;
  // The event types a value was sealed for good in.
  readonly discarded: Set<string>;
  finish(unwritten?: ReadonlySet<string>): Promise<PlacedSoFar>;
}

export interface CreateValuePlacingArgs extends PlacedValuesArgs {
  // The store as written.
  readonly storage: Pick<
    Storage,
    | "transact"
    | "acceptedDeclaration"
    | "personalKeys"
    | "persons"
    | "checkpointStore"
    | "eventStore"
  >;
  readonly wrapping: PersonalKeyWrapping;
  // The fingerprint of what the backfill walks for.
  readonly marks: string;
  readonly batchSize: number;
  readonly clock: Clock;
  // Told once a transaction sealed values for good, as the backfill tells it.
  readonly sealedForGood: () => void;
  readonly retentionDue: RetentionDueFunction;
  readonly endedTold?: EndedTold | undefined;
}

export interface CreateValuePlacingFunction {
  (args: CreateValuePlacingArgs): ValuePlacing;
}

// What a forgetting applied again puts in place, across the pages of the person's events.
interface Again {
  readonly asked: string;
  // The keys in force it covers that were given to the person after it was asked for.
  readonly since: ReadonlyMap<string, string>;
  // The key of its own that takes their place, by category, once one is needed.
  readonly own: Map<string, PersonalKey>;
  // Those made for what it ended under a key that is elsewhere here, by category.
  readonly ended: Map<string, PersonalKey>;
  // The categories of what it reached of a value that gives something it did not.
  readonly parted: Set<string>;
  // The keys of what it kept that a move took elsewhere since, in time.
  readonly movedOn: Set<string>;
  readonly kept: () => Promise<RetainKeyArgs>;
  // Whether it reached the value when it was asked for, had it been in the category.
  readonly reached: CoversValueFunction;
  readonly endedMoves: readonly EndedMove[] | undefined;
  readonly origins: readonly HeldOrigin[] | undefined;
  readonly keptFrom: readonly KeptOrigin[] | undefined;
  readonly endedAlone: boolean;
  readonly requested: boolean;
  readonly objected: boolean;
  readonly standing: ReadonlySet<string>;
  readonly keeps: (category: string) => boolean;
  // The keys of the person it found.
  readonly held: readonly HeldPersonalKey[];
}

// A forgetting asked for now.
interface AskedNow {
  // For a copy brought to where its database had its values: whether an event may be written in its
  // current shape where what it holds gives fields that belong apart.
  readonly rewrites?: (position: number) => boolean;
  readonly covers: (key: HeldPersonalKey) => boolean;
  // Whether the retention would end one like the key as well: a value it took back where it has been
  // would only come back as that one ends, and so on for good.
  readonly ends?: ((key: HeldPersonalKey) => boolean) | undefined;
  readonly reason: PersonalDataForgottenReason | undefined;
  // When the person was last active, now for one never seen so: what an exemption keeps goes once its
  // days from then are over. Left out where no reason is given.
  readonly activeAt?: number | undefined;
}

interface CoveredNowFunction {
  (
    held: readonly HeldPersonalKey[],
    covers: (key: HeldPersonalKey) => boolean,
    ends?: (key: HeldPersonalKey) => boolean,
  ): CoversValueFunction;
}

const coveredNow: CoveredNowFunction = (held, covers, ends = () => false) => {
  const keys = new Map(held.map((key) => [key.key.fingerprint, key]));
  const categories = new Set(held.filter(covers).map(({ category }) => category));
  return (value, category) => {
    const key = keys.get(value.$personal.key);
    if (key === undefined) return false;
    if (category === categoryOf(value)) return covers(key);
    // It goes there under another key, which one that names the key it is under does not cover.
    const another = { ...key, category, key: { ...key.key, fingerprint: "" } };
    return (
      covers(another) ||
      categories.has(category) ||
      (categoriesSealedIn(value).includes(category) && ends(another))
    );
  };
};

// The fingerprints a payload's values are sealed under.
const sealedUnder = (payload: unknown): readonly string[] =>
  [payload, lifecycleStateOf(payload)].flatMap((held) =>
    isRecord(held)
      ? Object.values(held).flatMap((value) => (isSealed(value) ? [value.$personal.key] : []))
      : [],
  );

export const createValuePlacing: CreateValuePlacingFunction = ({
  storage,
  wrapping,
  marks,
  batchSize,
  clock,
  sealedForGood,
  retentionDue,
  endedTold,
  ...declared
}) => {
  // What one transaction puts in place of the person, until `finish` tells what it came to.
  const placingIn = async (
    transaction: StorageTransaction,
    person: string,
    // What a forgetting asked for now covers, or what one applied again puts in place.
    by: AskedNow | Again,
  ): Promise<PlacingIn> => {
    const again = "asked" in by ? by : undefined;
    let known: Promise<readonly Forgetting[]> | undefined;
    const forgettings = (): Promise<readonly Forgetting[]> => {
      known ??= transaction.eventStore
        .load({ aggregateType: BOUNDA_AGGREGATE, aggregateId: person })
        .then(({ events }) => forgettingsAmong(events));
      return known;
    };
    const bringing = "reason" in by && by.rewrites !== undefined;
    const listed = "asked" in by ? by.held : await transaction.personalKeys.list(person);
    const byFingerprint = new Map(listed.map((key) => [key.key.fingerprint, key]));
    const keyOf = await heldKeyOf(transaction.personalKeys, person, listed);
    const sparing = "asked" in by ? by.reached : coveredNow(listed, by.covers, by.ends);
    // Only what was asked for tells a restored copy what to put in place.
    const covering = "asked" in by ? by.reached : coveredNow(listed, by.covers);
    const declaration = await transaction.acceptedDeclaration.get();
    const keeping = keepingUnder(declaration, declared.categories);
    const now = clock.now().getTime();
    const keeps = (category: string): boolean =>
      "asked" in by
        ? by.keeps(category)
        : by.reason !== undefined &&
          keeping.keeps(category, by.reason) &&
          keeping.endOf(category, by.activeAt ?? now) > now;
    // Where it is or where it belongs.
    const reached = ({ value, into, ended }: PlacedValue): boolean =>
      again === undefined
        ? covering(value, into) || covering(value, categoryOf(value))
        : !again.endedAlone || ended !== undefined;
    const held = wrapping.over(transaction.personalKeys);
    const open = openHeld(held, person, listed);
    const endedThere = await endedElsewhere({
      stores: transaction,
      batchSize,
      retentionDue,
      declaration,
      person,
      held: listed,
      moves: again?.endedMoves,
    });
    const keys = createResealKeys({
      transaction,
      keys: held,
      due: retentionDue,
      told: endedTold,
      requested: again?.requested,
    });
    const keyIn = async (
      made: Map<string, PersonalKey>,
      { kept }: Again,
      category: string,
    ): Promise<PersonalKey> => {
      const key = made.get(category) ?? (await held.createKept(person, category, await kept()));
      made.set(category, key);
      return key;
    };
    const named = new Set<string>();
    const discarded = new Set<string>();
    let sealedAny = false;
    let away = Number.POSITIVE_INFINITY;
    let storesAway = false;
    let moved = false;
    // The categories nobody accepted some field's values leaving, by the field.
    const left = new Map<string, Set<string>>();
    // Those it puts them back in though nothing waits there, until the walk.
    const behind = new Map<string, Set<string>>();
    // Those a move that waits has them past, with where it has them.
    const onward = new Map<string, Map<string, string>>();
    const leave = (id: string, category: string): void => {
      const { categories } = acceptedFieldOf(declaration, id) as AcceptedField;
      left.set(id, (left.get(id) ?? new Set(categories)).add(category));
    };
    let activity: Promise<string | null> | undefined;
    // Whether the value was past its days in the category the database had it in when it accepted
    // its field elsewhere: the retention had ended it there, so that move asked nobody about it. A
    // copy may hold activity its retention has yet to record, so the events tell the last one, and
    // the key is judged as one kept, which no activity since holds back.
    const endedOnItsWay = async (
      { position, schemaVersion }: HeldRecord,
      { history, into }: PlacedValue,
      key: HeldPersonalKey,
      asked: string,
      // Where it was by then, left out for what that place tells.
      since = fieldPlace(history, asked).acceptedAt,
    ): Promise<boolean> => {
      activity ??= lastActivity({
        persons: transaction.persons,
        eventStore: transaction.eventStore,
        person,
        batchSize,
      });
      const kept =
        key.retainedSince === null
          ? { ...key, retainedSince: asked, lastActiveAt: await activity }
          : key;
      let category = into;
      for (const next of placesOf(history)) {
        if (next.acceptedAt <= since || next.categories.includes(category)) continue;
        const past = await pastItsDays({
          stores: transaction,
          due: retentionDue,
          person,
          held: [{ ...kept, category }],
          acceptedAt: next.acceptedAt,
          ruleOf: rulesOver(declaration),
        });
        if (past) return true;
        if (walkedPast(next, position, schemaVersion)) category = markedIn(next) ?? category;
      }
      return false;
    };
    // Whether what a forgetting asked for by then kept there went on in time to where its field, or
    // one an upcast makes of it since, is.
    const goesOn = async (
      record: HeldRecord,
      value: PlacedValue,
      key: HeldPersonalKey,
      asked: string,
    ): Promise<boolean> => {
      const [first, ...rest] = placesOf(value.history);
      const markedSince = (first?.acceptedAt ?? "") > asked;
      return (
        keeps(value.into) &&
        [...(markedSince && first ? [first] : []), ...rest].some(
          ({ acceptedAt, categories }) => acceptedAt > asked && !categories.includes(value.into),
        ) &&
        !(await endedOnItsWay(record, value, key, asked, markedSince ? "" : undefined))
      );
    };
    const waits = (
      { position, schemaVersion }: HeldRecord,
      id: string,
      { history, into }: PlacedValue,
      asked: string | undefined,
    ): boolean =>
      asked === undefined
        ? waitsIn(declaration, id, into)
        : leftWaiting({
            declaration: declaration as AcceptedDeclaration,
            categories: declared.categories,
            field: history,
            from: into,
            position,
            schemaVersion,
            asked,
          });
    const tell = async (
      record: HeldRecord,
      id: string,
      value: PlacedValue,
      key: HeldPersonalKey,
      asked: string,
    ): Promise<void> => {
      const field = acceptedFieldOf(declaration, id) as AcceptedField;
      const { history, into } = value;
      const since = categorySince({
        field: history,
        from: into,
        position: record.position,
        schemaVersion: record.schemaVersion,
        asked,
      });
      if (since !== into && field.categories.slice(0, -1).includes(since)) {
        onward.set(id, (onward.get(id) ?? new Map()).set(into, since));
      } else if (
        waits(record, id, value, asked) &&
        !(await endedOnItsWay(record, value, key, asked))
      ) {
        leave(id, into);
      } else if (!whereaboutsOf(field).has(into)) {
        behind.set(id, (behind.get(id) ?? new Set()).add(into));
      }
    };
    const put: PlacingIn["put"] = async (record, keyFor) => {
      const gives: PlacedValue[] = [];
      const placed = await placedIn(declared, {
        declaration,
        person,
        record,
        asked: again?.asked,
        reached: again?.reached,
        endedThere,
        origins: again?.origins,
        keptFrom: again?.keptFrom,
        open,
        keyOf,
        heldIn: (category) => listed.some((key) => key.category === category),
        whole: bringing,
        forgettings,
        parted: again?.parted,
        gives,
        sparing,
        keeps,
        exempts: (category) =>
          keeping.keeps(category, again?.objected === true ? "objection" : "requested"),
        standing: again?.standing,
      });
      const then = again !== undefined && record.timestamp <= again.asked ? again : undefined;
      // The key of each that goes on in some field, wherever it is put for all of them.
      const goers = new Map<string, string>();
      if (then !== undefined) {
        for (const value of gives) {
          const key = byFingerprint.get(value.value.$personal.key);
          if (key === undefined || !(await goesOn(record, value, key, then.asked))) continue;
          goers.set(value.stored, key.key.fingerprint);
        }
      }
      const goOn = (): void => {
        for (const key of goers.values()) then?.movedOn.add(key);
      };
      if (placed === null) {
        goOn();
        return null;
      }
      const before = sealedBeforeIn(transaction, () => placed.owner, {
        ...record,
        written: record.timestamp,
      });
      const sealed: Record<string, unknown> = {};
      const sealing: FieldToSeal[] = [];
      let thrownAway = false;
      const idOf = ({ field }: PlacedValue): string => `${placed.owner}:${field}`;
      // Where the database had it for its own field, for what a forgetting did there to go on where
      // it goes: that of a copy, or one that put it where another field it gives is.
      const asHad = async ({
        field,
        stored,
        names,
        into,
        value: { $personal },
      }: PlacedValue): Promise<Pick<SealedBefore, "was">> => {
        const several = gives.filter((one) => one.stored === stored).length > 1;
        if (names === undefined || !(bringing || several)) return {};
        const { was } = await before({
          field,
          category: into,
          from: [$personal.key],
          split: { names, written: record.timestamp },
        });
        return was === undefined ? {} : { was };
      };
      // Of those that go to one category, the first whose days were not over as its field went there:
      // the value goes by it, and ends for those before it alone.
      const goesFor = async (
        value: PlacedValue,
        key: HeldPersonalKey,
      ): Promise<{ readonly value: PlacedValue; readonly over: readonly PlacedValue[] }> => {
        const { along = [] } = value;
        const into = categoryOf(value.value);
        const over: PlacedValue[] = [];
        for (const one of again === undefined && along.length > 0 ? [value, ...along] : []) {
          if (!(await endedOnItsWay(record, { ...one, into }, key, record.timestamp))) {
            return { value: one, over };
          }
          over.push(one);
        }
        return { value, over: [] };
      };
      for (const first of placed.values.filter(reached)) {
        const under = first.value.$personal.key;
        const key = byFingerprint.get(under);
        // One no key opens any more is nobody's data: no move waits for it.
        if (key === undefined) continue;
        const { value, over } = await goesFor(first, key);
        const { field, stored, into, own, ended } = value;
        const { beside = [] } = first;
        if (then !== undefined && !own && ended === undefined)
          await tell(record, idOf(value), value, key, then.asked);
        // What else it gives waits for its operator there as well, unless the forgetting destroys it.
        for (const other of into === categoryOf(value.value) ? [] : beside) {
          const { categories } = acceptedFieldOf(declaration, idOf(other)) as AcceptedField;
          const asks = !keepsAsMuch({
            declaration,
            categories: declared.categories,
            from: into,
            into: markedIn({ categories }) as string,
          });
          const destroyed = sparing(value.value, other.into) && !keeps(other.into);
          if (asks && !destroyed && waits(record, idOf(other), other, then?.asked)) {
            leave(idOf(other), into);
          }
        }
        const given = then?.since.get(into);
        const taken = ended === "taken";
        const there = !taken && into === categoryOf(value.value);
        if (there && (given === undefined || given !== under)) {
          if (then !== undefined) named.add(under);
          continue;
        }
        const opened = await open(value.value, record.places(stored));
        if (opened === null) continue;
        const from = [under];
        // Chosen for first, for what ended each to be noted.
        for (const one of there ? [] : over) {
          await keyFor(keys, into, await before({ field: one.field, category: into, from }));
        }
        const followed =
          there || taken
            ? null
            : await keyFor(
                keys,
                into,
                own
                  ? { ...(await before({ field, category: into, from })), ...(await asHad(value)) }
                  : {
                      from,
                      acceptedAt: null,
                      into: { field: idOf(value), record: record.id, some: true },
                      fromLedger: true,
                      ...(await asHad(value)),
                    },
              );
        const apart =
          then !== undefined && (followed === null || followed.key.fingerprint === given);
        const chosen =
          followed === null || apart
            ? {
                key: await keyIn(
                  taken ? (then as Again).ended : (then as Again).own,
                  then as Again,
                  into,
                ),
                discarded: true,
              }
            : followed;
        if (followed !== null && apart) keys.noteInstead(chosen.key.fingerprint);
        if (!there && over.length > 0) keys.noteEndedIn(chosen.key.fingerprint, under, record.id);
        // What ended for the field that takes it whole may go on for another it gives: the walk, which
        // judges each, takes them apart from where it is.
        if (
          bringing &&
          chosen.discarded &&
          gives.some((one) => one.stored === stored && one.field !== field)
        ) {
          keys.noteInstead(under);
          continue;
        }
        const sealedIn = categoriesSealedIn(value.value);
        sealed[stored] = await sealCopy({
          key: chosen.key,
          place: record.places(stored).place,
          person,
          category: into,
          sealedIn,
          sources: opened.sources,
          value: opened.value,
        });
        sealing.push({ field: stored, category: into, from, sealedIn, sources: opened.sources });
        if (then !== undefined) named.add(chosen.key.fingerprint);
        if (goers.has(stored)) goers.set(stored, chosen.key.fingerprint);
        thrownAway ||= chosen.discarded;
        if (own) continue;
        if (record.stored) storesAway = true;
        else away = Math.min(away, record.position);
      }
      goOn();
      if (sealing.length === 0) return null;
      moved = true;
      sealedAny ||= thrownAway;
      return { payload: placed.written(sealed), sealing, discarded: thrownAway };
    };
    const apart: PlacingIn["apart"] = async (record, event) => {
      if (record.older() === null) return null;
      const placed = await placedIn(declared, {
        declaration,
        person,
        record,
        asked: undefined,
        open,
        keyOf,
        whole: true,
      });
      // The walk leaves as stored one its upcasts throw on, and says so.
      const plan =
        placed && unlessThrown(() => planUpcastReseal({ event, aggregates: declared.aggregates }));
      if (placed === null || plan === null || plan === "unsealable" || "bare" in plan) return null;
      const places = new Map(placed.values.map(({ field, into }) => [field, into]));
      let elsewhere = false;
      const opened = await openedOrUnread(plan, async (sealed, at) => {
        const value = await open(sealed, at);
        elsewhere ||= value === null && byFingerprint.has(sealed.$personal.key);
        return value;
      });
      if (opened === null || "unread" in opened) return null;
      const { sealing } = opened;
      if (elsewhere || sealing.some(({ from }) => from.length !== 1)) return null;
      const categoryFor = ({ field, from }: FieldToSeal): string =>
        places.get(field) ?? byFingerprint.get(from[0] as string)?.category ?? "";
      const parted = sealing.some((one) =>
        sealing.some(
          (other) => other.from[0] === one.from[0] && categoryFor(one) !== categoryFor(other),
        ),
      );
      const waitsThere = await rewriteWaitsFor(
        transaction,
        declared.categories,
        event.payload,
        sealing.map(({ category }) => category),
      );
      const waits =
        waitsThere ??
        (await waitsBehindIn(transaction, {
          owner: placed.owner,
          written: record.timestamp,
          holder: record.held,
          sealing,
        }));
      if (!parted && waits === null) return null;
      const since = sealing.map(({ field, heldAs }) =>
        markedSince(
          declaration,
          `${placed.owner}:${field}`,
          heldAs?.includes(field) === true,
          event,
        ),
      );
      if (
        !since.every((one) => one !== null) ||
        !itsDatabaseTookApart({
          declaration,
          owner: placed.owner,
          marks: since,
          written: event.timestamp,
        })
      ) {
        // Where the copy itself moved the field since, the walk takes them apart from where they are.
        const ours = placed.values.some(({ field, stored }) => {
          const now = acceptedFieldOf(declaration, `${placed.owner}:${field}`);
          return field === stored && now?.fromLedger === undefined && now?.brought === undefined;
        });
        return waits === null && ours ? "left" : null;
      }
      const before = sealedBeforeIn(transaction, () => placed.owner, {
        ...record,
        written: record.timestamp,
      });
      const chosen = new Map<string, PersonalKey>();
      let thrownAway = false;
      for (const one of sealing) {
        const category = categoryFor(one);
        const { key, discarded: gone } = await keys.event(
          person,
          category,
          event.position,
          await before({ ...one, category }),
        );
        chosen.set(one.field, { ...key, category });
        thrownAway ||= gone;
      }
      moved = true;
      sealedAny ||= thrownAway;
      return {
        payload: await opened.seal((field) => chosen.get(field) as PersonalKey),
        sealing,
        discarded: thrownAway,
        schemaVersion: plan.schemaVersion,
      };
    };
    const finish = async (unwritten?: ReadonlySet<string>): Promise<PlacedSoFar> => {
      await keys.noteMoves(unwritten);
      if (discarded.size > 0) {
        await recordSealedForGood({
          checkpoints: transaction.checkpointStore,
          types: [...discarded],
        });
      }
      if (left.size + behind.size + onward.size > 0 && declaration !== null) {
        const ids = new Set([...left.keys(), ...behind.keys(), ...onward.keys()]);
        const placed = [...ids].map((id) => {
          const field = acceptedFieldOf(declaration, id) as AcceptedField;
          const own = markedIn(field) as string;
          const held = [...(left.get(id) ?? [])].filter(
            (category) => !field.categories.includes(category),
          );
          const put = [...(behind.get(id) ?? [])].map((category) => [category, own]);
          const bring = [...(onward.get(id) ?? [])].map(([into, since]) => [
            into,
            [
              ...new Set([
                ...(field.brought?.[into] ??
                  (field.categories.slice(0, -1).includes(into) ? [into] : [])),
                since,
              ]),
            ],
          ]);
          return [
            id,
            {
              ...field,
              categories: [...held, ...field.categories],
              ...(put.length === 0
                ? {}
                : { behind: { ...Object.fromEntries(put), ...field.behind } }),
              ...(bring.length === 0
                ? {}
                : { brought: { ...field.brought, ...Object.fromEntries(bring) } }),
            },
          ] as const;
        });
        await transaction.acceptedDeclaration.put({
          ...declaration,
          fields: { ...declaration.fields, ...Object.fromEntries(placed) },
        });
      }
      if (moved) await walkBegun(transaction.checkpointStore, marks, clock.now().getTime());
      // The walk brings to where the field is now what was put where it was then.
      if (away !== Number.POSITIVE_INFINITY || storesAway) {
        await walkAgain(transaction.checkpointStore, marks, away);
      }
      return { named: [...named], discarded: sealedAny };
    };
    return { put, apart, finish, discarded };
  };

  const placeEvents = async (
    transaction: StorageTransaction,
    person: string,
    from: number,
    by: AskedNow | Again,
  ): Promise<PlacedPage<number>> => {
    const placing = await placingIn(transaction, person, by);
    const events = await transaction.eventStore.readByPerson(
      keepingUnread({ person, afterPosition: from, limit: batchSize }),
    );
    const resealed: ResealedEvent[] = [];
    const streams = new Map<string, Pick<StoredEvent, "aggregateType" | "aggregateId">>();
    for (const event of events) {
      const record = eventRecord(declared, event);
      const apart =
        record !== null && "reason" in by && by.rewrites?.(event.position) === true
          ? await placing.apart(record, event)
          : null;
      if (apart === "left") continue;
      const placed =
        apart ??
        (record &&
          (await placing.put(record, (keys, category, before) =>
            keys.event(person, category, event.position, before),
          )));
      if (placed === null) continue;
      const { aggregateType, aggregateId, type } = event;
      if (placed.discarded) placing.discarded.add(`${aggregateType}.${type}`);
      resealed.push({
        position: event.position,
        payload: placed.payload,
        person: event.person,
        ...(apart === null ? {} : { schemaVersion: apart.schemaVersion }),
      });
      streams.set(JSON.stringify([aggregateType, aggregateId]), { aggregateType, aggregateId });
    }
    if (resealed.length > 0) await transaction.eventStore.reseal(resealed);
    // They hold the values under the keys those left.
    for (const { aggregateType, aggregateId } of streams.values()) {
      if ((declared.aggregates.byName[aggregateType]?.snapshot ?? null) === null) continue;
      await transaction.snapshotStore.remove({ aggregateType, aggregateId });
    }
    const after = new Map(resealed.map(({ position, payload }) => [position, payload]));
    return {
      ...(await placing.finish()),
      sealing: events.flatMap(({ position, payload }) =>
        sealedUnder(after.get(position) ?? payload),
      ),
      next: events[batchSize - 1]?.position ?? null,
    };
  };

  // The commands scheduled that hold a value of the person, and the dead letters of those.
  const placeStores = async (
    transaction: StorageTransaction,
    person: string,
    by: AskedNow | Again,
  ): Promise<PlacedSoFar> => {
    const placing = await placingIn(transaction, person, by);
    const unwritten = new Set<string>();
    for (const entry of await transaction.scheduler.listByPerson({ person })) {
      const record = scheduledRecord(declared, entry);
      const placed =
        record &&
        (await placing.put(record, (keys, category, before) =>
          keys.payload(person, category, entry.scheduledAt ?? null, before),
        ));
      if (placed === null) continue;
      const sealed = placed.payload as Readonly<Record<string, unknown>>;
      await transaction.scheduler.reseal({
        dedupeKey: entry.dedupeKey,
        from: entry.command.payload,
        payload: sealed,
        persons: personsAfter(entry.persons, person, sealed, placed.sealing),
      });
      if (placed.discarded && !(await holdsCommand(transaction, entry.dedupeKey, sealed))) {
        unwritten.add(endedCommandId(entry.dedupeKey));
      }
    }
    for (const letter of await transaction.deadLetterStore.listByPerson({ person })) {
      const record = letterRecord(declared, letter);
      const placed =
        record &&
        (await placing.put(record, (keys, category, before) =>
          keys.payload(person, category, record.timestamp, before),
        ));
      if (placed === null) continue;
      const sealed = placed.payload as Readonly<Record<string, unknown>>;
      await transaction.deadLetterStore.reseal(letter.id, {
        ...letter,
        payload: sealed,
        persons: personsAfter(letter.persons, person, sealed, placed.sealing),
      });
    }
    return placing.finish(unwritten);
  };

  // Of the keys in force a forgetting does not name, those given to the person after it: one that
  // seals nothing written by then, or something written since. Any other was made by one applied
  // before it, for what that one put in place.
  const givenSince = async (
    { eventStore }: StorageTransaction,
    person: string,
    asked: string,
    unnamed: readonly HeldPersonalKey[],
  ): Promise<ReadonlyMap<string, string>> => {
    const by = new Set<string>();
    const since = new Set<string>();
    for (let after: number | null = unnamed.length === 0 ? null : 0; after !== null; ) {
      const events: readonly StoredEvent[] = await eventStore.readByPerson(
        keepingUnread({ person, afterPosition: after, limit: batchSize }),
      );
      for (const { timestamp, payload } of events) {
        for (const key of sealedUnder(payload)) (timestamp <= asked ? by : since).add(key);
      }
      after = events[batchSize - 1]?.position ?? null;
    }
    return new Map(
      unnamed
        .filter(({ key }) => since.has(key.fingerprint) || !by.has(key.fingerprint))
        .map(({ category, key }) => [category, key.fingerprint]),
    );
  };

  const unwrap: ValuePlacing["unwrap"] = async (person, origins = []) => {
    if (origins.length === 0) {
      const declaration = await storage.acceptedDeclaration.get();
      if (!hasMoved(declaration) && !hasBeside(declaration)) return;
    }
    await wrapping.over(storage.personalKeys).heldAll(person);
  };

  // Whether an event past the position is in an older shape: with none, there is no key to open, and
  // a key service out of reach stops no forgetting.
  const holdsOlder = async (person: string, from: number): Promise<boolean> => {
    for (let after: number | null = from; after !== null; ) {
      const events: readonly StoredEvent[] = await storage.eventStore.readByPerson(
        keepingUnread({ person, afterPosition: after, limit: batchSize }),
      );
      if (events.some((event) => (eventRecord(declared, event)?.older() ?? null) !== null)) {
        return true;
      }
      after = events[batchSize - 1]?.position ?? null;
    }
    return false;
  };

  const told = ({ discarded }: PlacedSoFar): void => {
    if (discarded) sealedForGood();
  };
  // Which of the person's keys the retention would end now, were each of any category.
  const endingNow = async (person: string): Promise<NonNullable<AskedNow["ends"]>> => {
    const id = ({ category, lastActiveAt, retainedSince }: HeldPersonalKey): string =>
      JSON.stringify([category, lastActiveAt, retainedSince]);
    const ending = new Set<string>();
    const now = clock.now();
    // The default category's retention is the app's, which forgets the person as a whole.
    const ends = (key: HeldPersonalKey): Promise<boolean> =>
      retentionDue(storage, person, now, key.category === DEFAULT_PERSONAL_CATEGORY ? null : [key]);
    for (const held of await storage.personalKeys.list(person)) {
      for (const { name } of declared.categories.all) {
        const key = { ...held, category: name };
        if (await ends(key)) ending.add(id(key));
      }
    }
    return (key) => ending.has(id(key));
  };
  const eventsOf = async (
    person: string,
    from: number,
    by: AskedNow,
    through = Number.POSITIVE_INFINITY,
  ): Promise<void> => {
    for (let after: number | null = from; after !== null && after < through; ) {
      const since: number = after;
      const page = await storage.transact((transaction) =>
        placeEvents(transaction, person, since, by),
      );
      told(page);
      after = page.next;
    }
  };
  const storesOf = async (person: string, by: AskedNow): Promise<void> =>
    told(await storage.transact((transaction) => placeStores(transaction, person, by)));

  return {
    reaches: createReaches({ ...declared, batchSize, retentionDue, wrapping }),
    renamed: createRenamedOrigins({ ...declared, batchSize }),
    yetNamed: createYetNamed(declared),
    now: async (person, covers, reason) => {
      const declaration = await storage.acceptedDeclaration.get();
      if (!hasMoved(declaration) && !marksBeside(declaration)) return;
      const checkpoints = await storage.checkpointStore.list();
      const from = walkedThrough(checkpoints, marks);
      const storesWalked = walkedStores(checkpoints, marks);
      if (!hasMoved(declaration) && storesWalked && !(await holdsOlder(person, from))) return;
      await wrapping.over(storage.personalKeys).heldAll(person);
      // What the walk went past is where its field is.
      // Only the retention asks for keys, and gives no reason.
      const ends = reason === undefined ? await endingNow(person) : undefined;
      const active =
        reason === undefined
          ? null
          : await lastActivity({
              persons: storage.persons,
              eventStore: storage.eventStore,
              person,
              batchSize,
            });
      const activeAt = active === null ? undefined : Date.parse(active);
      const by = { covers, reason, ends, activeAt };
      await eventsOf(person, from, by);
      if (
        (hasMoved(declaration, COMMAND_FIELDS) || marksBeside(declaration, COMMAND_FIELDS)) &&
        !storesWalked
      ) {
        await storesOf(person, by);
      }
    },
    bring: async (persons, between) => {
      const by = {
        covers: () => true,
        reason: undefined,
        rewrites: between?.rewrites ?? (() => false),
      };
      for (const person of persons) {
        await wrapping.over(storage.personalKeys).heldAll(person);
        if (between === null) await storesOf(person, by);
        else await eventsOf(person, between.after, by, between.through);
      }
    },
    unwrap,
    marks,
    asOf: async (
      transaction,
      {
        personId,
        asked,
        fingerprints,
        endedMoves,
        origins = [],
        keptFrom = [],
        clearKept = [],
        clearOnly = false,
        endedAlone = false,
        requested,
        objected = false,
        standing = [],
        covers,
        reached,
        kept,
      },
    ) => {
      const keys: string[] = [];
      let discarded = false;
      const keptNow = async (): Promise<RetainKeyArgs> => ({
        since: clock.now().toISOString(),
        lastActiveAt:
          (await lastActivity({
            persons: transaction.persons,
            eventStore: transaction.eventStore,
            person: personId,
            batchSize,
          })) ?? clock.now().toISOString(),
      });
      const keptOf = async (): Promise<readonly string[]> => {
        const made: string[] = [];
        for (const category of clearKept) {
          const key = await wrapping
            .over(transaction.personalKeys)
            .createKept(personId, category, await keptNow());
          made.push(key.fingerprint);
        }
        return made;
      };
      const accepted = await transaction.acceptedDeclaration.get();
      if (
        origins.length + keptFrom.length === 0 &&
        (clearOnly || (!hasMoved(accepted) && !hasBeside(accepted)))
      ) {
        return { keys, own: [], ended: [], kept: await keptOf(), committed: () => undefined };
      }
      const held = await transaction.personalKeys.list(personId);
      const byFingerprint = new Map(held.map((key) => [key.key.fingerprint, key]));
      const given = held.filter(
        (key) =>
          key.retainedSince === null &&
          fingerprints?.includes(key.key.fingerprint) === false &&
          covers(key),
      );
      const again: Again = {
        asked,
        since: await givenSince(transaction, personId, asked, given),
        own: new Map(),
        ended: new Map(),
        parted: new Set(),
        movedOn: new Set(),
        held,
        reached: ({ $personal }, category) => {
          const key = byFingerprint.get($personal.key);
          return key !== undefined && reached({ ...key, category });
        },
        endedMoves,
        origins,
        keptFrom,
        endedAlone,
        requested,
        objected,
        standing: new Set(standing),
        keeps: kept,
        kept: keptNow,
      };
      const sealing = new Set<string>();
      for (let after: number | null = 0; after !== null; ) {
        const page = await placeEvents(transaction, personId, after, again);
        for (const key of page.sealing) sealing.add(key);
        keys.push(...page.named);
        discarded ||= page.discarded;
        after = page.next;
      }
      if (
        holdsCommandFields(await transaction.acceptedDeclaration.get(), [...origins, ...keptFrom])
      ) {
        const stores = await placeStores(transaction, personId, again);
        keys.push(...stores.named);
        discarded ||= stores.discarded;
      }
      // Of what it ended under a key this database took it to, that key goes too once it seals no more.
      const emptied = held
        .map(({ key }) => key.fingerprint)
        .filter(
          (key) =>
            !sealing.has(key) &&
            origins.some(({ from, since }) => since !== undefined && from.includes(key)),
        );
      return {
        keys,
        own: [...again.own.values()].map(({ fingerprint }) => fingerprint),
        ended: [...[...again.ended.values()].map(({ fingerprint }) => fingerprint), ...emptied],
        kept: await keptOf(),
        parted: [...again.parted],
        movedOn: again.movedOn,
        sealing,
        committed: () => (discarded ? sealedForGood() : undefined),
      };
    },
  };
};
