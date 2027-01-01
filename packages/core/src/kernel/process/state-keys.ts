import type { EventStore } from "../../adapter/storage/event-store.ts";
import type { KeyedPerson } from "../../adapter/storage/personal-key-store.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { heldFingerprint, type PersonalKey } from "../personal-data/crypto.ts";
import {
  movedIn,
  type OpenedField,
  openedFieldsOf,
  sealedCategoriesIn,
} from "../personal-data/event-store.ts";
import { coverOf } from "../personal-data/forgettings.ts";
import { fieldCategory, type PersonalMarks } from "../personal-data/marks.ts";
import { sealedInOf } from "../personal-data/moved-values.ts";
import { lifecycleStateOf, type SealedUnder } from "../personal-data/process-state.ts";
import type { CopySource } from "../personal-data/sealed-copy.ts";
import type { PersonalKeys } from "../personal-data/wrapped-keys.ts";
import { copiedFrom, type HeldSource, type Source } from "../read-model/copied-from.ts";
import { sealingKeySource } from "../read-model/sealing.ts";
import { createSealingKeyRing, type SealingKeySource } from "../read-model/sealing-keys.ts";
import { givenAgain, writtenKey } from "../read-model/written-key.ts";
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

// A field an upcast made of several values is kept when one of them is, and copied from wherever
// any of them was.
const readsIn = (event: StoredEvent | null, person: string): readonly OpenedField[] => {
  const fields = event === null ? [] : openedFieldsOf(event).filter((one) => one.person === person);
  const kept = new Set(fields.filter(({ key }) => key.retained).map(({ field }) => field));
  const from = new Map<string, readonly HeldSource[]>();
  for (const { field, from: sources } of fields) {
    if (sources !== undefined) from.set(field, [...(from.get(field) ?? []), ...sources]);
  }
  return fields
    .filter(({ field, key }) => key.retained || !kept.has(field))
    .map((one) => {
      const sources = from.get(one.field);
      return sources === undefined ? one : { ...one, from: sources };
    });
};

const isKept = ({ key, from = [] }: OpenedField): boolean =>
  key.retained || from.some((source) => source.key?.retained === true);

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
  readonly keptAsMuch: SealingKeySource["keptAsMuch"];
  // Whether what the state's field holds in the category waits there for the operator.
  readonly waits: (field: string, category: string) => Promise<boolean>;
  // The key new data goes under, created if the person has none.
  readonly inForce: (person: string, category: string) => Promise<PersonalKey>;
  // Told each kept key a field goes under, and each of a category it was copied from, for the append
  // to check it is still held.
  readonly onHeld: (held: KeyedPerson) => void;
}

export interface StateKeysFunction {
  (
    args: StateKeysArgs,
  ): (person: string, category: string, field: string) => Promise<SealedUnder | null>;
}

// What each personal field of a state goes under. A step writes its whole state again, what a
// forgetting kept included, so a value goes by where it comes from, as one a projection writes back
// does (`writtenKey`), with the state and the event the step read in place of rows. Whatever comes
// of nothing kept goes under the key in force. One copied from another category of the person goes
// under the key it had there too, told as a copy in a row is (`copiedFrom`), and so for as long as
// the state holds it: a field left as the step found it keeps what it came from, whatever else reads
// the same. `null` for a copy of a kept value in a category the forgetting destroyed, which no one
// may read.
export const stateKeys: StateKeysFunction = ({
  state,
  marks,
  keys,
  eventStore,
  keptAsMuch,
  waits,
  inForce,
  onHeld,
}) => {
  const { carrier, event } = decisions.get(state) ?? { carrier: null, event: null };
  const source: SealingKeySource = { ...sealingKeySource({ keys, eventStore }), keptAsMuch };
  const ring = createSealingKeyRing({ keys: source, fetching: true });
  // What a field on its way to the category holds is of it already, but for what stays kept, or may
  // wait where it is as the category keeps less.
  const carriedFor = (person: string, category: string): Promise<readonly OpenedField[]> =>
    Promise.all(
      readsIn(carrier, person).map(async (read) =>
        !read.key.retained &&
        marks.fields.includes(read.field) &&
        fieldCategory(marks, read.field) === category &&
        (await ring.keptAsMuch(read.category, category))
          ? { ...read, category }
          : read,
      ),
    );
  const held = (person: string, key: PersonalKey): void =>
    onHeld({
      person,
      fingerprint: heldFingerprint(key),
      ...(key.retained ? { retained: true } : {}),
    });
  // The person's among them, each under the key they hold for it now. One gone since it was read,
  // forgotten or replaced by a reseal, is told as it was, so the append is refused and the step
  // decided again on what is left. A state names one person, so those of someone else are left out.
  const heldNow = async (
    person: string,
    sources: readonly Source[],
  ): Promise<readonly CopySource[] | null> => {
    const now: CopySource[] = [];
    for (const { person: of, category, fingerprint } of sources) {
      if (of !== person) continue;
      const read = await ring.forOpen(person, fingerprint);
      const own = read && (await ring.forOpen(person, heldFingerprint(read)));
      if (own === null || category === null) {
        onHeld({ person, fingerprint });
        return null;
      }
      now.push({ category, key: own });
    }
    return now;
  };
  // Where a value left as it was came from, but for a category the person gives it again in: there
  // it is what they give now.
  const leftFrom = (
    person: string,
    { from = [] }: OpenedField,
    value: unknown,
  ): readonly Source[] => {
    const text = sameValueText(value);
    const again = (event === null ? [] : openedFieldsOf(event)).filter(
      (one) => one.person === person && sameValueText(one.value) === text,
    );
    return from.map((source) => {
      const now = again.find(({ category }) => category === source.category);
      return now === undefined ? source : { ...source, fingerprint: now.key.fingerprint };
    });
  };
  const sourcesFor = async (
    person: string,
    category: string,
    field: string,
  ): Promise<readonly CopySource[] | null> => {
    const value = (state as Readonly<Record<string, unknown>>)[field];
    const text = sameValueText(value);
    const carried = await carriedFor(person, category);
    const left = carried.find(
      (one) =>
        one.field === field && one.category === category && sameValueText(one.value) === text,
    );
    const givenHere =
      event !== null && givenAgain({ event, person, categories: [category], value }).length > 0;
    if (left !== undefined && !givenHere) return heldNow(person, leftFrom(person, left, value));
    return heldNow(
      person,
      await copiedFrom({
        keys: ring,
        handlings: [{ event, reads: carried }],
        event,
        person,
        category,
        value,
      }),
    );
  };
  // The value a field of the event or the state holds on its way to the category, where the state's
  // field waits too: it goes where that value is still, and the backfill moves both. None where it
  // is given in the category as well.
  const waitingFor = async (
    person: string,
    category: string,
    field: string,
  ): Promise<OpenedField | undefined> => {
    const text = sameValueText((state as Readonly<Record<string, unknown>>)[field]);
    const same = [
      ...readsIn(carrier, person).map((one) => ({
        ...one,
        declared: marks.fields.includes(one.field) ? fieldCategory(marks, one.field) : null,
      })),
      ...readsIn(event, person),
    ].filter((one) => one.declared === category && sameValueText(one.value) === text);
    const [first] = same;
    if (first === undefined || same.some((one) => one.category !== first.category))
      return undefined;
    if (first.category === category || same.some(({ key }) => key.retained)) return undefined;
    return (await waits(field, first.category)) ? first : undefined;
  };
  const underKey = async (
    person: string,
    category: string,
    field: string,
  ): Promise<SealedUnder | null> => {
    const waiting = await waitingFor(person, category, field);
    if (waiting !== undefined) {
      const { fingerprint } = waiting.key;
      const now = await heldNow(person, [{ person, category: waiting.category, fingerprint }]);
      if (now === null) return null;
      // As it was read: one a forgetting kept as the step ran has the append refused.
      for (const { key } of now) onHeld({ person, fingerprint: heldFingerprint(key) });
      if (now.some(({ key }) => key.retained)) return null;
      return { key: await inForce(person, waiting.category), category: waiting.category };
    }
    const carried = readsIn(carrier, person);
    const theirs = readsIn(event, person);
    const given = theirs.filter(({ key }) => key.retained);
    const current = async (): Promise<SealedUnder> => ({
      key: await inForce(person, category),
      category,
    });
    if (![...carried, ...given].some(isKept)) return current();
    const value = (state as Readonly<Record<string, unknown>>)[field];
    const text = sameValueText(value);
    const under = (key: PersonalKey, of = category): SealedUnder => {
      held(person, key);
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
      if (again.length === 0) {
        const sources = await heldNow(person, leftFrom(person, left, value));
        const key = await ring.inPlaceOf(person, [left]);
        return sources === null ? null : { ...under(key, left.category), sources };
      }
    }
    let fresh: PersonalKey | undefined;
    const key = await writtenKey({
      keys: {
        ...ring,
        forWrite: async (whose, of, from, written) => {
          const heldText = sameValueText(written);
          if (from !== null && given.some((read) => sameValueText(read.value) === heldText)) {
            return ring.forWrite(whose, of, from, written);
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
    const sources = under.sources ?? (await sourcesFor(person, under.category, field));
    if (sources === null) return null;
    for (const { key } of sources) held(person, key);
    const value = (state as Readonly<Record<string, unknown>>)[field];
    const moved = [
      ...(carrier === null ? [] : movedIn(carrier, marks)),
      ...(event === null ? [] : movedIn(event)),
    ];
    return {
      ...under,
      sources,
      sealedIn: [...leftSealedIn(carrier, field, value), ...sealedInOf(moved, person, value)],
    };
  };
};
