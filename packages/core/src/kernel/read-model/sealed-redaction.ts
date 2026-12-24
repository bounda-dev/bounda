import type { SealedValue } from "../../adapter/storage/personal-key-store.ts";
import type { Table } from "../../adapter/storage/table.ts";
import type { SealedElsewhereError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import {
  BOUNDA_AGGREGATE,
  PERSONAL_DATA_REDACTED_EVENT,
  type PersonalDataRedactedPayload,
} from "../../modules/bounda-events.ts";
import { unseal } from "../personal-data/crypto.ts";
import {
  type RedactedValue,
  redactedMatcher,
  redactionScrubKey,
  scrubPlaces,
} from "../personal-data/redaction.ts";
import { unlessElsewhere } from "../personal-data/sealed-place.ts";
import { openRow, type SealingContext, sealedValues } from "./sealed-rows.ts";

type Row = Record<string, unknown>;

const PAGE = 100;

export interface IsRedactionFunction {
  (event: StoredEvent): boolean;
}

export const isRedaction: IsRedactionFunction = (event) =>
  event.aggregateType === BOUNDA_AGGREGATE && event.type === PERSONAL_DATA_REDACTED_EVENT;

export interface ApplyRedactionArgs {
  readonly context: SealingContext;
  // The adapter's table, on the stored fields.
  readonly table: Table<Row>;
  readonly event: StoredEvent;
  // The old values as its scrub's entry keeps them, in order, sealed under the person's keys; none
  // once every read model passed it, or when it kept none.
  readonly values: readonly SealedValue[];
  // Whether the read model projects an event type the redaction reached, and so may hold what it
  // derived from an old value without quoting it: every personal value of the person then reads
  // `null` until the rebuild that follows takes the table's place.
  readonly derives: boolean;
  // Told of an old value or a row's that is sealed elsewhere: the first is not looked for, and the
  // second stays as stored, for whoever reads its row to fail on.
  readonly onElsewhere: (error: SealedElsewhereError) => void;
}

export interface ApplyRedactionFunction {
  (args: ApplyRedactionArgs): Promise<void>;
}

// What a redaction changes in a read model before its own projection of it runs: every personal
// field of the person's rows that holds an old value, equal to it as JSON keeps it or quoting it
// as `expectRedacted` finds a value, reads `null` from then on, written as a projection would
// write it, its blind index with it.
export const applyRedaction: ApplyRedactionFunction = async ({
  context,
  table,
  event,
  values,
  derives,
  onElsewhere,
}) => {
  const { layout } = context;
  if (layout.person === null || layout.personal.length === 0) return;
  const { personId } = event.payload as PersonalDataRedactedPayload;
  const places = scrubPlaces({ dedupeKey: redactionScrubKey(event.id), personId });
  const old: RedactedValue[] = [];
  for (const [index, sealed] of values.entries()) {
    const key = await context.keys.forOpen(personId, sealed.$personal.key);
    if (key === null) continue;
    const opened = await unlessElsewhere(
      unseal({ key, sealed, ...places("values", index) }).then((value) => ({ value })),
      onElsewhere,
    );
    if (opened !== null) old.push({ category: "", value: opened.value, key });
  }
  if (old.length === 0 && !derives) return;
  const matcher = redactedMatcher(personId, old);
  const primaryKey = layout.primaryKey;
  for (let after: unknown; ; ) {
    const rows = await table.findMany({
      where: {
        [layout.person]: personId,
        ...(after === undefined ? {} : { [primaryKey]: { gt: after } }),
      },
      orderBy: { field: primaryKey, direction: "asc" },
      limit: PAGE,
    });
    for (const stored of rows) {
      const { row } = await openRow({ context, stored, hideRetained: false, onElsewhere });
      const patch: Row = {};
      for (const { field, sealed } of layout.personal) {
        const value = sealed ? row[field] : stored[field];
        if (value !== undefined && value !== null && (derives || matcher.holds(value))) {
          patch[field] = null;
        }
      }
      if (Object.keys(patch).length === 0) continue;
      // A field kept in the clear that cannot hold null, the primary key among them, holds the old
      // value as long as the row is there: the row goes.
      if (
        layout.personal.some(
          ({ field, sealed, definition }) =>
            !sealed && field in patch && (!definition.isOptional || definition.isPrimaryKey),
        )
      ) {
        await table.delete({ [primaryKey]: stored[primaryKey] });
        continue;
      }
      await table.update(
        { [primaryKey]: stored[primaryKey] },
        await sealedValues({
          context,
          values: patch,
          key: stored[primaryKey],
          person: personId,
          whole: false,
        }),
      );
    }
    after = rows.at(-1)?.[primaryKey];
    if (rows.length < PAGE) return;
  }
};
