import type { StorageTransaction } from "../../adapter/adapter.ts";
import type {
  AcceptedDeclaration,
  AcceptedField,
} from "../../adapter/storage/accepted-declaration-store.ts";
import type {
  HeldPersonalKey,
  PersonalKeyStore,
} from "../../adapter/storage/personal-key-store.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import type { StoredCommand } from "../command/stored-commands.ts";
import { isRecord } from "../shared/merge-fields.ts";
import {
  acceptedFieldOf,
  acceptedOf,
  clearAt,
  fieldAcceptedAt,
  rulesOver,
  waitingMovesOf,
  walkedPast,
} from "./accepted-declaration.ts";
import type { PersonalCategories } from "./categories.ts";
import { besideIn, firstMarked, tookApart } from "./copied-fields.ts";
import { categoriesSealedIn, categoryOf, isSealed, type SealedValue } from "./crypto.ts";
import { latestOf } from "./declaration-ledger.ts";
import { endedCommandId } from "./ended-moves.ts";
import type { EndedTold } from "./ended-told.ts";
import { STORED_AT } from "./field-categories.ts";
import {
  markedIn,
  placesOf,
  renamedThrough,
  sealedThrough,
  sinceMarked,
  takenBy,
} from "./field-moves.ts";
import type { DatabaseMove, FieldToSeal, OpenSealedFunction, SealedBefore } from "./resealing.ts";

// Values a reseal left where they are, as their move waits: `position`, the first event that holds
// one, `Infinity` when only a stored command or a dead letter does; `at`, when the declaration that
// kept them there was accepted last, in milliseconds. `whole`, the first left whole, in an older
// shape, with values in it whose own moves wait for nothing, and `wholes`, each of them.
export interface HeldMoves {
  readonly position: number;
  readonly at: number;
  readonly whole?: number | undefined;
  readonly wholes?: ReadonlySet<number> | undefined;
}

export interface AddHeldFunction {
  (one: HeldMoves | null, other: HeldMoves | null): HeldMoves | null;
}

export const addHeld: AddHeldFunction = (one, other) => {
  if (one === null || other === null) return one ?? other;
  const whole = [one.whole, other.whole].filter((position) => position !== undefined);
  const wholes = new Set([...(one.wholes ?? []), ...(other.wholes ?? [])]);
  return {
    position: Math.min(one.position, other.position),
    at: Math.min(one.at, other.at),
    ...(whole.length === 0 ? {} : { whole: Math.min(...whole) }),
    ...(wholes.size === 0 ? {} : { wholes }),
  };
};

// Opens what a reseal moves to another category, but for a value whose move the database has yet
// to accept, or whose field it has elsewhere, as once newer code runs beside, whose own walk moves
// it: it stays sealed where it is, and `held` tells.
export interface HoldingOpen {
  readonly open: OpenSealedFunction;
  held(): boolean;
}

export interface HoldingOpenArgs {
  readonly transaction: Pick<StorageTransaction, "acceptedDeclaration">;
  // `null` holds nothing, as for a store no app runs on.
  readonly categories: PersonalCategories | null;
  readonly open: OpenSealedFunction;
  // The id the fields of the record share, `null` for none.
  readonly owner: () => string | null;
}

export interface CreateHoldingOpenFunction {
  (args: HoldingOpenArgs): HoldingOpen;
}

type Accepting = Pick<StorageTransaction, "acceptedDeclaration">;

// What the database accepted, read once a transaction, whose reseals of one person all ask.
const declarationIn = new WeakMap<object, Promise<AcceptedDeclaration | null>>();

const declarationOf = (transaction: Accepting): Promise<AcceptedDeclaration | null> => {
  const known = declarationIn.get(transaction);
  if (known !== undefined) return known;
  const read = transaction.acceptedDeclaration.get();
  declarationIn.set(transaction, read);
  return read;
};

// What holds a value: its id, as `SealedBefore.record` names it, and when and where it was written.
export interface RecordAt {
  readonly id: string;
  readonly written: string;
  readonly position: number;
  readonly schemaVersion: number;
}

export const recordAt = ({ id, timestamp, position, metadata }: StoredEvent): RecordAt => ({
  id,
  written: timestamp,
  position,
  schemaVersion: metadata.schemaVersion,
});

export const commandAt = ({ dedupeKey, timestamp, schemaVersion }: StoredCommand): RecordAt => ({
  id: endedCommandId(dedupeKey),
  written: timestamp,
  position: STORED_AT,
  schemaVersion,
});

interface DatabaseMovesArgs {
  readonly declaration: AcceptedDeclaration | null;
  readonly field: AcceptedField | undefined;
  readonly from: string;
  readonly record: RecordAt;
  readonly person: string;
  readonly told: EndedTold;
}

// The moves the database a copy was taken from may have ended a value the copy holds in `from` for,
// each with a category it may have had it in until then: none when the ledger tells it went on
// through every one. `null` when that says nothing of it, as of one written since its field moved,
// or before the code marked its field in place of others, and of one an entry of the ledger names as
// ended.
const databaseMoves = ({
  declaration,
  field,
  from,
  record: { id, written, position, schemaVersion },
  person,
  told,
}: DatabaseMovesArgs): readonly DatabaseMove[] | null => {
  if (field === undefined || written > field.acceptedAt) return null;
  const places = placesOf(field);
  // Until then it is where another field was, which may not be this value's.
  if (places.some(({ renamed }) => renamed !== undefined && written <= renamed)) return null;
  const known = Object.keys(declaration?.categories ?? {});
  if (places.some(({ acceptedAt, own }) => own && told.names(acceptedAt, person, id, known))) {
    return null;
  }
  const moves: DatabaseMove[] = [];
  let there: readonly string[] = [from];
  let former: readonly string[] = [];
  for (const place of places) {
    const { categories, acceptedAt, fromLedger, whole, own } = place;
    if (written > acceptedAt) {
      former = categories;
      continue;
    }
    const ended = fromLedger === true && whole === true;
    if (!(ended && (own !== true || told.complete(acceptedAt)))) {
      for (const category of there) {
        if (!categories.includes(category)) moves.push({ acceptedAt, category });
        // Brought there by the copy itself, which judged nothing: the database had it elsewhere.
        else if (fromLedger === true) {
          for (const other of former) {
            if (!categories.includes(other)) moves.push({ acceptedAt, category: other });
          }
        }
      }
    }
    const past = ended || walkedPast(place, position, schemaVersion);
    there = [
      ...new Set(
        there.flatMap((category) => {
          const into = takenBy(category, place);
          return past ? [into] : [category, into];
        }),
      ),
    ];
    former = [...new Set([...(past ? [] : former), ...categories])];
  }
  return moves;
};

export interface SealedBeforeInFunction {
  (
    transaction: Accepting,
    owner: () => string | null,
    record: RecordAt,
    // When the first walk of what the code declares ran, in milliseconds; left out where none does.
    started?: number,
  ): (sealing: FieldToSeal) => Promise<SealedBefore>;
}

export interface WasInFunction {
  (
    declaration: AcceptedDeclaration | null,
    owner: string,
    split: NonNullable<FieldToSeal["split"]>,
  ): SealedBefore["was"];
}

// Where a value was at `asked`, by the names it went by: where the first was, and from then on where
// each move took it, but where it waited. A name that only counts as where every one the code dropped
// with it was says nothing: it was then in `from`, that of its key, since the first place that had
// it. `undefined` where nothing tells, as past a move that waits from elsewhere alone.
export const wasIn: WasInFunction = (declaration, owner, { names, written }) => {
  const known = names.map((name) => acceptedFieldOf(declaration, `${owner}:${name}`));
  const last = known.at(-1);
  if (last === undefined) return undefined;
  // One marked beside the value it is made of goes by its own places from then on, as a forgetting
  // that finds the event whole judges each field by its own.
  const through = sealedThrough(known, written, () => true);
  if (through === null) return undefined;
  const all = placesOf(through);
  const shared = all.some(({ renamed }) => renamed !== undefined && written < renamed);
  // Whether the database had sealed it on its own by then.
  const isApart = (asked: string): boolean =>
    tookApart({
      declaration,
      owner,
      marks: [firstMarked(declaration, `${owner}:${names.at(-1)}`)],
      during: ({ acceptedAt }) => acceptedAt <= asked,
    });
  return (from, asked) => {
    const places = all.filter(({ acceptedAt }) => acceptedAt <= asked);
    const first = shared
      ? places.findIndex(({ categories }) => categories.includes(from))
      : Math.max(
          places.findLastIndex(({ acceptedAt }) => acceptedAt <= written),
          0,
        );
    const origin = places[first];
    let category = origin && (origin.categories.includes(from) ? from : markedIn(origin));
    let since: string | undefined;
    for (const { categories, acceptedAt } of places.slice(first + 1)) {
      if (category === undefined) break;
      if (categories.includes(category)) continue;
      category = categories.length === 1 ? categories[0] : undefined;
      since = acceptedAt;
    }
    if (category === undefined) return undefined;
    const rule = acceptedOf(declaration, category);
    return {
      category,
      ...(origin?.categories.includes(from) === true && !isApart(asked) ? { fromHere: true } : {}),
      ...(rule === undefined ? {} : { rule }),
      ...(since === undefined ? {} : { since }),
    };
  };
};

// Whether the value, stored under other names, went to a field the code had already as it was
// written: when the database accepted that field says nothing of when it took this value, which the
// first walk of the code that has it take it tells.
const joined = (
  declaration: AcceptedDeclaration | null,
  owner: string,
  field: string,
  stored: readonly string[],
  { written }: RecordAt,
): boolean => {
  const accepted = acceptedFieldOf(declaration, `${owner}:${field}`);
  return (
    accepted !== undefined &&
    !stored.includes(field) &&
    accepted.acceptedAt <= written &&
    placesOf(accepted).every(({ renamed }) => renamed === undefined)
  );
};

// Whether the places the field took over were of another name the database accepted, which it tells
// of as `ids` do not.
const tookOverAnother = (
  declaration: AcceptedDeclaration | null,
  owner: string,
  ids: readonly string[],
  field: AcceptedField,
): boolean => {
  const [first] = placesOf(field);
  return Object.entries(declaration?.fields ?? {}).some(
    ([id, other]) =>
      id.startsWith(`${owner}:`) &&
      !ids.includes(id) &&
      placesOf(sinceMarked(other)).some(({ acceptedAt }) => acceptedAt === first?.acceptedAt),
  );
};

// The field without the first places it was in since the value was `written` in an older shape where
// another's move waited, but for the one it is in: a walk that could not seal it there left it in the
// clear meanwhile, and nothing tells whether it did. Nor do those tell where a name the database does
// not know was, once several went at once.
const pastWaiting = (field: AcceptedField, written: string): AcceptedField => {
  const { before = [], ...now } = field;
  const since = before.findIndex(({ acceptedAt }) => acceptedAt > written);
  const taken = before.findIndex(({ categories }, at) => at >= since && categories.length === 1);
  if (since < 0 || taken === since) return field;
  return { ...now, before: [...before.slice(0, since), ...(taken < 0 ? [] : before.slice(taken))] };
};

// The last of the names a value went by, where the code marked it before those it had until then: the
// value was in the clear under them, whatever became of them since.
const markedFirst = (names: readonly (AcceptedField | undefined)[]): readonly AcceptedField[] => {
  const last = names.at(-1);
  if (last === undefined) return [];
  const own = sinceMarked(last);
  const since = placesOf(own)[0]?.acceptedAt ?? "";
  return names
    .slice(0, -1)
    .every((one) => one === undefined || since < (placesOf(one)[0]?.acceptedAt ?? ""))
    ? [own]
    : [];
};

interface ClearNames {
  readonly namedAs: FieldToSeal["namedAs"];
  readonly leftInClear: FieldToSeal["leftInClear"];
}

// Where each value a clear one is made of was at a time, by the names it went by: nowhere until the
// first the code marked, and nothing where they do not tell. One whose earlier name the database
// knows nothing of was where that name was, unless what the next took over was of another.
const clearWasIn = (
  declaration: AcceptedDeclaration | null,
  owner: string,
  field: string,
  { namedAs, leftInClear }: ClearNames,
  { written, position }: RecordAt,
): Required<Pick<SealedBefore, "clearNow" | "clearWas" | "clearWent">> => {
  let known: readonly AcceptedField[] | undefined;
  const fields = (): readonly AcceptedField[] =>
    (namedAs?.() ?? [[field]]).flatMap((names) => {
      const ids = (names ?? []).map((name) => `${owner}:${name}`);
      const accepted = ids.map((id) => acceptedFieldOf(declaration, id));
      const first = accepted.findIndex((one) => one !== undefined);
      const through =
        first < 0
          ? null
          : renamedThrough(accepted.slice(first), written, besideIn(declaration, owner));
      if (through === null) return markedFirst(accepted);
      return first > 0 && !tookOverAnother(declaration, owner, ids, through)
        ? [pastWaiting(through, written)]
        : [sinceMarked(through)];
    });
  const all = (): readonly AcceptedField[] => {
    known ??=
      leftInClear?.() === true ? fields().map((one) => pastWaiting(one, written)) : fields();
    return known;
  };
  return {
    clearNow: () => all().flatMap((one) => clearAt(one, written, position) ?? []),
    clearWas: (asked) => all().flatMap((one) => clearAt(one, written, position, asked) ?? []),
    clearWent: (asked) =>
      all().flatMap((one) =>
        (one.before ?? [])
          .filter(({ acceptedAt }) => acceptedAt > asked)
          .flatMap(({ acceptedAt }) => {
            const category = clearAt(one, written, position, acceptedAt);
            return category === undefined
              ? []
              : [{ category, rule: rulesOver(declaration)(category, acceptedAt) }];
          }),
      ),
  };
};

// Whether a value of the field went by a name the code marked in an earlier deploy than the field.
const isTakenOver = (
  declaration: AcceptedDeclaration | null,
  id: string | undefined,
  names: ReturnType<NonNullable<ClearNames["namedAs"]>> = [],
): boolean => {
  const firstOf = (one: string): string | undefined => {
    const field = acceptedFieldOf(declaration, one);
    return field && placesOf(field)[0]?.acceptedAt;
  };
  const first = id === undefined ? undefined : firstOf(id);
  const owner = id?.slice(0, id.lastIndexOf(":"));
  return names
    .flatMap((each) => each ?? [])
    .some((name) => {
      const before = firstOf(`${owner}:${name}`);
      return first !== undefined && before !== undefined && before < first;
    });
};

// What each value to seal again was sealed under, nothing for one written in the clear, with
// when the database accepted its field where the code marks it, `null` while it is accepted
// elsewhere, as by newer code running beside, and what of that category: by the id the fields of
// its event, command or process share, as `eventOwner` gives it.
export const sealedBeforeIn: SealedBeforeInFunction =
  (transaction, owner, record, started) =>
  async ({
    field,
    category,
    from,
    split,
    sealedIn = [],
    stored,
    heldAs = stored ?? [],
    namedAs,
    leftInClear,
  }) => {
    const others = heldAs.filter((name) => name !== field);
    const of = owner();
    const declaration = await declarationOf(transaction);
    const into = of === null ? undefined : `${of}:${field}`;
    const taken =
      into === undefined || acceptedFieldOf(declaration, into) === undefined
        ? {}
        : {
            into: {
              field: into,
              ...(others.length === 0 ? {} : { formerly: others.map((name) => `${of}:${name}`) }),
              record: record.id,
            },
          };
    const rule = acceptedOf(declaration, category);
    const was = of === null || split === undefined ? undefined : wasIn(declaration, of, split);
    const own = of === null ? undefined : acceptedFieldOf(declaration, `${of}:${field}`);
    const went = own === undefined ? [] : placesOf(own);
    const told = own?.fromLedger === true;
    if (from.length === 0) {
      const accepted = into === undefined ? undefined : acceptedFieldOf(declaration, into);
      const clear =
        of !== null &&
        accepted !== undefined &&
        placesOf(accepted).some(({ fromLedger }) => fromLedger === true)
          ? clearWasIn(declaration, of, field, { namedAs, leftInClear }, record)
          : undefined;
      const hasMoved = accepted?.before !== undefined || (accepted?.categories.length ?? 0) > 1;
      return {
        ...taken,
        ...(clear === undefined || !(hasMoved || isTakenOver(declaration, into, namedAs?.()))
          ? {}
          : {
              wentBy: clear.clearWas,
              wasMarked: (there: string, asked: string) =>
                Object.values(declaration?.fields ?? {}).some((one) =>
                  placesOf(one)
                    .findLast(({ acceptedAt }) => acceptedAt <= asked)
                    ?.categories.includes(there),
                ),
            }),
        ...(clear === undefined || !hasMoved
          ? {}
          : {
              ...clear,
              clearNow: () =>
                clear.clearNow().filter((there) => accepted?.categories.includes(there)),
              waits: (there: string) =>
                accepted?.unanswered === true || accepted?.categories.includes(there) === true,
            }),
        from,
        acceptedAt: null,
        ...(told ? { fromLedger: true } : {}),
      };
    }
    const merged =
      of !== null && stored !== undefined && joined(declaration, of, field, stored, record);
    const mergedAt = started === undefined ? null : new Date(started).toISOString();
    return {
      ...taken,
      // No move the database accepted tells what a merge ended.
      ...(merged ? {} : { record: record.id }),
      ...(of === null || (split !== undefined && stored === undefined)
        ? {}
        : {
            field: `${of}:${field}`,
            made: (there: string, person: string, moves: EndedTold) =>
              databaseMoves({
                declaration,
                field: acceptedFieldOf(declaration, `${of}:${field}`),
                from: there,
                record,
                person,
                told: moves,
              }),
          }),
      from,
      acceptedAt:
        of === null
          ? null
          : merged
            ? mergedAt
            : fieldAcceptedAt(declaration, `${of}:${field}`, category),
      ...(told ? { fromLedger: true } : {}),
      ...(rule === undefined ? {} : { rule }),
      ruleOf: rulesOver(declaration),
      ...(was === undefined
        ? {}
        : { was, sealedIn, wentAt: went.map(({ acceptedAt }) => acceptedAt) }),
    };
  };

// The moves that wait.
const waitingIn = new WeakMap<object, Promise<ReadonlySet<string>>>();

const waitingOf = (
  transaction: Pick<StorageTransaction, "acceptedDeclaration">,
  categories: PersonalCategories | null,
): Promise<ReadonlySet<string>> => {
  if (categories === null) return Promise.resolve(new Set());
  const known = waitingIn.get(transaction);
  if (known !== undefined) return known;
  const read = declarationOf(transaction).then((declaration) =>
    waitingMovesOf(declaration, categories),
  );
  waitingIn.set(transaction, read);
  return read;
};

export const createHoldingOpen: CreateHoldingOpenFunction = ({
  transaction,
  categories,
  open,
  owner,
}) => {
  let held = false;
  const elsewhere = async (field: string | undefined, into: string): Promise<boolean> => {
    const of = field === undefined || categories === null ? null : owner();
    if (of === null) return false;
    const accepted = acceptedFieldOf(await declarationOf(transaction), `${of}:${field}`);
    return accepted !== undefined && markedIn(accepted) !== into;
  };
  return {
    open: async (sealed, at, into, field) => {
      const opened = await open(sealed, at);
      const from = categoryOf(sealed);
      if (opened === null || into === undefined || from === into) return opened;
      if (
        !(await waitingOf(transaction, categories)).has(JSON.stringify([from, into])) &&
        !(await elsewhere(field, into))
      ) {
        return opened;
      }
      held = true;
      return null;
    },
    held: () => held,
  };
};

// The move of a value the database has yet to accept.
export interface WaitingMove {
  readonly from: string;
  readonly into: string;
}

export interface HeldKeyOfFunction {
  (
    keys: Pick<PersonalKeyStore, "predecessors">,
    person: string,
    held: readonly HeldPersonalKey[],
  ): Promise<(fingerprint: string) => HeldPersonalKey | undefined>;
}

// The key a person holds by its fingerprint, or by that of one it took the place of: where a value
// was goes by the keys of then, and a rotation of the tenant's key replaces them one at a time. Read
// only where some key says where its values were.
export const heldKeyOf: HeldKeyOfFunction = async (keys, person, held) => {
  const known = new Map(held.map((key) => [key.key.fingerprint, key]));
  if (held.some(({ origins = [] }) => origins.length > 0)) {
    for (const key of held) {
      for (const former of await keys.predecessors(person, [key.key.fingerprint])) {
        known.set(former, key);
      }
    }
  }
  return (fingerprint) => known.get(fingerprint);
};

export interface WaitsBehindFunction {
  (args: {
    readonly declaration: AcceptedDeclaration | null;
    // The id of the field, and when what holds the value was written.
    readonly id: string;
    readonly written: string;
    readonly value: SealedValue;
    readonly keyOf: (fingerprint: string) => HeldPersonalKey | undefined;
  }): string | undefined;
}

// Where the law keeps the value for the field alone, though a forgetting put it where another field
// it gives is: the field goes there too, by a move that waits. `undefined` where it waits nowhere.
export const waitsBehind: WaitsBehindFunction = ({ declaration, id, written, value, keyOf }) => {
  const accepted = acceptedFieldOf(declaration, id);
  const waiting = accepted?.categories.slice(0, -1) ?? [];
  const there = categoryOf(value);
  if (accepted === undefined || waiting.length === 0) return undefined;
  if (written > accepted.acceptedAt) return undefined;
  const owner = id.slice(0, id.lastIndexOf(":") + 1);
  const taken = (keyOf(value.$personal.key)?.origins ?? []).filter(
    ({ category, field }) => category === there && field.startsWith(owner),
  );
  if (taken.some(({ field }) => field === id)) return undefined;
  // The key may hold others too, which were never where this one was.
  const was = categoriesSealedIn(value);
  return taken
    .flatMap(({ from }) => from.map((key) => (key === null ? undefined : keyOf(key))))
    .find(
      (key) =>
        key?.retainedSince != null && waiting.includes(key.category) && was.includes(key.category),
    )?.category;
};

export interface WaitsBehindInFunction {
  (
    transaction: Pick<StorageTransaction, "acceptedDeclaration" | "personalKeys">,
    held: {
      // What holds the fields, `null` for nothing marked, and when it was written.
      readonly owner: string | null;
      readonly written: string;
      readonly holder: unknown;
      // Each with the names of what gives it there, any where they are left out.
      readonly sealing: readonly Pick<FieldToSeal, "field" | "stored" | "heldAs">[];
    },
  ): Promise<WaitingMove | null>;
}

// The first move that waits of a field whose value a forgetting put elsewhere, for another field it
// gives, `null` for none: rewriting what holds it in its current shape would make that move.
export const waitsBehindIn: WaitsBehindInFunction = async (
  transaction,
  { owner, written, holder, sealing },
) => {
  if (owner === null || !isRecord(holder)) return null;
  const declaration = await declarationOf(transaction);
  for (const { field, stored = Object.keys(holder), heldAs = stored } of sealing) {
    const id = `${owner}:${field}`;
    const categories = acceptedFieldOf(declaration, id)?.categories ?? [];
    if (categories.length < 2) continue;
    for (const value of heldAs.map((name) => holder[name]).filter(isSealed)) {
      const { person } = value.$personal;
      const { personalKeys } = transaction;
      const keyOf = await heldKeyOf(personalKeys, person, await personalKeys.list(person));
      const from = waitsBehind({ declaration, id, written, value, keyOf });
      if (from !== undefined) return { from, into: categories.at(-1) as string };
    }
  }
  return null;
};

export interface RewriteWaitsForFunction {
  (
    transaction: Pick<StorageTransaction, "acceptedDeclaration">,
    categories: PersonalCategories | null,
    stored: unknown,
    into: readonly string[],
  ): Promise<WaitingMove | null>;
}

// The first move that waits of those that rewriting a payload stored in an older shape in its
// current one, sealing in `into`, would make, `null` for none: its fields may have been renamed
// since, so any value of it counts.
export const rewriteWaitsFor: RewriteWaitsForFunction = async (
  transaction,
  categories,
  stored,
  into,
) => {
  if (!isRecord(stored)) return null;
  const pairs = await waitingOf(transaction, categories);
  for (const value of Object.values(stored)) {
    if (!isSealed(value)) continue;
    const from = categoryOf(value);
    const waiting = into.find((category) => pairs.has(JSON.stringify([from, category])));
    if (waiting !== undefined) return { from, into: waiting };
  }
  return null;
};

export interface MovesElsewhereFunction {
  (
    transaction: Accepting,
    owner: string | null,
    payload: unknown,
    sealing: readonly FieldToSeal[],
  ): Promise<boolean>;
}

// Whether rewriting a payload would move a value to another category than the database has its
// field in, as once newer code runs beside, whose own walk moves it.
export const movesElsewhere: MovesElsewhereFunction = async (
  transaction,
  owner,
  payload,
  sealing,
) => {
  if (owner === null || !isRecord(payload)) return false;
  const declaration = await declarationOf(transaction);
  return sealing.some(({ field, category, stored = [] }) => {
    const accepted = acceptedFieldOf(declaration, `${owner}:${field}`);
    return (
      accepted !== undefined &&
      markedIn(accepted) !== category &&
      stored.some((name) => {
        const value = payload[name];
        return isSealed(value) && categoryOf(value) !== category;
      })
    );
  });
};

export interface HeldAtFunction {
  (transaction: Pick<StorageTransaction, "acceptedDeclaration">): Promise<number>;
}

export const heldAt: HeldAtFunction = async (transaction) =>
  latestOf(await transaction.acceptedDeclaration.get());
