import type { StoredDeadLetter } from "../../adapter/storage/dead-letter-store.ts";
import type { KeyedPerson, SealedValue } from "../../adapter/storage/personal-key-store.ts";
import { DEFAULT_PERSONAL_CATEGORY } from "../../adapter/storage/personal-key-store.ts";
import type { StoredSubscriberFailure } from "../../adapter/storage/subscriber-failure-store.ts";
import { type ErrorIdentity, errorDetails, errorIdentity } from "../shared/retry.ts";
import type { KeyOfFunction } from "./commands.ts";
import { createDisposableKey, isSealed, seal, unseal } from "./crypto.ts";
import { failurePlaces, letterPlaces } from "./places.ts";
import { readersOf, readUnder } from "./reads.ts";
import type { FieldPlaces, SealedAt, SealedPlace } from "./sealed-place.ts";
import { type CategoryKey, inSealingOrder, type PersonalKeys } from "./wrapped-keys.ts";

export interface SealErrorArgs {
  readonly error: unknown;
  /**
   * Whose key the text is sealed under; with `null`, and no `statePerson`, it is kept in the
   * clear.
   */
  readonly person: string | null;
  /**
   * Whom the state of the process instance the work ran on names, when another than `person`:
   * the text is sealed under their keys too, around `person`'s.
   */
  readonly statePerson?: string | null;
  readonly keys: PersonalKeys;
  /**
   * What the failed work read of anyone besides what its unit of work noted on `error`, as the
   * event it ran on.
   */
  readonly read?: readonly KeyedPerson[];
  /**
   * Where the record that keeps the error does.
   */
  readonly places: FieldPlaces;
}

/**
 * An error as a dead letter records it: its identity in the clear, its text sealed under the keys
 * of the person the failed work names, and of each of `readPersons`.
 */
export interface SealedError extends ErrorIdentity, ErrorText {
  // Whom else the work read data of, by id: absent when nobody.
  readonly readPersons?: readonly string[];
}

export interface SealErrorFunction {
  (args: SealErrorArgs): Promise<SealedError>;
}

// The person holds no key, or not every key the work read their data under as it read it: they
// were forgotten since, and maybe keyed anew, or a forgetting kept a key read in force. A key no
// store keeps seals the text unreadable, as the forget would have, where a new or kept key would
// open what the work read before it.
const keysToSealWith = async (
  keys: PersonalKeys,
  person: string,
  readUnder: readonly KeyedPerson[],
): Promise<readonly CategoryKey[]> => {
  const held = await keys.heldAll(person);
  const holds = ({ fingerprint, retained }: KeyedPerson): boolean =>
    held.some(({ key }) => key.fingerprint === fingerprint && (!key.retained || retained === true));
  return held.length > 0 && readUnder.every(holds)
    ? inSealingOrder(held)
    : [
        {
          category: DEFAULT_PERSONAL_CATEGORY,
          key: await createDisposableKey(),
          retainedSince: null,
        },
      ];
};

export interface SealUnderAllFunction {
  (
    under: readonly CategoryKey[],
    person: string,
    value: string | SealedValue,
    place: SealedPlace,
  ): Promise<SealedValue>;
}

/**
 * Text sealed under each key in turn, each sealing what the one before sealed, so it opens only
 * while the person holds every one of them.
 */
export const sealUnderAll: SealUnderAllFunction = async (under, person, value, place) => {
  let sealed: unknown = value;
  for (const { category, key } of under)
    sealed = await seal({ key, place, person, category, value: sealed });
  return sealed as SealedValue;
};

/**
 * Seals the message and the stack under every key the person holds, never creating one, and only
 * when the work read nothing of theirs under a key they no longer hold: a handler's error may quote
 * what it read of the person, in any category, so no store keeps its text in the clear once the
 * work names someone, and forgetting any category of theirs, as a forget that came meanwhile,
 * still reaches it. So too for everyone else the work read data of, in turn around them, since the
 * text may quote what it read of them: they come back as `readPersons`.
 */
export const sealError: SealErrorFunction = async ({
  error,
  person,
  statePerson = null,
  keys,
  read = [],
  places,
}) => {
  const { place: message } = places("errorMessage");
  const { place: stack } = places("errorStack");
  const details = errorDetails(error);
  let errorMessage: string | SealedValue = details.message;
  let errorStack: string | SealedValue | undefined = details.stack;
  const named = new Set([person, statePerson]);
  const readPersons = readersOf(error, read).filter((one) => !named.has(one));
  for (const one of [...named, ...readPersons]) {
    if (one === null) continue;
    const under = await keysToSealWith(keys, one, readUnder({ person: one, error, also: read }));
    errorMessage = await sealUnderAll(under, one, errorMessage, message);
    if (errorStack !== undefined) errorStack = await sealUnderAll(under, one, errorStack, stack);
  }
  return {
    ...errorIdentity(error),
    errorMessage,
    ...(errorStack === undefined ? {} : { errorStack }),
    ...(readPersons.length === 0 ? {} : { readPersons }),
  };
};

/**
 * The text of an error as a record keeps it, sealed or in the clear.
 */
export interface ErrorText {
  readonly errorMessage: string | SealedValue;
  readonly errorStack?: string | SealedValue;
}

export type ErrorTextField = keyof ErrorText;

/**
 * That text with where the record keeps it and whom it names.
 */
export interface HeldText extends ErrorText {
  readonly places: FieldPlaces;
}

export interface LetterTextFunction {
  (letter: StoredDeadLetter): HeldText;
}

export const letterText: LetterTextFunction = (letter) => ({
  errorMessage: letter.errorMessage,
  ...(letter.errorStack === undefined ? {} : { errorStack: letter.errorStack }),
  places: letterPlaces(letter),
});

export interface FailureTextFunction {
  (failure: StoredSubscriberFailure): HeldText;
}

// Of a failure as the store keeps it, under the name it keeps its subscriber under.
export const failureText: FailureTextFunction = (failure) => ({
  errorMessage: failure.errorMessage,
  ...(failure.errorStack === undefined ? {} : { errorStack: failure.errorStack }),
  places: failurePlaces(failure),
});

export interface OpenTextFunction {
  /**
   * Text as it was sealed, or as it is when it was kept in the clear; `null` once the person it
   * was sealed under was forgotten, and for a stack the record keeps none of.
   */
  (text: HeldText, field: ErrorTextField): Promise<string | null>;
}

export interface OpenTextWithFunction {
  (keyOf: KeyOfFunction): OpenTextFunction;
}

/**
 * Opens text sealed under one key or under several, one inside the other, `null` as soon as one
 * of them is gone.
 */
export const openTextWith: OpenTextWithFunction = (keyOf) => {
  const open = async (value: string | SealedValue, at: SealedAt): Promise<string | null> => {
    if (typeof value === "string") return value;
    const { person, key } = value.$personal;
    const opened = await unseal({ key: await keyOf(person, key), sealed: value, ...at });
    return isSealed(opened) ? open(opened, at) : (opened as string | null);
  };
  return async (text, field) => {
    const value = text[field];
    return value === undefined ? null : open(value, text.places(field));
  };
};

export interface OpenedText {
  readonly errorMessage: string | null;
  readonly errorStack?: string | null;
}

export interface OpenedTextFunction {
  (open: OpenTextFunction, text: HeldText): Promise<OpenedText>;
}

/**
 * The message and the stack opened, the stack left out where the record keeps none.
 */
export const openedText: OpenedTextFunction = async (open, text) => ({
  errorMessage: await open(text, "errorMessage"),
  ...(text.errorStack === undefined ? {} : { errorStack: await open(text, "errorStack") }),
});
