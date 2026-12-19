import type { Storage, StorageTransaction } from "../../adapter/adapter.ts";
import type { AcceptedDeclaration } from "../../adapter/storage/accepted-declaration-store.ts";
import type { HeldPersonalKey } from "../../adapter/storage/personal-key-store.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { isRetiredType } from "../aggregate/build-aggregates.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import type { ProcessesRuntime } from "../process/build-processes.ts";
import { processOfStream } from "../process/lifecycle.ts";
import { recordSealedForGood } from "../read-model/settled-scrubs.ts";
import { isRecord } from "../shared/merge-fields.ts";
import { acceptedFieldOf, fieldPlace, markedIn } from "./accepted-declaration.ts";
import { walkAgain, walkedThrough } from "./backfill.ts";
import type { PersonalCategories } from "./categories.ts";
import { categoryOf, isSealed, type SealedValue, seal } from "./crypto.ts";
import { eventOwner } from "./field-categories.ts";
import { sealedBeforeIn } from "./held-moves.ts";
import { fieldCategory } from "./marks.ts";
import { lifecycleStateOf } from "./process-state.ts";
import { createResealKeys } from "./resealing.ts";
import type { PersonalKeyWrapping } from "./wrapped-keys.ts";

/**
 * Puts a person's values where their fields were accepted to be when a forgetting was asked for,
 * before it runs. A forgetting destroys keys, and until the walk moves a value it is under the key
 * of the category its field left: forgetting that category would take it along, and forgetting the
 * one it moved to would miss it.
 */
export interface ValuePlacing {
  /**
   * Before a forgetting asked for now is written down, so it names the keys the values moved to.
   */
  now(personId: string): Promise<void>;
  /**
   * Unwraps the person's keys, so the transaction `asOf` runs in waits for no remote key service.
   */
  unwrap(personId: string): Promise<void>;
  /**
   * In the transaction that applies again a forgetting asked for at `asked`. Resolves to the keys of the values that
   * were where a moved field was then, which the forgetting reached under keys a copy restored
   * from before the move never had, and so names no other way.
   */
  asOf(
    transaction: StorageTransaction,
    personId: string,
    asked: string,
  ): Promise<readonly string[]>;
  readonly reaches: ReachesFunction;
}

type PlacedStores = Pick<StorageTransaction, "acceptedDeclaration" | "eventStore" | "personalKeys">;

export interface ReachesFunction {
  (
    stores: PlacedStores,
    personId: string,
    asked: string,
    covers: (key: HeldPersonalKey) => boolean,
  ): Promise<boolean>;
}

interface PlacedValue {
  readonly field: string;
  readonly value: SealedValue;
  // Where it belongs, its own category when it is there already.
  readonly into: string;
  // Whether that is where the code marks the field.
  readonly own: boolean;
}

interface PlacedEvent {
  readonly owner: string;
  readonly values: readonly PlacedValue[];
  written(sealed: Readonly<Record<string, unknown>>): unknown;
}

export interface PlacedValuesArgs {
  readonly categories: PersonalCategories;
  readonly aggregates: AggregatesRuntime;
  readonly processes: Pick<ProcessesRuntime, "byName">;
}

// The person's values an event holds of fields that moved, and where each belongs: where its field
// was at `asked` for what was written by then, and where it is now for the rest. An event in an
// older shape is read by the names its fields have now.
const placedIn = (
  { categories, aggregates, processes }: PlacedValuesArgs,
  declaration: AcceptedDeclaration | null,
  person: string,
  event: StoredEvent,
  asked: string | undefined,
): PlacedEvent | null => {
  const owner = eventOwner({ aggregates, processes }, event);
  if (owner === null || isRetiredType(aggregates, event.aggregateType, event.type)) return null;
  const process = processOfStream(event.aggregateType);
  const marks =
    process === null
      ? aggregates.byName[event.aggregateType]?.eventsByType[event.type]?.personal
      : processes.byName[process]?.personal;
  const held = process === null ? event.payload : lifecycleStateOf(event.payload);
  if (marks === undefined || marks === null || !isRecord(held)) return null;
  const at = asked !== undefined && event.timestamp <= asked ? asked : undefined;
  const values = marks.fields.flatMap((field) => {
    const value = held[field];
    const accepted = acceptedFieldOf(declaration, `${owner}:${field}`);
    if (accepted?.before === undefined) return [];
    if (!isSealed(value) || value.$personal.person !== person) return [];
    const marked = fieldCategory(marks, field);
    const place = fieldPlace(accepted, at);
    const then = at === undefined ? marked : markedIn(place);
    const from = categoryOf(value);
    const into = place.categories.includes(from)
      ? from
      : // A category the code no longer declares is no place to seal in.
        then !== undefined && categories.of(then) !== undefined
        ? then
        : marked;
    return [{ field, value, into, own: into === marked }];
  });
  if (values.length === 0) return null;
  return {
    owner,
    values,
    written: (sealed) =>
      process === null
        ? { ...held, ...sealed }
        : { ...(event.payload as object), state: { ...held, ...sealed } },
  };
};

const hasMoved = (declaration: AcceptedDeclaration | null): boolean =>
  Object.values(declaration?.fields ?? {}).some(({ before }) => before !== undefined);

export interface CreateReachesFunction {
  (args: PlacedValuesArgs & { readonly batchSize: number }): ReachesFunction;
}

// Whether a forgetting asked for at `asked` reached a value the person still holds, by where the
// value's field was then, `covers` telling whether it reached a key of that category.
export const createReaches: CreateReachesFunction =
  ({ batchSize, ...declared }) =>
  async (stores, person, asked, covers) => {
    const declaration = await stores.acceptedDeclaration.get();
    if (!hasMoved(declaration)) return false;
    const held = new Map(
      (await stores.personalKeys.list(person)).map((key) => [key.key.fingerprint, key]),
    );
    for (let after = 0; held.size > 0; ) {
      const events = await stores.eventStore.readByPerson({
        person,
        afterPosition: after,
        limit: batchSize,
      });
      for (const event of events) {
        if (event.timestamp > asked) continue;
        const placed = placedIn(declared, declaration, person, event, asked);
        for (const { value, into } of placed?.values ?? []) {
          const key = held.get(value.$personal.key);
          if (key !== undefined && covers({ ...key, category: into })) return true;
        }
      }
      const last = events[batchSize - 1];
      if (last === undefined) return false;
      after = last.position;
    }
    return false;
  };

export interface CreateValuePlacingArgs extends PlacedValuesArgs {
  // The store as written.
  readonly storage: Pick<
    Storage,
    "transact" | "acceptedDeclaration" | "personalKeys" | "checkpointStore"
  >;
  readonly wrapping: PersonalKeyWrapping;
  // The fingerprint of what the backfill walks for.
  readonly marks: string;
  readonly batchSize: number;
  // Told once a transaction sealed values for good, as the backfill tells it.
  readonly sealedForGood: () => void;
}

export interface CreateValuePlacingFunction {
  (args: CreateValuePlacingArgs): ValuePlacing;
}

export const createValuePlacing: CreateValuePlacingFunction = ({
  storage,
  wrapping,
  marks,
  batchSize,
  sealedForGood,
  ...declared
}) => {
  // One page of the person's events, resolving to where the next starts, `null` past the last,
  // and to the keys of what was written by `asked` and is now where its field was then.
  const place = async (
    transaction: StorageTransaction,
    person: string,
    after: number,
    asked?: string,
  ): Promise<{ readonly next: number | null; readonly named: readonly string[] }> => {
    const events = await transaction.eventStore.readByPerson({
      person,
      afterPosition: after,
      limit: batchSize,
    });
    const declaration = await transaction.acceptedDeclaration.get();
    const keys = createResealKeys({ transaction, keys: wrapping.over(transaction.personalKeys) });
    const named = new Set<string>();
    const discarded = new Set<string>();
    let away = Number.POSITIVE_INFINITY;
    for (const event of events) {
      const placed = placedIn(declared, declaration, person, event, asked);
      if (placed === null) continue;
      const before = sealedBeforeIn(transaction, () => placed.owner);
      const then = asked !== undefined && event.timestamp <= asked;
      const sealed: Record<string, unknown> = {};
      for (const { field, value, into, own } of placed.values) {
        if (into === categoryOf(value)) {
          if (then) named.add(value.$personal.key);
          continue;
        }
        const opened = await keys.open(value);
        if (opened === null) continue;
        const from = [value.$personal.key];
        const chosen = await keys.event(
          person,
          into,
          event.position,
          own ? await before({ field, category: into, from }) : { from, acceptedAt: null },
        );
        sealed[field] = await seal({
          key: chosen.key,
          person,
          category: into,
          value: opened.value,
        });
        if (then) named.add(chosen.key.fingerprint);
        if (chosen.discarded) discarded.add(`${event.aggregateType}.${event.type}`);
        if (!own) away = Math.min(away, event.position);
      }
      if (Object.keys(sealed).length === 0) continue;
      await transaction.eventStore.reseal([
        { position: event.position, payload: placed.written(sealed), person: event.person },
      ]);
      // It holds the value under the key it left.
      const { aggregateType, aggregateId } = event;
      if ((declared.aggregates.byName[aggregateType]?.snapshot ?? null) !== null) {
        await transaction.snapshotStore.remove({ aggregateType, aggregateId });
      }
    }
    if (discarded.size > 0) {
      await recordSealedForGood({
        checkpoints: transaction.checkpointStore,
        types: [...discarded],
      });
      sealedForGood();
    }
    // The walk brings to where the field is now what was put where it was then.
    if (away !== Number.POSITIVE_INFINITY) {
      await walkAgain(transaction.checkpointStore, marks, away);
    }
    return { next: events[batchSize - 1]?.position ?? null, named: [...named] };
  };

  const unwrap = async (person: string): Promise<void> => {
    if (!hasMoved(await storage.acceptedDeclaration.get())) return;
    await wrapping.over(storage.personalKeys).heldAll(person);
  };

  return {
    reaches: createReaches({ ...declared, batchSize }),
    now: async (person) => {
      if (!hasMoved(await storage.acceptedDeclaration.get())) return;
      await unwrap(person);
      // What the walk went past is where its field is.
      let after: number | null = walkedThrough(await storage.checkpointStore.list(), marks);
      while (after !== null) {
        const from: number = after;
        const { next } = await storage.transact((transaction) => place(transaction, person, from));
        after = next;
      }
    },
    unwrap,
    asOf: async (transaction, person, asked) => {
      if (!hasMoved(await transaction.acceptedDeclaration.get())) return [];
      const named: string[] = [];
      for (let after: number | null = 0; after !== null; ) {
        const page = await place(transaction, person, after, asked);
        named.push(...page.named);
        after = page.next;
      }
      return named;
    },
  };
};
