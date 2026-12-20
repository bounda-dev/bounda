import type { EventStore } from "../../adapter/storage/event-store.ts";
import type { KeyedPerson } from "../../adapter/storage/personal-key-store.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { heldFingerprint, type PersonalKey } from "../personal-data/crypto.ts";
import { openedFieldsOf } from "../personal-data/event-store.ts";
import { coverOf } from "../personal-data/forgettings.ts";
import type { SealedUnder } from "../personal-data/process-state.ts";
import type { PersonalKeys } from "../personal-data/wrapped-keys.ts";
import { sealingKeySource } from "../read-model/sealing.ts";
import { createSealingKeyRing } from "../read-model/sealing-keys.ts";
import { fieldsGiving, type ReadValue, writtenKey } from "../read-model/written-key.ts";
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
  readonly field: string;
}

// A field an upcast made of several values is kept when one of them is.
const readsIn = (event: StoredEvent | null, person: string): readonly FieldRead[] => {
  const fields = event === null ? [] : openedFieldsOf(event).filter((one) => one.person === person);
  const kept = new Set(fields.filter(({ key }) => key.retained).map(({ field }) => field));
  return fields.filter(({ field, key }) => key.retained || !kept.has(field));
};

export interface StateKeysArgs {
  readonly state: object;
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
export const stateKeys: StateKeysFunction = ({ state, keys, eventStore, inForce, onKept }) => {
  const { carrier, event } = decisions.get(state) ?? { carrier: null, event: null };
  const source = sealingKeySource({ keys, eventStore });
  const ring = createSealingKeyRing({ keys: source, fetching: true });
  return async (person, category, field) => {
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
    const same = carried.filter(
      ({ key, value: was }) => key.retained && sameValueText(was) === text,
    );
    // Whether the person gives it again: in a field of that category, as that the event says the
    // same of something else, a country or a yes, lifts nothing.
    const again = (of: string): boolean => {
      const payload = theirs.filter((read) => read.category === of).map((read) => read.value);
      return fieldsGiving({ payload }, value).length > 0;
    };
    // In the category it was read in, as the backfill that moves it to the field's new one moves it
    // as it was kept, unless the person gives it again in either.
    const left = same.find((read) => read.field === field);
    if (left !== undefined && !again(left.category) && !again(category)) {
      return under(await ring.inPlaceOf(person, [left]), left.category);
    }
    // Nor does it lift a copy of it in another field of that category.
    const giver =
      same.some((read) => read.category === category) && !again(category) ? null : event;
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
      handlings: [{ event: giver, reads: [...carried, ...given] }],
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
};
