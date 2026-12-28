import { isInForceKey } from "../../adapter/storage/restricted-persons.ts";
import { FORGOTTEN_KEY, RETAINED_KEY_PREFIX } from "../../adapter/storage/sealed-fields.ts";
import type { Table } from "../../adapter/storage/table.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import {
  BOUNDA_AGGREGATE,
  PERSONAL_DATA_FORGOTTEN_EVENT,
  type PersonalDataForgottenPayload,
} from "../../modules/bounda-events.ts";
import { fromText, SEVERAL_SOURCES, sourcesIn } from "./copied-from.ts";
import type { SealedLayout } from "./sealed-rows.ts";
import type { SealingKeys } from "./sealing-keys.ts";

type Row = Record<string, unknown>;

export interface IsForgettingFunction {
  (event: StoredEvent): boolean;
}

export const isForgetting: IsForgettingFunction = (event) =>
  event.aggregateType === BOUNDA_AGGREGATE && event.type === PERSONAL_DATA_FORGOTTEN_EVENT;

export interface ApplyForgettingArgs {
  readonly layout: SealedLayout;
  // The adapter's table, on the stored fields.
  readonly table: Table<Row>;
  // Which category each fingerprint the forgetting kept is, read from the kept key.
  readonly keys: Pick<SealingKeys, "categoryOf">;
  readonly event: StoredEvent;
}

export interface ApplyForgettingFunction {
  (args: ApplyForgettingArgs): Promise<void>;
}

const PAGE = 100;

interface ForgetCopiesArgs extends Pick<ApplyForgettingArgs, "layout" | "table"> {
  readonly personId: string;
  // Of each of the person's keys the forgetting names, whether it kept it.
  readonly keptBy: ReadonlyMap<string, boolean>;
}

// The rows that hold in the field a copy of what one of those keys opened, a page at a time by
// their primary key, whoever they name, with whether every such key was kept.
async function* copiesOf({
  layout: { primaryKey },
  table,
  personId,
  keptBy,
  fromField,
}: ForgetCopiesArgs & { readonly fromField: string }): AsyncGenerator<{
  readonly row: Row;
  readonly kept: boolean;
}> {
  const alone = [...keptBy.keys()].map((fingerprint) =>
    fromText([{ person: personId, fingerprint }]),
  );
  for (const from of [{ in: alone }, SEVERAL_SOURCES]) {
    for (let after: unknown; ; ) {
      const rows = await table.findMany({
        where: {
          [fromField]: from,
          ...(after === undefined ? {} : { [primaryKey]: { gt: after } }),
        },
        orderBy: { field: primaryKey, direction: "asc" },
        limit: PAGE,
      });
      for (const row of rows) {
        const named = sourcesIn(row[fromField]).flatMap(({ person, fingerprint }) =>
          person === personId ? [keptBy.get(fingerprint)] : [],
        );
        if (named.some((kept) => kept !== undefined)) yield { row, kept: !named.includes(false) };
      }
      after = rows.at(-1)?.[primaryKey];
      if (rows.length < PAGE) break;
    }
  }
}

// What was copied from the person into someone else's row goes as theirs does: kept, it is marked
// under its own row's key, which that row's person's forgetting finds it by; destroyed, it loses its
// index, and its value where it is in the clear, with the row when the field cannot do without one.
const forgetCopies = async (args: ForgetCopiesArgs): Promise<void> => {
  const { layout, table } = args;
  if (args.keptBy.size === 0) return;
  for (const { field, sealed, keyField, fromField, indexField, definition } of layout.personal) {
    for await (const { row, kept } of copiesOf({ ...args, fromField })) {
      const own = { [layout.primaryKey]: row[layout.primaryKey] };
      const keyText = row[keyField];
      if (kept) {
        if (isInForceKey(keyText)) {
          await table.update(own, { [keyField]: `${RETAINED_KEY_PREFIX}${String(keyText)}` });
        }
        continue;
      }
      if (!sealed && (!definition.isOptional || definition.isPrimaryKey)) {
        await table.delete(own);
        continue;
      }
      await table.update(own, {
        [keyField]: FORGOTTEN_KEY,
        [fromField]: null,
        ...(sealed ? {} : { [field]: null }),
        ...(indexField === null ? {} : { [indexField]: null }),
      });
    }
  }
};

// What a forgetting changes in a read model before its own projection of it runs: the values under
// a key it kept are marked, so queries leave their rows out until the key's retention ends; those
// under a key it destroyed lose their blind index, which would otherwise still tell their value
// apart, and their key field says the key is gone. A key given to the person after the forgetting
// is none of these: what was written under it reads as before. One statement per field: a kept key
// is marked with its fingerprint, and only the fields of its category can hold it. A forgetting
// recorded without fingerprints, before Bounda 0.4.0, empties the indexes of every value of the
// person in the categories it forgot.
export const applyForgetting: ApplyForgettingFunction = async ({ layout, table, keys, event }) => {
  if (layout.person === null) return;
  const { personId, categories, retained, expired, fingerprints } =
    event.payload as PersonalDataForgottenPayload;
  const forgotten = new Set<string>([...categories, ...expired]);
  const kept = new Set<string>(retained);
  const ofPerson = { [layout.person]: personId };
  const keptIn = new Map<string, string[]>();
  for (const fingerprint of kept.size === 0 ? [] : (fingerprints ?? [])) {
    const category = await keys.categoryOf(personId, fingerprint);
    if (category !== null && kept.has(category)) {
      keptIn.set(category, [...(keptIn.get(category) ?? []), fingerprint]);
    }
  }
  const keptBy = new Map<string, boolean>();
  for (const fingerprint of fingerprints ?? []) {
    const category = await keys.categoryOf(personId, fingerprint);
    // One of neither is a key given since, which the forgetting names and left in force.
    if (category === null || kept.has(category) || forgotten.has(category)) {
      keptBy.set(fingerprint, category !== null && kept.has(category));
    }
  }
  await forgetCopies({ layout, table, personId, keptBy });
  for (const field of layout.personal) {
    if (kept.has(field.category)) {
      for (const fingerprint of keptIn.get(field.category) ?? []) {
        await table.update(
          { ...ofPerson, [field.keyField]: fingerprint },
          { [field.keyField]: `${RETAINED_KEY_PREFIX}${fingerprint}` },
        );
      }
      continue;
    }
    if (!forgotten.has(field.category)) continue;
    const index = field.indexField === null ? {} : { [field.indexField]: null };
    if (fingerprints === undefined) {
      if (field.indexField !== null) await table.update(ofPerson, index);
      continue;
    }
    await table.update(
      {
        ...ofPerson,
        [field.keyField]: {
          in: [...fingerprints, ...fingerprints.map((fp) => `${RETAINED_KEY_PREFIX}${fp}`)],
        },
      },
      { [field.keyField]: FORGOTTEN_KEY, ...index },
    );
  }
};
