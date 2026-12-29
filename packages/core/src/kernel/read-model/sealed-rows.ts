import type { KeyedPerson } from "../../adapter/storage/personal-key-store.ts";
import { isInForceKey, isRetainedKey } from "../../adapter/storage/restricted-persons.ts";
import {
  ENVELOPE_PREFIX,
  FORGOTTEN_KEY,
  RETAINED_KEY_PREFIX,
  type StoredPersonalField,
  storedFields,
  storedPersonalFields,
} from "../../adapter/storage/sealed-fields.ts";
import { ConfigurationError, SealedElsewhereError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import type { FieldsRecord, FieldType } from "../../modules/view.ts";
import { type BlindIndexer, indexedText } from "../personal-data/blind-index.ts";
import {
  categoryOf,
  isSealed,
  type PersonalKey,
  type SealedValue,
  seal,
  unseal,
} from "../personal-data/crypto.ts";
import { movedIn, openedFieldsOf } from "../personal-data/event-store.ts";
import { type MovedValue, sealedInOf } from "../personal-data/moved-values.ts";
import { rowPlaces } from "../personal-data/places.ts";
import { type FieldPlaces, unlessElsewhere } from "../personal-data/sealed-place.ts";
import { sameValueText } from "../shared/value-search.ts";
import { copiedFrom, fromText, type HeldSource, heldSources } from "./copied-from.ts";
import type { ReadKey, SealingKeys } from "./sealing-keys.ts";
import { openedForSources, openInPlace, sealedForSources } from "./source-seal.ts";
import { type Handling, isKeptAsOne, type ReadValue, writtenKey } from "./written-key.ts";

type Row = Record<string, unknown>;

// How a read model's rows are stored: its fields as the view declares them and as the adapter
// stores them, its primary key, the one marked `.person()`, and the personal ones with their hidden fields.
export interface SealedLayout {
  readonly readModel: string;
  readonly fields: FieldsRecord;
  readonly stored: FieldsRecord;
  readonly primaryKey: string;
  readonly person: string | null;
  readonly personal: readonly StoredPersonalField[];
  // Whether a field is kept in the clear: `client.raw` then reads personal data as it is.
  readonly clear: boolean;
  readonly indexed: boolean;
  // The app's categories, which `rawReadOf` names; unchecked when absent.
  readonly categories?: ReadonlySet<string>;
}

export interface SealedLayoutOfArgs {
  readonly readModel: string;
  readonly fields: FieldsRecord;
  readonly categories?: readonly string[];
}

export interface SealedLayoutOfFunction {
  (args: SealedLayoutOfArgs): SealedLayout;
}

// Throws `ConfigurationError` as `storedFields` does.
export const sealedLayoutOf: SealedLayoutOfFunction = ({ readModel, fields, categories }) => {
  const personal = storedPersonalFields(fields);
  return {
    readModel,
    fields,
    stored: storedFields({ readModel, fields }),
    // Every adapter refuses a read model without exactly one.
    primaryKey: Object.keys(fields).find((field) => fields[field]?.isPrimaryKey) as string,
    person: Object.keys(fields).find((field) => fields[field]?.mark === "person") ?? null,
    personal,
    clear: personal.some(({ sealed }) => !sealed),
    indexed: personal.some(({ indexField }) => indexField !== null),
    ...(categories === undefined ? {} : { categories: new Set(categories) }),
  };
};

export interface PersonalWrite {
  // Of the row it goes in.
  readonly person: string;
  // Whether anyone holds the key it goes under.
  readonly held: boolean;
  // Whom else it says it comes from.
  readonly from: readonly string[];
}

export interface SealingContext {
  readonly layout: SealedLayout;
  readonly keys: SealingKeys;
  readonly indexer: BlindIndexer | null;
  // The event being projected, `null` outside a projection.
  readonly event: () => StoredEvent | null;
  // Where the values written may come from, as `writtenKey` takes them; none outside a projection.
  readonly handlings?: () => readonly Handling[];
  // Told of each personal value a read opens, with the key it was written under.
  readonly onOpen?: (read: KeyedPerson) => void;
  // Told of each with the value itself, what a projection may write back.
  readonly onRead?: (read: ReadValue) => void;
  // Told of each personal value written.
  readonly onWrite?: (write: PersonalWrite) => void;
  // The projections so far whose writes through the driver are not settled yet: a value in the clear
  // of a row they left without a key comes from what they read.
  readonly unsettled?: () => readonly Handling[];
}

export interface KeyTextOfFunction {
  (key: ReadKey | null): string;
}

// What a key field holds for a value under the key, `null` for one no store holds.
export const keyTextOf: KeyTextOfFunction = (key) => {
  if (key === null) return FORGOTTEN_KEY;
  return key.retained ? `${RETAINED_KEY_PREFIX}${key.fingerprint}` : key.fingerprint;
};

export interface KeyTextUnderFunction {
  (key: ReadKey | null, sources: readonly HeldSource[]): string;
}

// The same for a value that comes from others too: `null` for the key of one no longer read, and
// kept as soon as the key of one of them is.
export const keyTextUnder: KeyTextUnderFunction = (key, sources) =>
  keyTextOf(
    key !== null && sources.some((source) => source.key?.retained === true)
      ? { ...key, retained: true }
      : key,
  );

export interface FingerprintInFunction {
  (keyText: string): string;
}

// The fingerprint a key field names, kept past a forgetting or not.
export const fingerprintIn: FingerprintInFunction = (keyText) =>
  isRetainedKey(keyText) ? keyText.slice(RETAINED_KEY_PREFIX.length) : keyText;

// A fingerprint is the base64 of sixteen bytes: text of the app's own that starts alike is no key.
const KEPT_KEY_TEXT = new RegExp(`^${RETAINED_KEY_PREFIX}[A-Za-z0-9+/]{22}==$`);

export interface IsKeptKeyTextFunction {
  (value: unknown): boolean;
}

// Whether a value read under any name is what the key field of a kept value holds.
export const isKeptKeyText: IsKeptKeyTextFunction = (value) =>
  typeof value === "string" && KEPT_KEY_TEXT.test(value);

export interface IndexOfArgs {
  readonly context: Pick<SealingContext, "layout" | "indexer">;
  readonly field: StoredPersonalField;
  readonly value: unknown;
}

export interface IndexOfFunction {
  (args: IndexOfArgs): Promise<string>;
}

export interface IndexesOfFunction {
  (args: IndexOfArgs): Promise<readonly string[]>;
}

/**
 * The value's index under every database key the table may be indexed under, for a condition.
 */
export const indexesOf: IndexesOfFunction = ({ context, field, value }) => {
  // A layout with an index field is only opened with an indexer.
  const indexer = context.indexer as BlindIndexer;
  return indexer.indexAll({
    readModel: context.layout.readModel,
    field: field.field,
    type: field.definition.type,
    value,
  });
};

export const indexOf: IndexOfFunction = ({ context, field, value }) => {
  // A layout with an index field is only opened with an indexer.
  const indexer = context.indexer as BlindIndexer;
  return indexer.index({
    readModel: context.layout.readModel,
    field: field.field,
    type: field.definition.type,
    value,
  });
};

const isBlank = (value: unknown): boolean => value === undefined || value === null;

export interface PlacesOfRowArgs {
  readonly layout: SealedLayout;
  // The row's primary key, as written or as the adapter decoded it.
  readonly key: unknown;
  readonly person: string | null;
}

export interface PlacesOfRowFunction {
  (args: PlacesOfRowArgs): FieldPlaces;
}

export const placesOfRow: PlacesOfRowFunction = ({ layout, key, person }) => {
  const type = layout.fields[layout.primaryKey]?.type;
  const text = type === undefined || type === "string" ? String : indexedText.bind(null, type);
  return rowPlaces({
    readModel: layout.readModel,
    // Without one, a statement left it out: nothing sealed opens there.
    key: isBlank(key) ? "" : text(key),
    person,
  });
};

export interface SealedValuesArgs {
  readonly context: SealingContext;
  // The values written, by field: a whole row, or the fields a patch changes.
  readonly values: Row;
  // The primary key of the row they go in.
  readonly key: unknown;
  // The person the row names, `null` when it names none.
  readonly person: string | null;
  // Whether `values` is a whole row, whose personal fields left out have no value.
  readonly whole: boolean;
  // The key every value goes under, for those whose row says it already.
  readonly under?: PersonalKey;
  // Whom every value comes from besides, for those whose row says it already.
  readonly from?: readonly HeldSource[];
}

export interface SealedValuesFunction {
  (args: SealedValuesArgs): Promise<Row>;
}

// What a value written may be of that moved: of the events that may give it, as `handlings` tells
// them, or of a row their projections read.
const movedOf = (context: SealingContext, person: string): readonly MovedValue[] => {
  const handlings = context.handlings?.() ?? [];
  const events = new Set([context.event(), ...handlings.map(({ event }) => event)]);
  return [
    ...[...events].flatMap((event) => (event === null ? [] : movedIn(event))),
    ...handlings.flatMap(({ reads }) =>
      reads.flatMap(({ person: of, value, sealedIn }) =>
        of === person && sealedIn !== undefined ? [{ value, sealedIn }] : [],
      ),
    ),
  ];
};

// `values` as the adapter stores them: each sealed field as the JSON of its envelope, under the key
// `writtenKey` gives, with its blind index when the person holds that key; each personal
// field's key field, and the one that says whom else it was copied from, under whose keys it is
// sealed first. A blank sealed field that may be left out stays blank; one that may not is
// sealed as `null`, so it reads as `null` and the column keeps a value. Throws `ConfigurationError` for a personal value of a
// row that names no person.
export const sealedValues: SealedValuesFunction = async ({
  context,
  values,
  key: rowKey,
  person,
  whole,
  under,
  from,
}) => {
  const stored: Row = { ...values };
  const places = placesOfRow({ layout: context.layout, key: rowKey, person });
  for (const field of context.layout.personal) {
    if (!(field.field in values) && !whole) continue;
    const value = values[field.field];
    if (!whole && value === undefined) continue;
    const optional = field.definition.isOptional;
    if (isBlank(value) && (optional || !field.sealed)) {
      if (field.sealed) stored[field.field] = null;
      stored[field.keyField] = null;
      stored[field.fromField] = null;
      if (field.indexField !== null) stored[field.indexField] = null;
      continue;
    }
    if (person === null && !isBlank(value)) {
      throw new ConfigurationError(
        `Read model "${context.layout.readModel}": a row writes "${field.field}", marked .personal(), without naming its person in "${context.layout.person}": a personal value is kept under its person's key`,
      );
    }
    const { category } = field;
    const event = context.event();
    const key =
      under ??
      (isBlank(value)
        ? await context.keys.forWrite(person, category, event, value)
        : await writtenKey({
            keys: context.keys,
            handlings: context.handlings?.() ?? [],
            event,
            person,
            category,
            value,
          }));
    // Under a key no one keeps the value is never read again, nor is a blank one: neither is in
    // force, so a row of those alone is no one's to list beside what a forgetting kept.
    const sources =
      person === null || isBlank(value)
        ? []
        : (from ??
          (await copiedFrom({
            keys: context.keys,
            handlings: context.handlings?.() ?? [],
            event,
            person,
            category,
            value,
          })));
    const own =
      person === null || isBlank(value)
        ? null
        : await context.keys.forOpen(person, key.fingerprint);
    if (person !== null && !isBlank(value)) {
      const from = sources.map((source) => source.person);
      context.onWrite?.({ person, held: own !== null, from });
    }
    // A clear value whose source's key is gone waits for the forgetting that took it, which finds it
    // by what is noted here.
    const lost = field.sealed && sources.some((source) => source.key === null);
    const read = lost ? null : own;
    stored[field.keyField] = keyTextUnder(read, sources);
    // In the clear it stays readable whoever's key is gone.
    stored[field.fromField] = read === null && field.sealed ? null : fromText(sources);
    if (!field.sealed) continue;
    const { place } = places(field.field);
    const envelope = await seal({
      key,
      place,
      person: person ?? "",
      category: field.category,
      sealedIn: person === null ? [] : sealedInOf(movedOf(context, person), person, value),
      value: isBlank(value) ? null : await sealedForSources({ sources, place, value }),
    });
    stored[field.field] = JSON.stringify(envelope);
    if (field.indexField !== null) {
      // Nothing finds one never read again either: an index would tell a forgotten value apart,
      // and hold its place among unique ones.
      stored[field.indexField] = read === null ? null : await indexOf({ context, field, value });
    }
  }
  return stored;
};

const typed = (type: FieldType, value: unknown): unknown =>
  type === "date" && typeof value === "string" ? new Date(value) : value;

export interface ParseEnvelopeFunction {
  (stored: unknown): SealedValue | null;
}

// The envelope a sealed column holds, `null` for a value that is none.
export const parseEnvelope: ParseEnvelopeFunction = (stored) => {
  if (typeof stored !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(stored);
    return isSealed(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

export interface EnvelopeInFunction {
  (value: unknown): SealedValue | null;
}

// The envelope a value read under any name is, as stored or decoded as JSON, `null` for another.
export const envelopeIn: EnvelopeInFunction = (value) => {
  if (isSealed(value)) return value;
  return typeof value === "string" && value.startsWith(ENVELOPE_PREFIX)
    ? parseEnvelope(value)
    : null;
};

// A row as read, opened: its fields as the view declares them, and what reading it touched.
export interface OpenedRow {
  readonly row: Row;
  // Whether a value of the row is under a key a forgetting kept under an erasure exemption.
  readonly retained: boolean;
  // The fields whose value is under such a key.
  readonly retainedFields: readonly string[];
  // The persons those keys are of: the row's own, or whoever a value was copied from.
  readonly retainedOf: readonly string[];
  // Whether a value of the row is under a key in force.
  readonly inForce: boolean;
}

export interface OpenRowArgs {
  readonly context: Pick<SealingContext, "layout" | "keys" | "onOpen" | "onRead" | "unsettled">;
  // As the adapter decoded it: any of the stored fields, others a statement selected.
  readonly stored: Row;
  // Leaves the values under a key a forgetting kept unopened, as `null`, and asks of the key of each
  // value in the clear, which its key field says nothing of until the forgetting is projected.
  readonly hideRetained: boolean;
  // Whether a statement of the app's own selected the row, which may then lack any field.
  readonly selected?: boolean;
  // Told of a value sealed elsewhere, which then reads as `null`; without it, one throws.
  readonly onElsewhere?: (error: SealedElsewhereError) => void;
}

export interface OpenRowFunction {
  (args: OpenRowArgs): Promise<OpenedRow>;
}

// A sealed value opens only in its own row, for the person the row names: a statement that selects
// one selects what says which row it is.
const checkSelected = (layout: SealedLayout, stored: Row, field: string): void => {
  const missing = Object.entries({
    ...(layout.person === null ? {} : { [layout.person]: "the field marked .person()" }),
    [layout.primaryKey]: "the primary key",
  }).filter(([name]) => stored[name] === undefined);
  if (missing.length === 0) return;
  throw new ConfigurationError(
    `Read model "${layout.readModel}": a statement run through client selected "${field}", marked .personal(), without ${missing.map(([name, what]) => `"${name}", ${what}`).join(", and ")}: select it too, since a sealed value opens only in its own row and for the person the row names`,
  );
};

interface CheckRenamedArgs {
  readonly layout: SealedLayout;
  readonly places: FieldPlaces;
  // The name the statement gave the value.
  readonly field: string;
  readonly key: PersonalKey;
  readonly envelope: SealedValue;
  readonly error: unknown;
}

// Whether what a statement answers under a field's name is the row's value of another field.
const checkRenamed = async ({
  layout,
  places,
  field,
  key,
  envelope,
  error,
}: CheckRenamedArgs): Promise<void> => {
  if (!(error instanceof SealedElsewhereError)) return;
  for (const other of layout.personal) {
    if (!other.sealed || other.field === field) continue;
    let elsewhere = false;
    await unlessElsewhere(unseal({ key, sealed: envelope, ...places(other.field) }), () => {
      elsewhere = true;
    });
    if (elsewhere) continue;
    throw new ConfigurationError(
      `Read model "${layout.readModel}": a statement run through client answered "${other.field}", marked .personal(), under the name "${field}": select each sealed field under its own name, and rename or combine them once the query reads them`,
    );
  }
};

// The value as read of each of those it was copied from, beside the others.
const ofSources = (sources: readonly HeldSource[], value: unknown): readonly ReadValue[] =>
  sources.filter(isKeptAsOne).map((source) => {
    const others = sources.filter((other) => other !== source);
    return {
      person: source.person,
      category: source.category,
      value,
      ...(source.key === null
        ? { key: { fingerprint: source.fingerprint, retained: false }, whoseOnly: true as const }
        : { key: source.key }),
      ...(others.length > 0 ? { from: others } : {}),
    };
  });

// Whether the person gave the value in an event a raw write may come from.
const isGivenBy = (person: string, value: unknown, handlings: readonly Handling[]): boolean =>
  handlings.some(
    ({ event }) =>
      event !== null &&
      openedFieldsOf(event).some(
        (field) => field.person === person && sameValueText(field.value) === sameValueText(value),
      ),
  );

interface ClearReadsArgs {
  readonly keys: SealingKeys;
  readonly field: SealedLayout["personal"][number];
  readonly own: string;
  readonly keyText: unknown;
  readonly value: unknown;
  readonly from: readonly HeldSource[];
  readonly handlings: readonly Handling[];
}

// What reading a value in the clear tells a projection, which may copy it to someone else's row:
// whose it is, whatever became of the key its row names. One the driver wrote names none until it
// is settled, as it will be: under the key its person holds, and of whom the projection read it.
const clearReads = async ({
  keys,
  field: { category },
  own,
  keyText,
  value,
  from,
  handlings,
}: ClearReadsArgs): Promise<readonly ReadValue[]> => {
  const ofOwn = { person: own, category, value, ...(from.length > 0 ? { from } : {}) };
  if (typeof keyText !== "string") {
    const { fingerprint } = await keys.forWrite(own, category, null);
    const key = await keys.forOpen(own, fingerprint);
    const copied =
      from.length > 0
        ? from
        : await copiedFrom({ keys, handlings, event: null, person: own, category, value });
    if (key === null) return ofSources(copied, value);
    return [{ ...ofOwn, key, whoseOnly: true, ...(copied.length > 0 ? { from: copied } : {}) }];
  }
  if (isInForceKey(keyText)) {
    return [{ ...ofOwn, key: { fingerprint: keyText, retained: false } }];
  }
  // Only one kept is looked up, to tell whether it still is: a key not fetched yet undoes the batch.
  const fingerprint = fingerprintIn(keyText);
  const key = isRetainedKey(keyText) ? await keys.forOpen(own, fingerprint) : null;
  if (key !== null) return [{ ...ofOwn, key }];
  if (from.length > 0) return ofSources(from, value);
  return isRetainedKey(keyText)
    ? [{ ...ofOwn, key: { fingerprint, retained: false }, whoseOnly: true }]
    : [];
};

// Opens each sealed field of `stored` under the key its envelope names, `null` once that key is
// gone, and leaves out the hidden fields. A value that is no envelope, which only a write that
// went around the runtime leaves, reads as `null`: nothing in the clear comes out of a sealed
// column. One sealed for another row, field or person throws `SealedElsewhereError`, and one a
// statement selected without the row's key or person, which say where it is, or under another
// field's name, `ConfigurationError`.
export const openRow: OpenRowFunction = async ({
  context: { layout, keys, onOpen, onRead, unsettled },
  stored,
  hideRetained,
  selected = false,
  onElsewhere,
}) => {
  const row: Row = { ...stored };
  const own = layout.person === null ? null : stored[layout.person];
  const places = placesOfRow({
    layout,
    key: stored[layout.primaryKey],
    person: typeof own === "string" ? own : null,
  });
  const retainedFields = new Set<string>();
  const retainedOf = new Set<string>();
  let inForce = false;
  const noteSources = (sources: readonly HeldSource[]): void => {
    for (const { person, fingerprint, key } of sources) {
      if (key === null) continue;
      onOpen?.({ person, fingerprint, ...(key.retained ? { retained: true as const } : {}) });
    }
  };
  // Its key field is told and empty, which a statement that did not select it leaves untold.
  const isUnsettled = ({ keyField }: SealedLayout["personal"][number]): boolean =>
    (stored[keyField] ?? null) === null && (!selected || keyField in stored);
  const keptAmong = (sources: readonly HeldSource[]): boolean => {
    const kept = sources.filter((source) => source.key?.retained === true);
    for (const { person } of kept) retainedOf.add(person);
    return kept.length > 0;
  };
  for (const field of layout.personal) {
    delete row[field.keyField];
    delete row[field.fromField];
    if (field.indexField !== null) delete row[field.indexField];
    const keyText = stored[field.keyField];
    if (isRetainedKey(keyText)) retainedFields.add(field.field);
    const value = stored[field.field];
    if (value === undefined || value === null) continue;
    if (!field.sealed) {
      const from = await heldSources({
        keys,
        // What the driver wrote over a copy leaves behind whom that was of.
        text: isUnsettled(field) ? null : stored[field.fromField],
      });
      const restricted = keptAmong(from);
      if (restricted) retainedFields.add(field.field);
      noteSources(from);
      if (typeof own === "string" && isRetainedKey(keyText)) {
        // Marked for a source alone, it is under a key of the row's person in force.
        const key = restricted ? await keys.forOpen(own, fingerprintIn(String(keyText))) : null;
        if (!restricted || key?.retained === true) retainedOf.add(own);
      }
      if (isInForceKey(keyText)) {
        const key =
          hideRetained && typeof own === "string"
            ? await keys.forOpen(own, keyText as string)
            : undefined;
        if (key?.retained === true) {
          retainedFields.add(field.field);
          if (typeof own === "string") retainedOf.add(own);
        } else if (key !== null && !restricted) inForce = true;
      }
      // A value in the clear is the row's person's, under the key its key field names.
      if (typeof own === "string" && typeof keyText === "string") {
        onOpen?.(
          isRetainedKey(keyText)
            ? {
                person: own,
                fingerprint: fingerprintIn(keyText),
                retained: true,
              }
            : { person: own, fingerprint: keyText },
        );
      }
      if (onRead !== undefined && typeof own === "string") {
        const handlings = unsettled?.() ?? [];
        const unsure =
          typeof keyText === "string"
            ? selected && stored[field.fromField] === undefined
            : !isGivenBy(own, value, handlings);
        for (const read of await clearReads({
          keys,
          field,
          own,
          keyText,
          value,
          from,
          handlings,
        })) {
          onRead(unsure ? { ...read, unsure: true } : read);
        }
      }
      continue;
    }
    const envelope = parseEnvelope(value);
    if (envelope === null) {
      row[field.field] = null;
      continue;
    }
    // A blank value of a row that names no one is sealed for no one, and reads `null` anywhere.
    if (selected && envelope.$personal.person !== "") checkSelected(layout, stored, field.field);
    const key = await keys.forOpen(envelope.$personal.person, envelope.$personal.key);
    if (key?.retained === true) {
      retainedFields.add(field.field);
      retainedOf.add(envelope.$personal.person);
    }
    if (key === null || (key.retained && hideRetained)) {
      row[field.field] = null;
      continue;
    }
    onOpen?.({
      person: envelope.$personal.person,
      fingerprint: envelope.$personal.key,
      ...(key.retained ? { retained: true as const } : {}),
    });
    const opening = unseal({ key, sealed: envelope, ...places(field.field) });
    const unsealed = await (selected
      ? opening.catch(async (error: unknown) => {
          await checkRenamed({ layout, places, field: field.field, key, envelope, error });
          throw error;
        })
      : onElsewhere === undefined
        ? opening
        : unlessElsewhere(opening, onElsewhere));
    const { value: held, sources } = await openedForSources({
      keys,
      open: openInPlace(places(field.field).place),
      opened: unsealed,
    });
    // With another of its keys gone there is nothing left to restrict.
    const restricted = sources.every(({ key: of }) => of !== null) && keptAmong(sources);
    if (restricted) retainedFields.add(field.field);
    if (restricted && hideRetained) {
      row[field.field] = null;
      continue;
    }
    noteSources(sources);
    const opened = typed(field.definition.type, held);
    row[field.field] = opened;
    if (opened !== null) {
      if (!key.retained && !restricted) inForce = true;
      if (onRead !== undefined) {
        const { person, before = [] } = envelope.$personal;
        const sealedIn = [...new Set([field.category, categoryOf(envelope), ...before])];
        onRead({
          person,
          category: field.category,
          value: opened,
          key,
          ...(sealedIn.length > 1 ? { sealedIn } : {}),
          ...(sources.length > 0 ? { from: sources } : {}),
        });
      }
    }
  }
  return {
    row,
    retained: retainedFields.size > 0,
    retainedFields: [...retainedFields],
    retainedOf: [...retainedOf],
    inForce,
  };
};
