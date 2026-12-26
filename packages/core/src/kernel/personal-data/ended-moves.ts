import { v5 as uuidV5 } from "uuid";
import { codePointOrder } from "../../adapter/sql/order.ts";
import type { EndedMove } from "../../adapter/storage/ended-moves.ts";
import type { HeldPersonalKey } from "../../adapter/storage/personal-key-store.ts";

const NAMESPACE = "8f0c6a52-6c0e-4d0f-9a44-0b7d5f1d2c3e";

// A scheduled command and the dead letter of one share what it was scheduled under, which an app
// may write: hashed, the ledger holds nothing of it.
export const endedCommandId = (dedupeKey: string): string => uuidV5(dedupeKey, NAMESPACE);

// The entry that tells what another does not: one id however often it is recorded, as when the
// commit that follows it fails each time.
export const untoldEntryId = (eventId: string, untold: readonly EndedMove[]): string =>
  uuidV5(JSON.stringify([eventId, untold]), NAMESPACE);

const moveOf = ({ acceptedAt, category }: EndedMove): string =>
  JSON.stringify([acceptedAt, category]);

export interface MergedEndedFunction {
  (moves: readonly EndedMove[]): readonly EndedMove[];
}

// Each move once, earliest first, with every record named for it.
export const mergedEnded: MergedEndedFunction = (moves) => {
  const merged = new Map<string, { readonly move: EndedMove; readonly records: Set<string> }>();
  for (const move of moves) {
    const id = moveOf(move);
    const { records } = merged.get(id) ?? { records: new Set<string>() };
    for (const record of move.records) records.add(record);
    merged.set(id, { move, records });
  }
  return [...merged.values()]
    .map(({ move: { acceptedAt, category }, records }) => ({
      acceptedAt,
      category,
      records: [...records].sort(codePointOrder),
    }))
    .sort(
      (a, b) =>
        codePointOrder(a.acceptedAt, b.acceptedAt) || codePointOrder(a.category, b.category),
    );
};

export interface EndedUnderFunction {
  (keys: readonly Pick<HeldPersonalKey, "endedMoves">[]): readonly EndedMove[];
}

// What moves ended under the keys, as an entry of the forgetting that takes them names it.
export const endedUnder: EndedUnderFunction = (keys) =>
  mergedEnded(keys.flatMap(({ endedMoves = [] }) => endedMoves));

export interface UntoldEndedFunction {
  (
    keys: readonly Pick<HeldPersonalKey, "endedMoves">[],
    told: readonly EndedMove[] | undefined,
  ): readonly EndedMove[];
}

// Of what moves ended under the keys, what is not among `told`.
export const untoldEnded: UntoldEndedFunction = (keys, told = []) => {
  const known = new Map(mergedEnded(told).map((move) => [moveOf(move), new Set(move.records)]));
  return endedUnder(keys).flatMap((move) => {
    const records = move.records.filter((record) => !known.get(moveOf(move))?.has(record));
    return records.length === 0 ? [] : [{ ...move, records }];
  });
};
