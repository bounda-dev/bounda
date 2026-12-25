import type { ReadClient, StoredReadClient } from "../../adapter/storage/table.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import { personsOf, type ReturnedRead } from "../ports/returns.ts";
import type { OpenedRow, SealingContext } from "./sealed-rows.ts";
import { indexesOf, indexOf } from "./sealed-rows.ts";
import { openAll } from "./sealed-table.ts";

type Row = Record<string, unknown>;

export interface SealedClientArgs {
  readonly context: SealingContext;
  readonly client: StoredReadClient<Row>;
  // What each row read went through, as `sealedTable` takes it; `matching` is what the conditions
  // of the statement named, `null` when one of them names none.
  readonly read?: (
    rows: readonly Row[],
    matching: readonly string[] | null,
  ) => Promise<readonly OpenedRow[]>;
  // Called each time `raw` is taken.
  readonly onRaw?: () => void;
  // What `rawReadOf` says a raw read returned; nothing is noted without it.
  readonly rawRead?: ((reads: readonly ReturnedRead[]) => Promise<void>) | undefined;
  // What `unrestricted` renders for an alias and fields already checked; always true without it.
  readonly unrestricted?:
    | ((alias: string | undefined, matching: readonly string[] | undefined) => string)
    | undefined;
  // Whether `get` and `all` refuse a statement without a condition `unrestricted` rendered.
  readonly fenced?: boolean;
}

// Unquoted, so it folds as the statement's own unquoted alias does.
const ALIAS = /^[A-Za-z_][A-Za-z0-9_]*$/;

export interface SealedClientFunction {
  (args: SealedClientArgs): ReadClient<Row>;
}

// The read model's client as projections and queries use it, over the adapter's: rows its SQL
// answers come out opened, `raw` reads what is stored.
export const sealedClient: SealedClientFunction = ({
  context,
  client,
  read = (rows) => openAll(context, rows, true),
  onRaw = () => undefined,
  rawRead = async () => undefined,
  unrestricted = () => "(1 = 1)",
  fenced = false,
}) => {
  const readModel = context.layout.readModel;
  const rendered = new Map<string, readonly string[] | null>();
  // Refused before it runs: a statement the database did not filter would count the rows of
  // restricted persons in its `LIMIT`, `OFFSET` and aggregates.
  const matchingIn = (sql: string): readonly string[] | null => {
    const held = [...rendered].filter(([condition]) => sql.includes(condition));
    if (!fenced || held.length > 0) {
      return held.some(([, matching]) => matching === null)
        ? null
        : held.flatMap(([, matching]) => matching ?? []);
    }
    throw new ConfigurationError(
      `A query of read model "${readModel}" ran SQL through client without client.unrestricted() in it: put it in the statement's WHERE, so the rows of restricted persons are left out before LIMIT, OFFSET and aggregates count them`,
    );
  };
  const ownCategories = [...new Set(context.layout.personal.map(({ category }) => category))];
  const indexedField = (field: string) => {
    const indexed = context.layout.personal.find(
      (candidate) => candidate.field === field && candidate.indexField !== null,
    );
    if (indexed === undefined) {
      throw new ConfigurationError(
        `Read model "${context.layout.readModel}": field "${field}" has no blind index; only a field marked .personal() with .index() or .unique() has one`,
      );
    }
    return indexed;
  };
  const opened = async (
    rows: readonly Row[],
    matching: readonly string[] | null,
  ): Promise<readonly Row[]> => (await read(rows, matching)).map(({ row }) => row);
  return {
    get: async (sql, params) => {
      const matching = matchingIn(sql);
      const found = await client.get(sql, params);
      return found === null ? null : ((await opened([found], matching))[0] ?? null);
    },
    all: async (sql, params) => {
      const matching = matchingIn(sql);
      return opened(await client.all(sql, params), matching);
    },
    unrestricted: (alias, options) => {
      if (alias !== undefined && !ALIAS.test(alias)) {
        throw new ConfigurationError(
          `Read model "${readModel}": client.unrestricted names the alias ${JSON.stringify(alias)}, which is not a plain SQL identifier: alias the table with letters, digits and underscores`,
        );
      }
      const matching = options?.matching;
      const unsealed = matching?.find(
        (name) => !context.layout.personal.some(({ field, sealed }) => sealed && field === name),
      );
      if (unsealed !== undefined) {
        throw new ConfigurationError(
          `Read model "${readModel}": client.unrestricted names ${JSON.stringify(unsealed)} in matching, which is not a field of it sealed at rest: name those marked .personal() without clear`,
        );
      }
      const condition = unrestricted(alias, matching);
      rendered.set(condition, matching ?? null);
      return condition;
    },
    get raw() {
      onRaw();
      return client.raw;
    },
    blindIndex: async (field, value) => indexOf({ context, field: indexedField(field), value }),
    blindIndexes: async (field, value) => indexesOf({ context, field: indexedField(field), value }),
    rawReadOf: async (named, options) => {
      const where = `Read model "${readModel}": rawReadOf`;
      const categories = options?.categories ?? ownCategories;
      if (categories.length === 0) {
        throw new ConfigurationError(
          `${where} names no categories, and the read model marks no field .personal(): name the categories the read returned`,
        );
      }
      const unknown = categories.find(
        (category) => context.layout.categories?.has(category) === false,
      );
      if (unknown !== undefined) {
        throw new ConfigurationError(
          `${where} names the category ${JSON.stringify(unknown)}, which the app does not have`,
        );
      }
      await rawRead(personsOf(where, named).map((person) => ({ person, categories })));
    },
  };
};
