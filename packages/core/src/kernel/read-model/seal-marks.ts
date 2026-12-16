import type { Checkpoint, CheckpointStore } from "../../adapter/storage/checkpoint-store.ts";

// Per event type as stored, the mark of the last seal for good of what an event of it held: what
// tells a table filled after that seal from one filled before it, or by another copy of the stream.
export interface Seals extends ReadonlyMap<string, number> {}

export interface FreshMarkFunction {
  (): number;
}

// Random rather than counted: the stream back at a copy counts again from there, and its next
// seals would take the marks of those made after the copy.
export const freshMark: FreshMarkFunction = () => {
  const [high = 0, low = 0] = crypto.getRandomValues(new Uint32Array(2));
  return (high % 2 ** 20) * 2 ** 32 + low + 1;
};

export interface SealsUnderFunction {
  (rows: readonly Checkpoint[], prefix: string): Seals;
}

// The rows under `prefix`, per what follows it.
export const sealsUnder: SealsUnderFunction = (rows, prefix) =>
  new Map(
    rows.flatMap(({ subscriber, position }) =>
      subscriber.startsWith(prefix) && position !== 0
        ? [[subscriber.slice(prefix.length), position] as const]
        : [],
    ),
  );

export interface SealRowsFunction {
  (prefix: string, seals: Seals, held: Seals): Readonly<Record<string, number>>;
}

// The rows that leave `seals` under `prefix` where `held` was: 0, which reads as none, for a type
// held and not sealed.
export const sealRows: SealRowsFunction = (prefix, seals, held) =>
  Object.fromEntries(
    [...new Set([...held.keys(), ...seals.keys()])].map((type) => [
      `${prefix}${type}`,
      seals.get(type) ?? 0,
    ]),
  );

export interface SetSealsFunction {
  (checkpoints: Pick<CheckpointStore, "list" | "set">, prefix: string, seals: Seals): Promise<void>;
}

export const setSeals: SetSealsFunction = async (checkpoints, prefix, seals) => {
  const held = sealsUnder(await checkpoints.list(), prefix);
  for (const [row, mark] of Object.entries(sealRows(prefix, seals, held))) {
    await checkpoints.set(row, mark);
  }
};
