import type { StoredEvent } from "../../contracts/event.ts";
import type { PersonalKey } from "../personal-data/crypto.ts";
import { openedFieldsOf } from "../personal-data/event-store.ts";
import { sameValueText } from "../shared/value-search.ts";
import type { HeldSource } from "./copied-from.ts";
import type { ReadKey, SealingKeys } from "./sealing-keys.ts";

// A personal value a projection read of a row, with the key it was under.
export interface ReadValue {
  readonly person: string;
  // `null` for one copied under a key that is gone, which alone said it.
  readonly category: string | null;
  readonly value: unknown;
  readonly key: ReadKey;
  // What it was ever sealed in, where that is more than its field's category.
  readonly sealedIn?: readonly string[];
  // Whom else it comes from, where a projection copied it to the row.
  readonly from?: readonly HeldSource[];
  // Says whose the value is, for a copy to follow, and no key to write it under: the row names none
  // yet, or one that is gone.
  readonly whoseOnly?: true;
  // Of a row the driver wrote and nothing has settled yet, or of a value the projection's SQL made:
  // that its row names the person does not say it is no copy.
  readonly unsure?: true;
}

// One projection handling one event: what it has read of its read model so far. Or one step of a
// process: what it read of its state and of the event.
export interface Handling {
  // `null` for a step of a process at a deadline.
  readonly event: StoredEvent | null;
  readonly reads: readonly ReadValue[];
}

const folded = (text: string): string => text.trim().toLowerCase();

const isValueOf = (given: unknown, value: unknown): boolean =>
  (typeof given === "string" && typeof value === "string" && folded(given) === folded(value)) ||
  sameValueText(given) === sameValueText(value) ||
  (typeof given === "object" &&
    given !== null &&
    Object.values(given).some((element) => isValueOf(element, value)));

export interface FieldsGivingFunction {
  (event: Pick<StoredEvent, "payload">, value: unknown): readonly unknown[];
}

// The fields of the event that give the value: those equal to it as JSON, or, with none, those that
// hold it as a whole element, or as the same text but for the case and the space around it. Nothing
// else counts, not even a text that quotes it: what is composed of it may hold a kept value too.
export const fieldsGiving: FieldsGivingFunction = ({ payload }, value) => {
  const fields = typeof payload === "object" && payload !== null ? Object.values(payload) : [];
  const text = sameValueText(value);
  const equal = fields.filter((field) => sameValueText(field) === text);
  return equal.length > 0 ? equal : fields.filter((field) => isValueOf(field, value));
};

export interface GivenAgainArgs {
  readonly event: StoredEvent;
  readonly person: string;
  readonly categories: readonly string[];
  readonly value: unknown;
}

export interface GivenAgainFunction {
  (args: GivenAgainArgs): readonly unknown[];
}

// The fields of the event in which the person gives again a value a forgetting kept: those of its
// category alone, also while what they hold waits to move to it, as that the event says the same of
// something else, a country or a yes, lifts nothing.
export const givenAgain: GivenAgainFunction = ({ event, person, categories, value }) =>
  fieldsGiving(
    {
      payload: openedFieldsOf(event)
        .filter(
          (field) =>
            field.person === person &&
            [field.category, field.declared].some(
              (category) => category !== null && categories.includes(category),
            ),
        )
        .map((field) => field.value),
    },
    value,
  );

interface OneOfSeveral {
  readonly person: string;
  readonly category: string | null;
  readonly key: Pick<ReadKey, "retained"> | null;
}

export interface IsKeptAsOneFunction {
  (one: OneOfSeveral, index: number, all: readonly OneOfSeveral[]): boolean;
}

// One value under several keys of a person in a category is kept as soon as one of them is: those
// in force beside it say nothing of where it may be written.
export const isKeptAsOne: IsKeptAsOneFunction = (one, _, all) =>
  one.key?.retained === true ||
  !all.some(
    ({ person, category, key }) =>
      person === one.person && category === one.category && key?.retained === true,
  );

// What the read says of a value of the person: the one read, and theirs copied to the row it was
// read in, of another category when the row is their own.
const readsOf = (read: ReadValue, person: string): readonly ReadValue[] => {
  const own = read.person === person && read.whoseOnly !== true ? [read] : [];
  const theirs = (read.from ?? []).flatMap(({ key, ...source }) =>
    source.person === person && key !== null
      ? [{ person, category: source.category, value: read.value, key }]
      : [],
  );
  return [...own, ...theirs].filter(isKeptAsOne);
};

export interface WrittenKeyArgs {
  readonly keys: Pick<SealingKeys, "forWrite" | "forCopy" | "forOpen" | "inPlaceOf">;
  // The handlings the value may come from: the one that writes it, or, for one written through
  // `client.raw` and sealed once the batch is projected, each that took it. None outside a
  // projection.
  readonly handlings: readonly Handling[];
  // The event being projected, `null` outside a projection.
  readonly event: StoredEvent | null;
  readonly person: string | null;
  readonly category: string;
  readonly value: unknown;
}

export interface WrittenKeyFunction {
  (args: WrittenKeyArgs): Promise<PersonalKey>;
}

// The key a personal value is written under. A projection that read a value a forgetting kept may
// write it back, where the key the event gives would take it out of its restriction, and an event
// that holds both in a category would restrict one read in force. So where the value comes from
// decides, the first of these that holds, or else the event:
// 1. the event gives it: the key of the field that does, also when a row read held the same, but for
//    a kept value read in the category, which only a field of that category gives again;
// 2. it was read in the category: the key it was read under, the one in force if under both;
// 3. it was read in another category: the key the event gives if in force there, or else what the
//    forgetting that kept it did to the category written;
// 4. a kept value of the category was read: that one's key, as this may derive from it.
export const writtenKey: WrittenKeyFunction = async ({
  keys,
  handlings,
  event,
  person,
  category,
  value,
}) => {
  // What the last of them wrote, of several.
  const asEvent = () => keys.forWrite(person, category, handlings.at(-1)?.event ?? event, value);
  if (person === null) return asEvent();
  // Of each value read, every key of the person's it was under.
  const values = handlings.flatMap((one) => one.reads.map((read) => readsOf(read, person)));
  const reads = values.flat();
  // Whether a kept value read in the category gives it too. Kept as the person's keys say it, for a
  // value in the clear: see below. Each key is asked for once, as a projection may read many rows.
  const here = reads.filter((read) => read.category === category);
  const keptKeys = new Set<string>();
  for (const fingerprint of new Set(here.map(({ key }) => key.fingerprint))) {
    const key = await keys.forOpen(person, fingerprint);
    if (key === null || key.retained) keptKeys.add(fingerprint);
  }
  const onlyAgain = here.some(
    (read) =>
      keptKeys.has(read.key.fingerprint) &&
      fieldsGiving({ payload: [read.value] }, value).length > 0,
  );
  for (const { event: giver } of handlings.toReversed()) {
    if (giver === null) continue;
    const fields = onlyAgain
      ? givenAgain({ event: giver, person, categories: [category], value })
      : fieldsGiving(giver, value);
    const given = await Promise.all(
      fields.map((field) => keys.forWrite(person, category, giver, field)),
    );
    // Of fields under different keys, the kept one, as what they give may be either's.
    const key = given.find(({ retained }) => retained) ?? given[0];
    if (key !== undefined) return key;
  }
  const kept = reads.filter(({ key }) => key.retained);
  const text = sameValueText(value);
  const equal = reads.filter((read) => sameValueText(read.value) === text);
  const equalHere = equal.filter((read) => read.category === category);
  if (equalHere.length > 0) {
    // A value in the clear was read under the key its row names, which the runtime marks as kept
    // only once the read model projects the forgetting: the person's keys say it from before.
    const held = await Promise.all(
      equalHere.map(({ key }) => keys.forOpen(person, key.fingerprint)),
    );
    const under = held.filter((key) => key !== null);
    return under.some((key) => !key.retained)
      ? keys.forWrite(person, category, null)
      : keys.inPlaceOf(
          person,
          under.map((key) => ({ key })),
        );
  }
  if (kept.length === 0) return asEvent();
  // One value under keys of several categories takes them all to read, so it is kept once one is.
  const elsewhere = values
    .filter(([read]) => read !== undefined && sameValueText(read.value) === text)
    .map((under) => under.find(({ key }) => key.retained));
  const [copied] = elsewhere;
  if (elsewhere.length > 0) {
    return copied === undefined || elsewhere.includes(undefined)
      ? asEvent()
      : keys.forCopy(person, category, copied);
  }
  const derived = kept.filter((read) => read.category === category);
  return derived.length === 0 ? asEvent() : keys.inPlaceOf(person, derived);
};
