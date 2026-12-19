import type { ReadModelStorage } from "../../adapter/adapter.ts";
import { isRetainedKey, type RestrictionView } from "../../adapter/storage/restricted-persons.ts";
import type { ReadClient, Table } from "../../adapter/storage/table.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import type { BlindIndexer } from "../personal-data/blind-index.ts";
import type { ReturnedRead } from "../ports/returns.ts";
import { sealedClient } from "../read-model/sealed-client.ts";
import {
  envelopeIn,
  isKeptKeyText,
  type OpenedRow,
  openRow,
  parseEnvelope,
  type SealedLayout,
} from "../read-model/sealed-rows.ts";
import { sealedTable } from "../read-model/sealed-table.ts";
import type { SealingKeyRing } from "../read-model/sealing-keys.ts";

type Row = Record<string, unknown>;

export interface ReadingStores {
  readonly table: Table<Row>;
  readonly client: ReadClient<Row>;
  /**
   * The persons of the rows read so far, in order, repeats included: the field marked `.person()`,
   * or, where a statement did not select it, the persons its sealed values name.
   */
  readonly persons: readonly string[];
  /**
   * The persons of the rows read so far that held a value under a key a forgetting kept.
   */
  readonly retained: ReadonlySet<string>;
  /**
   * Whether `client.raw` was taken on a read model with a personal field kept in the clear: what
   * the driver reads of it names no one Bounda can see.
   */
  readonly unattributed: boolean;
}

export interface ReadingArgs {
  readonly storage: Pick<ReadModelStorage, "table" | "client" | "restricted">;
  readonly layout: SealedLayout;
  // Fetched for every row a read answers at once, before any of them is opened.
  readonly keys: SealingKeyRing;
  readonly indexer: BlindIndexer | null;
  readonly view: RestrictionView;
  // What `client.rawReadOf` says a raw read returned.
  readonly rawRead?: (reads: readonly ReturnedRead[]) => Promise<void>;
}

export interface ReadingFunction {
  (args: ReadingArgs): ReadingStores;
}

// Within the hundred parameters a Durable Object's SQLite binds to one statement.
const KEYS_PER_STATEMENT = 90;

const primaryKeyOf = (layout: SealedLayout): string =>
  Object.keys(layout.fields).find((field) => layout.fields[field]?.isPrimaryKey) as string;

/**
 * A read model's `table` and `client` as a query reads them: values sealed at rest come out
 * opened, and the rows of the persons `view` leaves out are not read, and whose rows they read is
 * noted. `table` leaves them out in the statement itself; `client` refuses a statement without a
 * condition `unrestricted` rendered, which leaves them out there, and drops from what its SQL
 * answers any row of theirs one let through. A value under a key a forgetting kept is never opened
 * but on a basis that reads it: it reads `null`, in a row that holds a value in force, and the row
 * is left out without one, or with a kept value in the clear. Nor does it answer a condition:
 * `table` takes it for no value, and SQL through `client`, which matches what is stored, reads no
 * row with a kept value but those its `unrestricted` says what it matches by, and none that shows
 * the key or the envelope of one under another name. A sealed value
 * names its person, so a statement need select the field marked `.person()` only beside a personal
 * field kept in the clear, and the primary key or its key field beside such a field of a person a
 * forgetting kept a key of; a row without them is refused. `count` reads no row, so it notes no one; taking `client.raw` is noted
 * as a read of rows whose persons are unknown when a personal field is kept in the clear.
 */
export const reading: ReadingFunction = ({ storage, layout, keys, indexer, view, rawRead }) => {
  const { table: all, client, restricted } = storage;
  const restricting = layout.person !== null;
  const table = view === "all" || !restricting ? all : restricted[view];
  const persons: string[] = [];
  const retained = new Set<string>();
  let unattributed = false;
  const hideRetained = view === "unrestricted";
  const context = { layout, keys, indexer, event: () => null };
  const note = (opened: OpenedRow): void => {
    const own = layout.person === null ? undefined : opened.row[layout.person];
    const named = typeof own === "string" ? [own] : opened.persons;
    persons.push(...named);
    if (opened.retained) for (const person of named) retained.add(person);
  };
  const open = (stored: Row) => openRow({ context, stored, hideRetained });
  // The persons whose keys the rows need, the row's own and those its envelopes name.
  const fetched = (rows: readonly Row[]) =>
    keys.fetch(
      rows.flatMap((row) => [
        ...(layout.person !== null && typeof row[layout.person] === "string"
          ? [row[layout.person] as string]
          : []),
        ...layout.personal.flatMap(({ field, sealed }) => {
          const envelope = sealed ? parseEnvelope(row[field]) : null;
          return envelope === null ? [] : [envelope.$personal.person];
        }),
      ]),
    );
  const clearFields = layout.personal.filter(({ sealed }) => !sealed);
  // Asked of the row as opened: until the read model projects a forgetting, its rows say that what
  // it kept is in force, so the database lets them through and matches them by it.
  const readOnNoBasis = ({ retained: kept, retainedFields, inForce }: OpenedRow): boolean =>
    !kept || (inForce && !clearFields.some(({ field }) => retainedFields.includes(field)));
  const fromTable = async (
    rows: readonly Row[],
    where: Readonly<Record<string, unknown>> = {},
  ): Promise<readonly OpenedRow[]> => {
    await fetched(rows);
    const opened = await Promise.all(rows.map(open));
    const behind = (stored: Row, { retainedFields }: OpenedRow): boolean =>
      layout.personal.some(
        ({ field, keyField }) =>
          field in where && retainedFields.includes(field) && !isRetainedKey(stored[keyField]),
      );
    const read = hideRetained
      ? opened.filter((row, index) => readOnNoBasis(row) && !behind(rows[index] as Row, row))
      : opened;
    for (const row of read) note(row);
    return read;
  };
  const idText = (id: unknown): string => JSON.stringify(id);
  // The rows as the table stores them, by their primary key, which each of `rows` has.
  const storedWhole = async (rows: readonly Row[]): Promise<ReadonlyMap<string, Row>> => {
    const key = primaryKeyOf(layout);
    const whole = new Map<string, Row>();
    for (let start = 0; start < rows.length; start += KEYS_PER_STATEMENT) {
      const chunk = rows.slice(start, start + KEYS_PER_STATEMENT).map((row) => row[key]);
      for (const stored of await all.findMany({ where: { [key]: { in: chunk } } })) {
        whole.set(idText(stored[key]), stored);
      }
    }
    return whole;
  };
  // A clear value whose key field the statement did not select, of a person a forgetting kept a key
  // of in its category: the row's key field, read by its primary key, says whether it is under it.
  const keptInClear = async (rows: readonly Row[]): Promise<ReadonlySet<Row>> => {
    if (!hideRetained || layout.person === null) return new Set();
    const person = layout.person;
    const unknown: Row[] = [];
    for (const row of rows) {
      const owner = row[person];
      if (typeof owner !== "string") continue;
      const unsure = clearFields.filter(
        (field) => row[field.field] !== undefined && !(field.keyField in row),
      );
      const held = await Promise.all(unsure.map((field) => keys.kept(owner, field.category)));
      if (held.some(Boolean)) unknown.push(row);
    }
    if (unknown.length === 0) return new Set();
    const key = primaryKeyOf(layout);
    if (unknown.some((row) => row[key] === undefined)) {
      throw new ConfigurationError(
        `A query of read model "${layout.readModel}" read a field marked .personal({ clear: true }) of a person a forgetting kept a key of through client without "${key}", its primary key: select it too, so the rows under that key are left out`,
      );
    }
    const whole = await storedWhole(unknown);
    const kept = new Set<Row>();
    for (const row of unknown) {
      const stored = whole.get(idText(row[key]));
      if (stored === undefined) continue;
      const { retainedFields } = await open(stored);
      if (clearFields.some(({ field }) => retainedFields.includes(field))) kept.add(row);
    }
    return kept;
  };
  // Of the rows a statement answered that show a kept value and none in force, those that hold none:
  // it may have left out of what it selects the one its condition found, so the row itself says it.
  // Without the primary key its condition alone did.
  const withNoneInForce = async (
    rows: readonly Row[],
    opened: readonly OpenedRow[],
  ): Promise<ReadonlySet<Row>> => {
    if (!hideRetained) return new Set();
    const key = primaryKeyOf(layout);
    const unsure = rows.filter((row, index) => {
      const { retained: kept, inForce } = opened[index] as OpenedRow;
      return kept && !inForce && row[key] !== undefined;
    });
    const none = new Set<Row>();
    const whole = await storedWhole(unsure);
    for (const row of unsure) {
      const stored = whole.get(idText(row[key]));
      if (stored !== undefined && !readOnNoBasis(await open(stored))) none.add(row);
    }
    return none;
  };
  // The names under which `openRow` opens what a statement selected, or leaves it out.
  const opening = new Set(
    layout.personal.flatMap(({ field, sealed, keyField, indexField }) => [
      ...(sealed ? [field] : []),
      keyField,
      ...(indexField === null ? [] : [indexField]),
    ]),
  );
  // The rows that show, under another name, the key or the envelope of a value a forgetting kept:
  // the statement went by a field its condition did not name.
  const withKeptRenamed = async (rows: readonly Row[]): Promise<ReadonlySet<Row>> => {
    if (!hideRetained) return new Set();
    const shown = rows.map((row) => {
      const values = Object.entries(row).flatMap(([name, value]) =>
        opening.has(name) ? [] : [value],
      );
      return {
        row,
        keyed: values.some(isKeptKeyText),
        envelopes: values.flatMap((value) => envelopeIn(value) ?? []),
      };
    });
    const named = shown.flatMap(({ envelopes }) =>
      envelopes.map(({ $personal }) => $personal.person),
    );
    if (named.length > 0) await keys.fetch(named);
    const kept = new Set<Row>();
    for (const { row, keyed, envelopes } of shown) {
      const under = await Promise.all(
        envelopes.map(({ $personal: { person, key } }) => keys.forOpen(person, key)),
      );
      if (keyed || under.some((key) => key?.retained === true)) kept.add(row);
    }
    return kept;
  };
  const fromClient = async (
    rows: readonly Row[],
    matching: readonly string[] | null,
  ): Promise<readonly OpenedRow[]> => {
    if (layout.person !== null) {
      const person = layout.person;
      for (const row of rows) {
        const clear = layout.personal.some(
          (field) => !field.sealed && row[field.field] !== undefined,
        );
        if (clear && row[person] === undefined) {
          throw new ConfigurationError(
            `A query of read model "${layout.readModel}" read a field marked .personal({ clear: true }) through client without "${person}", the field marked .person(): select it too, so the rows of restricted persons are left out`,
          );
        }
      }
    }
    await fetched(rows);
    const kept = await keptInClear(rows);
    const renamed = await withKeptRenamed(rows);
    const opened = await Promise.all(rows.map(open));
    const none = matching === null ? new Set<Row>() : await withNoneInForce(rows, opened);
    // Whether the row shows a kept value its statement's condition should have left it out for.
    const slipped = ({ retainedFields }: OpenedRow): boolean =>
      matching === null
        ? retainedFields.length > 0
        : retainedFields.some(
            (field) =>
              matching.includes(field) || clearFields.some((clear) => clear.field === field),
          );
    const visible = hideRetained
      ? opened.filter((row, index) => {
          const stored = rows[index] as Row;
          return !slipped(row) && ![kept, renamed, none].some((left) => left.has(stored));
        })
      : opened;
    if (view === "all" || !restricting) {
      for (const row of visible) note(row);
      return visible;
    }
    const named = (row: OpenedRow): readonly string[] => {
      const own = layout.person === null ? undefined : row.row[layout.person];
      return typeof own === "string" ? [own] : row.persons;
    };
    const leftOut = await restricted.among([...new Set(visible.flatMap(named))], view);
    const read = visible.filter((row) => !named(row).some((person) => leftOut.has(person)));
    for (const row of read) note(row);
    return read;
  };
  return {
    persons,
    retained,
    get unattributed() {
      return unattributed;
    },
    table: sealedTable({ context, table, read: fromTable, unfiltered: all }),
    client: sealedClient({
      context,
      client,
      read: fromClient,
      onRaw: () => {
        if (layout.clear) unattributed = true;
      },
      rawRead,
      unrestricted: (alias, matching) => restricted.condition(view, alias, matching),
      fenced: restricting,
    }),
  };
};
