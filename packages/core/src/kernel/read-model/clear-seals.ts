import type { Checkpoint, CheckpointStore } from "../../adapter/storage/checkpoint-store.ts";
import { freshMark, type Seals, sealsUnder } from "./seal-marks.ts";

// Rows of the stream's checkpoints, per type as stored. A value an event held in the clear is told,
// where a projection copied it into someone else's row, as that row's person's: once the event is
// sealed, a table filled before does not say whom the copy is of. So each such seal leaves its mark,
// and how far the stream went then.
const SEALED_CLEAR_PREFIX = "read-models:sealed-clear:";
const SEALED_CLEAR_AT_PREFIX = "read-models:sealed-clear-at:";
// The furthest it went at any, as seals of two walks may commit in another order.
const SEALED_CLEAR_THROUGH_PREFIX = "read-models:sealed-clear-through:";
// How far the stream went at the last such seal a forgetting came after, before the next one.
const FORGOTTEN_SINCE_PREFIX = "read-models:forgotten-since:";
// The mark of the last such seal of what a forgetting before it kept, under an exemption.
const SEALED_KEPT_PREFIX = "read-models:sealed-kept:";
const LAST_FORGOTTEN = "read-models:last-forgotten";

export interface NoteForgottenFunction {
  // In the transaction that forgets, with the position of its event.
  (checkpoints: Pick<CheckpointStore, "set">, position: number): Promise<void>;
}

export const noteForgotten: NoteForgottenFunction = (checkpoints, position) =>
  checkpoints.set(LAST_FORGOTTEN, position);

export interface RecordClearSealedArgs {
  // The stream's, in the transaction that seals the values.
  readonly checkpoints: Pick<CheckpointStore, "get" | "set">;
  // As the events are stored.
  readonly types: readonly string[];
  // The last event of the stream, read no later than that transaction: a forgetting after it may
  // have missed a copy.
  readonly head: number;
  // Those of which it sealed a value of someone already forgotten, kept under an exemption.
  readonly kept?: ReadonlySet<string>;
}

export interface RecordClearSealedFunction {
  // The mark drawn.
  (args: RecordClearSealedArgs): Promise<number>;
}

export const recordClearSealed: RecordClearSealedFunction = async ({
  checkpoints,
  types,
  head,
  kept,
}) => {
  const mark = freshMark();
  const forgotten = await checkpoints.get(LAST_FORGOTTEN);
  for (const type of types) {
    const before = await checkpoints.get(`${SEALED_CLEAR_AT_PREFIX}${type}`);
    if (before !== 0 && forgotten > before) {
      await checkpoints.set(`${FORGOTTEN_SINCE_PREFIX}${type}`, before);
    }
    await checkpoints.set(`${SEALED_CLEAR_AT_PREFIX}${type}`, head);
    const through = `${SEALED_CLEAR_THROUGH_PREFIX}${type}`;
    await checkpoints.set(through, Math.max(await checkpoints.get(through), head));
    await checkpoints.set(`${SEALED_CLEAR_PREFIX}${type}`, mark);
    if (kept?.has(type)) await checkpoints.set(`${SEALED_KEPT_PREFIX}${type}`, mark);
  }
  return mark;
};

export interface ClearSealed {
  readonly marks: Seals;
  // Those of the seals of what a forgetting kept alone.
  readonly kept: Seals;
  // How far into the stream the seals of the type may have reached.
  through(type: string): number;
  // Whether someone was forgotten after a seal of the type that a table which started to fill with
  // the stream at `from` was filled before.
  forgottenSince(type: string, from: number): boolean;
}

export interface ClearSealedInFunction {
  (rows: readonly Checkpoint[]): ClearSealed;
}

export const clearSealedIn: ClearSealedInFunction = (rows) => {
  const heads = sealsUnder(rows, SEALED_CLEAR_AT_PREFIX);
  const furthest = sealsUnder(rows, SEALED_CLEAR_THROUGH_PREFIX);
  const since = sealsUnder(rows, FORGOTTEN_SINCE_PREFIX);
  const forgotten = rows.find(({ subscriber }) => subscriber === LAST_FORGOTTEN)?.position ?? 0;
  const at = (type: string): number => heads.get(type) ?? 0;
  return {
    marks: sealsUnder(rows, SEALED_CLEAR_PREFIX),
    kept: sealsUnder(rows, SEALED_KEPT_PREFIX),
    through: (type) => furthest.get(type) ?? 0,
    forgottenSince: (type, from) => {
      const earlier = since.get(type);
      return forgotten > at(type) || (earlier !== undefined && earlier >= from);
    },
  };
};

// What tells the seals of values in the clear, and those of what a forgetting kept among them, from
// those for good among those a table was filled after.
const CLEAR = "clear:";
const KEPT = "kept:";

export interface TableSealsFunction {
  (forGood: Seals, clear: Pick<ClearSealed, "marks" | "kept">): Seals;
}

const under = (prefix: string, seals: Seals) =>
  [...seals].map(([type, mark]) => [`${prefix}${type}`, mark] as const);

// Those of every kind the stream holds, as a table keeps the ones it was filled after.
export const tableSeals: TableSealsFunction = (forGood, { marks, kept }) =>
  new Map([...forGood, ...under(CLEAR, marks), ...under(KEPT, kept)]);

export interface SealsOfTableFunction {
  (seals: Seals): { readonly forGood: Seals; readonly clear: Seals; readonly kept: Seals };
}

export const sealsOfTable: SealsOfTableFunction = (seals) => {
  const of = (prefix: string): Seals =>
    new Map(
      [...seals].flatMap(([type, mark]) =>
        type.startsWith(prefix) ? [[type.slice(prefix.length), mark] as const] : [],
      ),
    );
  return {
    forGood: new Map(
      [...seals].filter(([type]) => !type.startsWith(CLEAR) && !type.startsWith(KEPT)),
    ),
    clear: of(CLEAR),
    kept: of(KEPT),
  };
};
