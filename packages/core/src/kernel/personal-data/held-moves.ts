import type { StorageTransaction } from "../../adapter/adapter.ts";
import type { AcceptedDeclaration } from "../../adapter/storage/accepted-declaration-store.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import type { StoredCommand } from "../command/stored-commands.ts";
import { isRecord } from "../shared/merge-fields.ts";
import {
  acceptedFieldOf,
  acceptedOf,
  categoryAt,
  fieldAcceptedAt,
  waitingMovesOf,
} from "./accepted-declaration.ts";
import type { PersonalCategories } from "./categories.ts";
import { categoryOf, isSealed } from "./crypto.ts";
import { latestOf } from "./declaration-ledger.ts";
import { STORED_AT } from "./field-categories.ts";
import { markedIn, placesOf, renamedThrough } from "./field-moves.ts";
import type { HeldRecord } from "./held-records.ts";
import type { FieldToSeal, OpenSealedFunction, SealedBefore } from "./resealing.ts";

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

// When and where the record that holds the values was written.
export type WrittenAt = Pick<HeldRecord, "timestamp" | "position" | "schemaVersion">;

export const writtenAt = ({ timestamp, position, metadata }: StoredEvent): WrittenAt => ({
  timestamp,
  position,
  schemaVersion: metadata.schemaVersion,
});

// A command's, which a walk goes through past every event.
export const storedAt = ({
  timestamp,
  schemaVersion,
}: Pick<StoredCommand, "timestamp" | "schemaVersion">): WrittenAt => ({
  timestamp,
  position: STORED_AT,
  schemaVersion,
});

export interface SealedBeforeInFunction {
  (
    transaction: Accepting,
    owner: () => string | null,
    at?: WrittenAt,
  ): (sealing: FieldToSeal) => Promise<SealedBefore | undefined>;
}

// Where a value was at `asked`, by the names it went by: where the first was, and from then on where
// each move took it, but where it waited. A name that only counts as where every one the code dropped
// with it was says nothing: it was then in `from`, that of its key, since the first place that had
// it. `undefined` where nothing tells, as past a move that waits from elsewhere alone.
const wasIn = (
  declaration: AcceptedDeclaration | null,
  owner: string,
  { names, written }: NonNullable<FieldToSeal["split"]>,
): SealedBefore["was"] => {
  const through = renamedThrough(
    names.map((name) => acceptedFieldOf(declaration, `${owner}:${name}`)),
    written,
  );
  if (through === null) return undefined;
  const all = placesOf(through);
  const shared = all.some(({ renamed }) => renamed !== undefined && written < renamed);
  return (from, asked) => {
    const places = all.filter(({ acceptedAt }) => acceptedAt <= asked);
    const first = shared
      ? places.findIndex(({ categories }) => categories.includes(from))
      : Math.max(
          places.findLastIndex(({ acceptedAt }) => acceptedAt <= written),
          0,
        );
    const origin = places[first];
    const category = places
      .slice(first + 1)
      .reduce<string | undefined>(
        (there, { categories }) =>
          there === undefined || categories.includes(there)
            ? there
            : categories.length === 1
              ? categories[0]
              : undefined,
        origin && (origin.categories.includes(from) ? from : markedIn(origin)),
      );
    if (category === undefined) return undefined;
    const rule = acceptedOf(declaration, category);
    return { category, ...(rule === undefined ? {} : { rule }) };
  };
};

// What each value to seal again was sealed under, `undefined` for one written in the clear, with
// when the database accepted its field where the code marks it, `null` while it is accepted
// elsewhere, as by newer code running beside, and what of that category: by the id the fields of
// its event, command or process share, as `eventOwner` gives it.
export const sealedBeforeIn: SealedBeforeInFunction =
  (transaction, owner, at) =>
  async ({ field, category, from, split }) => {
    if (from.length === 0) return undefined;
    const of = owner();
    const declaration = await declarationOf(transaction);
    const rule = acceptedOf(declaration, category);
    const was = of === null || split === undefined ? undefined : wasIn(declaration, of, split);
    const acceptedAt =
      of === null ? null : fieldAcceptedAt(declaration, `${of}:${field}`, category);
    const accepted = of === null ? undefined : acceptedFieldOf(declaration, `${of}:${field}`);
    // Only in a copy whose start found walks of the database it missed: anywhere else the key tells.
    // By the walks alone, as what a forgetting reached where the field was then is no matter here. A
    // key of a category the field never was in holds what another field gave it, as an upcast does.
    const had: SealedBefore["had"] =
      at === undefined ||
      acceptedAt === null ||
      accepted?.before === undefined ||
      accepted.brought === undefined
        ? undefined
        : (key) =>
            !placesOf(accepted).some(({ categories }) => categories.includes(key))
              ? undefined
              : categoryAt({
                  field: accepted,
                  from: key,
                  written: at.timestamp,
                  position: at.position,
                  schemaVersion: at.schemaVersion,
                  asked: new Date(Date.parse(acceptedAt) - 1).toISOString(),
                  reached: () => false,
                });
    return {
      from,
      acceptedAt,
      ...(rule === undefined ? {} : { rule }),
      ruleOf: (name) => acceptedOf(declaration, name),
      ...(had === undefined ? {} : { had }),
      ...(was === undefined ? {} : { was }),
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
    open: async (sealed, into, field) => {
      const opened = await open(sealed);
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

export interface HeldAtFunction {
  (transaction: Pick<StorageTransaction, "acceptedDeclaration">): Promise<number>;
}

export const heldAt: HeldAtFunction = async (transaction) =>
  latestOf(await transaction.acceptedDeclaration.get());
