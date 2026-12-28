import type { EventStore } from "../../adapter/storage/event-store.ts";
import type { KeyedPerson } from "../../adapter/storage/personal-key-store.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { heldFingerprint, type PersonalKey } from "../personal-data/crypto.ts";
import { movedIn, openedFieldsOf, sealedCategoriesIn } from "../personal-data/event-store.ts";
import { coverOf } from "../personal-data/forgettings.ts";
import type { PersonalMarks } from "../personal-data/marks.ts";
import { sealedInOf } from "../personal-data/moved-values.ts";
import { lifecycleStateOf, type SealedUnder } from "../personal-data/process-state.ts";
import type { PersonalKeys } from "../personal-data/wrapped-keys.ts";
import { sealingKeySource } from "../read-model/sealing.ts";
import { createSealingKeyRing } from "../read-model/sealing-keys.ts";
import { givenAgain, type ReadValue, writtenKey } from "../read-model/written-key.ts";
import { sameValueText } from "../shared/value-search.ts";

// What a step decided a state on: the lifecycle event that carried the state it was handed, and the
// event it handled, `null` at a deadline.
export interface DecidedOn {
  readonly carrier: StoredEvent | null;
  readonly event: StoredEvent | null;
}

// By the state itself, which goes as it is from the handler that returned it, or from the load when
// no handler ran, to the append.
const decisions = new WeakMap<object, DecidedOn>();

export interface DecideFunction {
  <State extends object>(state: State, on: DecidedOn): State;
}

export const decided: DecideFunction = (state, on) => {
  decisions.set(state, on);
  return state;
};

interface FieldRead extends ReadValue {
  readonly category: string;
  readonly field: string;
}

// A field an upcast made of several values is kept when one of them is.
const readsIn = (event: StoredEvent | null, person: string): readonly FieldRead[] => {
  const fields = event === null ? [] : openedFieldsOf(event).filter((one) => one.person === person);
  const kept = new Set(fields.filter(({ key }) => key.retained).map(({ field }) => field));
  return fields.filter(({ field, key }) => key.retained || !kept.has(field));
};

// What a field was ever sealed in, left as the step found it: writing it again would seal it in the
// field's category alone.
const leftSealedIn = (
  carrier: StoredEvent | null,
  field: string,
  value: unknown,
): readonly string[] =>
  carrier !== null &&
  sameValueText(lifecycleStateOf(carrier.payload)?.[field]) === sameValueText(value)
    ? sealedCategoriesIn(carrier)(field)
    : [];

export interface StateKeysArgs {
  readonly state: object;
  readonly marks: PersonalMarks;
  readonly keys: PersonalKeys;
  readonly eventStore: Pick<EventStore, "loadMany">;
  // The key new data goes under, created if the person has none.
  readonly inForce: (person: string, category: string) => Promise<PersonalKey>;
  // Told each kept key a field goes under, for the append to check it is still held.
  readonly onKept: (held: KeyedPerson) => void;
}

export interface StateKeysFunction {
  (
    args: StateKeysArgs,
  ): (person: string, category: string, field: string) => Promise<SealedUnder | null>;
}

// What each personal field of a state goes under. A step writes its whole state again, what a
// forgetting kept included, so a value goes by where it comes from, as one a projection writes back
// does (`writtenKey`), with the state and the event the step read in place of rows. Whatever comes
// of nothing kept goes under the key in force. `null` for a copy of a kept value in a category the
// forgetting destroyed, which no one may read.
export const stateKeys: StateKeysFunction = ({
  state,
  marks,
  keys,
  eventStore,
  inForce,
  onKept,
}) => {
  const { carrier, event } = decisions.get(state) ?? { carrier: null, event: null };
  const source = sealingKeySource({ keys, eventStore });
  const ring = createSealingKeyRing({ keys: source, fetching: true });
  const underKey = async (
    person: string,
    category: string,
    field: string,
  ): Promise<SealedUnder | null> => {
    const carried = readsIn(carrier, person);
    const theirs = readsIn(event, person);
    const given = theirs.filter(({ key }) => key.retained);
    const current = async (): Promise<SealedUnder> => ({
      key: await inForce(person, category),
      category,
    });
    if (![...carried, ...given].some(({ key }) => key.retained)) return current();
    const value = (state as Readonly<Record<string, unknown>>)[field];
    const text = sameValueText(value);
    const under = (key: PersonalKey, of = category): SealedUnder => {
      onKept({ person, fingerprint: heldFingerprint(key), retained: true });
      return { key, category: of };
    };
    // Left as it was, unless the person gives it again. In the category it was read in, as the
    // backfill that moves it to the field's new one moves it as it was kept.
    const left = carried.find(
      (read) => read.field === field && read.key.retained && sameValueText(read.value) === text,
    );
    if (left !== undefined) {
      const categories = [left.category, category];
      const again = event === null ? [] : givenAgain({ event, person, categories, value });
      if (again.length === 0) return under(await ring.inPlaceOf(person, [left]), left.category);
    }
    let fresh: PersonalKey | undefined;
    const key = await writtenKey({
      keys: {
        ...ring,
        forWrite: async (whose, of, from, held) => {
          const heldText = sameValueText(held);
          if (from !== null && given.some((read) => sameValueText(read.value) === heldText)) {
            return ring.forWrite(whose, of, from, held);
          }
          fresh ??= (await current()).key;
          return fresh;
        },
      },
      handlings: [{ event, reads: [...carried, ...given] }],
      event,
      person,
      category,
      value,
    });
    if (key === fresh) return current();
    if (key.retained) return under(key);
    // The key in force, or one no store keeps: for a copy in a category a forgetting destroyed, or
    // in one no forgetting reached and the person holds no key of yet.
    if ((await ring.forOpen(person, key.fingerprint)) !== null) return current();
    const forgettings = (await source.forgettingsOf([person])).get(person) ?? [];
    return forgettings.some((one) => coverOf(one, category) !== null) ? null : current();
  };
  return async (person, category, field) => {
    const under = await underKey(person, category, field);
    if (under === null) return null;
    const value = (state as Readonly<Record<string, unknown>>)[field];
    const moved = [
      ...(carrier === null ? [] : movedIn(carrier, marks)),
      ...(event === null ? [] : movedIn(event)),
    ];
    return {
      ...under,
      sealedIn: [...leftSealedIn(carrier, field, value), ...sealedInOf(moved, person, value)],
    };
  };
};
