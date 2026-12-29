import type { ReadModelTransaction } from "../../adapter/adapter.ts";
import type { Table } from "../../adapter/storage/table.ts";
import type { SealedElsewhereError } from "../../contracts/errors.ts";
import type { FieldType } from "../../modules/view.ts";
import { type PersonalKey, seal, unseal } from "../personal-data/crypto.ts";
import { unlessElsewhere } from "../personal-data/sealed-place.ts";
import { copiedFrom, fromText, heldSources } from "./copied-from.ts";
import { digest } from "./fingerprint.ts";
import {
  fingerprintIn,
  indexOf,
  keyTextOf,
  keyTextUnder,
  parseEnvelope,
  placesOfRow,
  type SealingContext,
  sealedValues,
} from "./sealed-rows.ts";
import { openedForSources, openInPlace } from "./source-seal.ts";

type Row = Record<string, unknown>;

// How many rows a settling reads at a time.
const SETTLE_BATCH = 100;

// A value stored in the clear in a column now sealed, as the column decoded it.
const clearValue = (type: FieldType, text: string): unknown => {
  if (type === "date") return new Date(text);
  if (type !== "json") return text;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
};

interface NotedKeyArgs {
  readonly context: SealingContext;
  readonly owner: string;
  readonly category: string;
  // What the key field holds.
  readonly noted: unknown;
}

// The key a value kept in the clear is sealed under once its field is sealed, when its key field
// names one a forgetting kept, or one that is gone, which leaves the value no one's to read;
// `undefined` for one in force, or none noted.
const notedKey = async ({
  context: { keys },
  owner,
  category,
  noted,
}: NotedKeyArgs): Promise<PersonalKey | undefined> => {
  if (typeof noted !== "string") return undefined;
  const key = await keys.forOpen(owner, fingerprintIn(noted));
  if (key === null) return keys.forWrite(null, category, null);
  return key.retained ? keys.inPlaceOf(owner, [{ key }]) : undefined;
};

export interface SettledPatchArgs {
  readonly context: SealingContext;
  readonly stored: Row;
  /**
   * Computes every blind index anew, not only a missing one: the database's key changed.
   */
  readonly reindex?: boolean;
  /**
   * Told of a value sealed elsewhere, which then stays as stored; without it, one throws.
   */
  readonly onElsewhere?: (error: SealedElsewhereError) => void;
}

export interface SettledPatchFunction {
  (args: SettledPatchArgs): Promise<Row | null>;
}

// What a stored row needs to read as the runtime writes it, `null` when nothing: a value in the
// clear in a sealed field is sealed; an envelope in a field now kept in the clear is opened, unless
// its key is gone from a field that needs a value; a missing key field or blind index is filled.
export const settledPatch: SettledPatchFunction = async ({
  context,
  stored,
  reindex = false,
  onElsewhere,
}) => {
  const { layout, keys } = context;
  const person = layout.person === null ? null : stored[layout.person];
  const owner = typeof person === "string" ? person : null;
  const rowKey = stored[layout.primaryKey];
  const places = placesOfRow({ layout, key: rowKey, person: owner });
  const patch: Row = {};
  for (const field of layout.personal) {
    const value = stored[field.field];
    if (value === undefined || value === null) continue;
    const envelope = parseEnvelope(value);
    if (field.sealed && envelope === null) {
      const text = typeof value === "string" ? value : JSON.stringify(value);
      const clear = clearValue(field.definition.type, text);
      if (owner !== null) {
        const under =
          context.handlings === undefined
            ? await notedKey({
                context,
                owner,
                category: field.category,
                noted: stored[field.keyField],
              })
            : undefined;
        // A projection wrote it over what the row says that is of.
        const from =
          context.handlings === undefined
            ? await heldSources({
                keys,
                text: stored[field.fromField],
              })
            : [];
        Object.assign(
          patch,
          await sealedValues({
            context,
            values: { [field.field]: clear },
            key: rowKey,
            person: owner,
            whole: false,
            ...(under === undefined ? {} : { under }),
            ...(from.length === 0 ? {} : { from }),
          }),
        );
        continue;
      }
      // A value of no one is sealed under a key no one keeps: never read, and never in the clear.
      const key = await keys.forWrite(null, field.category, null);
      patch[field.field] = JSON.stringify(
        await seal({
          key,
          place: places(field.field).place,
          person: "",
          category: field.category,
          value: clear,
        }),
      );
      patch[field.keyField] = keyTextOf(null);
      if (field.indexField !== null) patch[field.indexField] = null;
      continue;
    }
    if (envelope === null) {
      if (stored[field.keyField] === undefined || stored[field.keyField] === null) {
        const key = await keys.forWrite(owner, field.category, null);
        const sources =
          owner === null
            ? []
            : await copiedFrom({
                keys,
                handlings: context.handlings?.() ?? [],
                event: context.event(),
                person: owner,
                category: field.category,
                value,
              });
        patch[field.keyField] = keyTextUnder(
          owner === null ? null : await keys.forOpen(owner, key.fingerprint),
          sources,
        );
        const from = fromText(sources);
        if (from !== (stored[field.fromField] ?? null)) patch[field.fromField] = from;
      }
      continue;
    }
    const missingKey = stored[field.keyField] === undefined || stored[field.keyField] === null;
    const missingIndex =
      field.indexField !== null &&
      (reindex || stored[field.indexField] === undefined || stored[field.indexField] === null);
    if (field.sealed && !missingKey && !missingIndex) continue;
    const { person: sealedFor, key: fingerprint } = envelope.$personal;
    const key = await keys.forOpen(sealedFor, fingerprint);
    const opening = unseal({ key, sealed: envelope, ...places(field.field) }).then((value) => ({
      value,
    }));
    const read = await (onElsewhere === undefined
      ? opening
      : unlessElsewhere(opening, onElsewhere));
    if (missingKey) {
      patch[field.keyField] = keyTextOf(key);
      if (key === null && field.indexField !== null) patch[field.indexField] = null;
    }
    if (read === null) continue;
    const { value: opened, sources } = await openedForSources({
      keys,
      open: openInPlace(places(field.field).place),
      opened: read.value,
    });
    if (missingKey && key !== null && sources.length > 0) {
      patch[field.keyField] = keyTextUnder(key, sources);
      patch[field.fromField] = fromText(sources);
    }
    if (field.sealed) {
      if (missingIndex && field.indexField !== null && opened !== null) {
        const index = await indexOf({ context, field, value: opened });
        if (index !== stored[field.indexField]) patch[field.indexField] = index;
      }
      continue;
    }
    if (opened === null && !field.definition.isOptional) continue;
    patch[field.field] =
      field.definition.type === "date" && typeof opened === "string" ? new Date(opened) : opened;
  }
  return Object.keys(patch).length === 0 ? null : patch;
};

export interface SettleUnsettledArgs {
  readonly context: SealingContext;
  readonly transaction: Pick<ReadModelTransaction, "table" | "unsettled">;
  // Columns left as they are, for a rebuild to fill.
  readonly awaiting?: readonly string[];
}

export interface SettleUnsettledFunction {
  (args: SettleUnsettledArgs): Promise<void>;
}

// Seals, in the transaction, what a projection wrote through `client.raw` into a personal field,
// so nothing it wrote in the clear commits.
export const settleUnsettled: SettleUnsettledFunction = async ({
  context,
  transaction,
  awaiting = [],
}) => {
  const key = context.layout.primaryKey;
  const personal = context.layout.personal.filter(({ field }) => !awaiting.includes(field));
  if (personal.length === 0) return;
  const sealed = personal.filter((field) => field.sealed).map(({ field }) => field);
  const keyed = personal.map(({ field, keyField }) => ({ field, keyField }));
  for (;;) {
    const rows = await transaction.unsettled({ sealed, keyed, limit: SETTLE_BATCH });
    let settled = 0;
    for (const stored of rows) {
      const patch = await settledPatch({ context, stored });
      if (patch === null) continue;
      await transaction.table.update({ [key]: stored[key] }, patch);
      settled += 1;
    }
    if (rows.length < SETTLE_BATCH || settled === 0) return;
  }
};

export interface SettlePageArgs {
  readonly context: SealingContext;
  // The adapter's table, on the stored fields.
  readonly table: Table<Row>;
  // The primary key of the last row settled before, `undefined` for the first page.
  readonly after: unknown;
  readonly onElsewhere: (error: SealedElsewhereError) => void;
}

export interface SettlePageFunction {
  (args: SettlePageArgs): Promise<{ readonly last: unknown; readonly done: boolean }>;
}

// Settles one page of rows in primary key order: what a read model goes through once after its
// personal fields change, so rows written before read as those written after. A value sealed
// elsewhere stops no other: whoever reads its row is told.
export const settlePage: SettlePageFunction = async ({ context, table, after, onElsewhere }) => {
  const key = context.layout.primaryKey;
  const rows = await table.findMany({
    ...(after === undefined ? {} : { where: { [key]: { gt: after } } }),
    orderBy: { field: key, direction: "asc" },
    limit: SETTLE_BATCH,
  });
  for (const stored of rows) {
    const patch = await settledPatch({ context, stored, reindex: true, onElsewhere });
    if (patch !== null) await table.update({ [key]: stored[key] }, patch);
  }
  return { last: rows.at(-1)?.[key], done: rows.length < SETTLE_BATCH };
};

export interface SettledMarkFunction {
  (readModel: string): string;
}

// The checkpoint row that names the layout of personal fields a read model's rows were last
// settled for.
export const settledMark: SettledMarkFunction = (readModel) => `read-model:settled:${readModel}`;

export interface SettlingForFunction {
  (digest: number): number;
}

// What the row holds while the rows are settled for a layout, which none reads as its own yet.
export const settlingFor: SettlingForFunction = (digest) => digest + 2 ** 32;

export interface LayoutDigestArgs extends Pick<SealingContext, "layout"> {
  /**
   * The epoch of the blind indexes, `null` without any.
   */
  readonly epoch?: string | null;
}

export interface LayoutDigestFunction {
  (args: LayoutDigestArgs): number;
}

// The layout of personal fields, and the key a read model with blind indexes computes them under,
// as a number a checkpoint keeps: what changes it is what a settling has to go through the rows
// for. Never 0, which a checkpoint never written reads as.
export const layoutDigest: LayoutDigestFunction = ({ layout, epoch = null }) => {
  const fields = layout.personal.map(({ field, category, sealed, indexField }) => [
    field,
    category,
    sealed,
    indexField,
  ]);
  const settled = layout.indexed && epoch !== null ? { fields, epoch } : fields;
  return Number.parseInt(digest(JSON.stringify(settled)).slice(0, 8), 16) || 1;
};
