import type { StorageTransaction } from "../../adapter/adapter.ts";
import { isRecord } from "../shared/merge-fields.ts";
import { categoryOf, isSealed } from "./crypto.ts";
import { latestOf } from "./declaration-ledger.ts";
import type { OpenSealedFunction } from "./resealing.ts";

// Values a reseal left where they are, as their move waits: `position`, the first event that holds
// one, `Infinity` when only a stored command or a dead letter does; `at`, when the declaration that
// kept them there was accepted last, in milliseconds.
export interface HeldMoves {
  readonly position: number;
  readonly at: number;
}

export interface AddHeldFunction {
  (one: HeldMoves | null, other: HeldMoves | null): HeldMoves | null;
}

export const addHeld: AddHeldFunction = (one, other) =>
  one === null || other === null
    ? (one ?? other)
    : { position: Math.min(one.position, other.position), at: Math.min(one.at, other.at) };

// Opens what a reseal moves to another category, but for a value whose move the database has yet
// to accept: it stays sealed where it is, and `held` tells.
export interface HoldingOpen {
  readonly open: OpenSealedFunction;
  held(): boolean;
}

export interface HoldingOpenArgs {
  readonly transaction: Pick<StorageTransaction, "acceptedDeclaration">;
  readonly open: OpenSealedFunction;
}

export interface CreateHoldingOpenFunction {
  (args: HoldingOpenArgs): HoldingOpen;
}

// Each pair of categories some field's values may be in, as the database accepted it: read once a
// transaction, whose reseals of one person all ask.
const pairsIn = new WeakMap<object, Promise<ReadonlySet<string>>>();

const pairsOf = (
  transaction: Pick<StorageTransaction, "acceptedDeclaration">,
): Promise<ReadonlySet<string>> => {
  const known = pairsIn.get(transaction);
  if (known !== undefined) return known;
  const read = transaction.acceptedDeclaration
    .get()
    .then(
      (declaration) =>
        new Set(
          Object.values(declaration?.fields ?? {}).flatMap(({ categories }) =>
            categories.flatMap((one) => categories.map((other) => JSON.stringify([one, other]))),
          ),
        ),
    );
  pairsIn.set(transaction, read);
  return read;
};

export const createHoldingOpen: CreateHoldingOpenFunction = ({ transaction, open }) => {
  let held = false;
  return {
    open: async (sealed, into) => {
      const opened = await open(sealed);
      const from = categoryOf(sealed);
      if (opened === null || into === undefined || from === into) return opened;
      if (!(await pairsOf(transaction)).has(JSON.stringify([from, into]))) return opened;
      held = true;
      return null;
    },
    held: () => held,
  };
};

export interface HoldsRewriteFunction {
  (
    transaction: Pick<StorageTransaction, "acceptedDeclaration">,
    stored: unknown,
    into: readonly string[],
  ): Promise<boolean>;
}

// Whether a payload stored in an older shape holds a value that rewriting it in its current one,
// sealing in `into`, would move where the database has yet to accept: its fields may have been
// renamed since, so any value of it counts.
export const holdsRewrite: HoldsRewriteFunction = async (transaction, stored, into) => {
  if (!isRecord(stored)) return false;
  const pairs = await pairsOf(transaction);
  return Object.values(stored).some(
    (value) =>
      isSealed(value) &&
      into.some(
        (category) =>
          category !== categoryOf(value) &&
          pairs.has(JSON.stringify([categoryOf(value), category])),
      ),
  );
};

export interface HeldAtFunction {
  (transaction: Pick<StorageTransaction, "acceptedDeclaration">): Promise<number>;
}

export const heldAt: HeldAtFunction = async (transaction) =>
  latestOf(await transaction.acceptedDeclaration.get());
