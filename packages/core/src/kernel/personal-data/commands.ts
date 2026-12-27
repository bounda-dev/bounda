import { type KeyedPerson, keyedPersonId } from "../../adapter/storage/personal-key-store.ts";
import { ValidationError } from "../../contracts/errors.ts";
import { isRecord } from "../shared/merge-fields.ts";
import {
  categoryOf,
  heldFingerprint,
  isSealed,
  type PersonalKey,
  refuseSealed,
  seal,
  unseal,
} from "./crypto.ts";
import type { EnvelopedField, Envelopes } from "./event-store.ts";
import { fieldCategory, type PersonalMarks } from "./marks.ts";
import { type MovedValue, sealedInOf } from "./moved-values.ts";
import { commandPlaces } from "./places.ts";
import type { FieldPlaces } from "./sealed-place.ts";
import type { PersonalKeys } from "./wrapped-keys.ts";

export interface SealCommandPayloadArgs {
  /**
   * What the command is scheduled under.
   */
  readonly dedupeKey: string;
  readonly type: string;
  readonly aggregateId: string;
  readonly payload: unknown;
  readonly marks: PersonalMarks | null;
  readonly keys: PersonalKeys;
  // What the payload may hold of fields that moved to another category.
  readonly moved?: readonly MovedValue[];
}

/**
 * A payload as it is stored, with the people whose fields it holds sealed, each with the key.
 */
export interface SealedPayload {
  readonly payload: unknown;
  readonly persons: readonly KeyedPerson[];
}

export interface SealCommandPayloadFunction {
  (args: SealCommandPayloadArgs): Promise<SealedPayload>;
}

const personOf = (
  { type, aggregateId }: SealCommandPayloadArgs,
  payload: Record<string, unknown>,
  field: string | null,
): string => {
  if (field === null) return aggregateId;
  const value = payload[field];
  if ((typeof value !== "string" && typeof value !== "number") || value === "") {
    throw new ValidationError(`Command ${type} names no person in "${field}"`, [
      { path: [field], message: "Expected a non-empty string" },
    ]);
  }
  return String(value);
};

const keyInForce = async (
  keys: PersonalKeys,
  person: string,
  category: string,
): Promise<PersonalKey> =>
  (await keys.held(person, category)) ?? (await keys.create(person, category));

export interface KeyOfFunction {
  (person: string, fingerprint: string): Promise<PersonalKey | null>;
}

export interface SealedKeysFunction {
  (keys: PersonalKeys): KeyOfFunction;
}

/**
 * Reads the key a value was sealed under, `null` once the person no longer holds it: each key
 * read and imported once, whatever number of values it opens.
 */
export const sealedKeys: SealedKeysFunction = (keys) => {
  const imported = new Map<string, Promise<PersonalKey | null>>();
  return (person, fingerprint) => {
    const id = keyedPersonId({ person, fingerprint });
    const known = imported.get(id);
    if (known !== undefined) return known;
    const key = keys.opened(person, fingerprint);
    imported.set(id, key);
    return key;
  };
};

/**
 * Seals the payload's personal fields with the person's key of each field's category, the person
 * the command names, created on their first sealed field. A key removed before the payload is
 * stored leaves it sealed under a key no one holds: the command then never runs, as
 * `openCommandPayload` tells.
 */
export const sealCommandPayload: SealCommandPayloadFunction = async (args) => {
  const { payload, marks, keys, moved = [] } = args;
  if (!isRecord(payload)) return { payload, persons: [] };
  refuseSealed({ payload, subject: `Command ${args.type}`, writer: "caller" });
  if (marks === null) return { payload, persons: [] };
  const present = marks.fields.filter((field) => payload[field] !== undefined);
  if (present.length === 0) return { payload, persons: [] };
  const person = personOf(args, payload, marks.person);
  const places = commandPlaces(args);
  const sealed: Record<string, unknown> = { ...payload };
  const persons = new Map<string, KeyedPerson>();
  for (const field of present) {
    const category = fieldCategory(marks, field);
    const key = await keyInForce(keys, person, category);
    persons.set(key.fingerprint, { person, fingerprint: key.fingerprint });
    sealed[field] = await seal({
      key,
      place: places(field).place,
      person,
      category,
      sealedIn: sealedInOf(moved, person, payload[field]),
      value: payload[field],
    });
  }
  return { payload: sealed, persons: [...persons.values()] };
};

export interface OpenCommandPayloadArgs {
  readonly payload: unknown;
  /**
   * Of the stored command it is the payload of.
   */
  readonly places: FieldPlaces;
  readonly keys: PersonalKeys;
  /**
   * Keys already read, shared with what else the caller opens; read from `keys` otherwise.
   */
  readonly keyOf?: KeyOfFunction;
}

/**
 * A stored payload with its sealed fields opened. `forgotten` when one of them no longer opens,
 * its person forgotten since: the field reads as `null`, and the command must not run.
 */
export interface OpenedPayload {
  readonly payload: unknown;
  readonly forgotten: boolean;
  /**
   * Each person whose sealed fields opened, with the key that opened them.
   */
  readonly opened: readonly KeyedPerson[];
  // Every field the payload held sealed, whatever the command marks now.
  readonly envelopes: Envelopes;
}

export interface OpenCommandPayloadFunction {
  (args: OpenCommandPayloadArgs): Promise<OpenedPayload>;
}

/**
 * Opens whatever the payload holds sealed, whether or not the command still marks the field, so a
 * payload stored before its marks changed reads as it was written; one stored before they existed
 * holds nothing sealed and comes back as it is.
 */
export const openCommandPayload: OpenCommandPayloadFunction = async ({
  payload,
  places,
  keys,
  keyOf = sealedKeys(keys),
}) => {
  if (!isRecord(payload)) return { payload, forgotten: false, opened: [], envelopes: {} };
  const unsealed: Record<string, unknown> = { ...payload };
  const opened = new Map<string, KeyedPerson>();
  const envelopes: Record<string, EnvelopedField> = {};
  let forgotten = false;
  for (const [field, value] of Object.entries(payload)) {
    if (!isSealed(value)) continue;
    const { person, before } = value.$personal;
    envelopes[field] = {
      person,
      category: categoryOf(value),
      ...(before === undefined ? {} : { before }),
    };
    const key = await keyOf(person, value.$personal.key);
    if (key === null) forgotten = true;
    else {
      const held: KeyedPerson = key.retained
        ? { person, fingerprint: heldFingerprint(key), retained: true }
        : { person, fingerprint: heldFingerprint(key) };
      opened.set(keyedPersonId(held), held);
    }
    unsealed[field] = await unseal({ key, sealed: value, ...places(field) });
  }
  return { payload: unsealed, forgotten, opened: [...opened.values()], envelopes };
};

export interface HeldCommandFieldsArgs {
  readonly marks: PersonalMarks | null;
  // As `openCommandPayload` opened it.
  readonly payload: unknown;
  readonly envelopes: Envelopes;
  readonly person: string;
}

export interface HeldCommandFieldsFunction {
  (args: HeldCommandFieldsArgs): readonly string[];
}

// Those the command marks, and every other the store held sealed for the person: a field no longer
// marked, or of a command no longer known, still holds their data.
export const heldCommandFields: HeldCommandFieldsFunction = ({
  marks,
  payload,
  envelopes,
  person,
}) => {
  if (!isRecord(payload)) return [];
  const sealed = Object.entries(envelopes)
    .filter(([, enveloped]) => enveloped.person === person)
    .map(([field]) => field);
  return [...new Set([...(marks?.fields ?? []), ...sealed])].filter(
    (field) => payload[field] !== undefined,
  );
};
