import type {
  Adapter,
  ReadModelRebuild,
  ReadModelStorage,
  ReadModelTransaction,
  Storage,
} from "../adapter/adapter.ts";
import {
  DEFAULT_PERSONAL_CATEGORY,
  type PersonalEnvelope,
} from "../adapter/storage/personal-key-store.ts";
import type { Table } from "../adapter/storage/table.ts";
import { isSealed, type PersonalKey } from "../kernel/personal-data/crypto.ts";
import { parseEnvelope } from "../kernel/read-model/sealed-rows.ts";
import { BOUNDA_AGGREGATE, PERSONAL_DATA_FORGOTTEN_EVENT } from "../modules/bounda-events.ts";
import type { FieldsRecord } from "../modules/view.ts";

/**
 * A value a read model kept in a field marked `.personal()`, its category, and how many times its
 * person had been forgotten when it was written: only what was written before a later forgetting
 * of its category is theirs no longer.
 */
interface KeptValue {
  readonly value: unknown;
  readonly category: string;
  readonly forgettings: number;
}

/**
 * The categories a `PersonalDataForgotten` forgot, `null` for every one, as one recorded before
 * categories did.
 */
type Forgetting = readonly string[] | null;

export interface SealedFor {
  readonly envelope: PersonalEnvelope;
  readonly key: PersonalKey | null;
}

/**
 * What the apps of one tenant were seen doing with its persons' data, which a tenant's persons
 * share with no other's: the values sealed under each key, the keys, and what the read models kept
 * of each person.
 */
export interface PersonData {
  /**
   * `adapter`, observed: the same object for the same adapter, so the app still tells it apart
   * from another, as the forget ledger's check that it is not the storage does.
   */
  storage(adapter: Adapter): Adapter;
  onPersonalKey(person: string, key: PersonalKey): void;
  onRedacted(person: string, values: readonly unknown[], key: PersonalKey): void;
  /**
   * The values the person's redactions made unreadable, as they read before.
   */
  redactedFor(person: string): readonly unknown[];
  /**
   * The person's key of that fingerprint, as the app held it, `null` when it never did.
   */
  keyOf(person: string, fingerprint: string): PersonalKey | null;
  /**
   * The envelopes of the values sealed under the person's keys, with the key that opens each when
   * the app held it. Not those of the answers remembered under idempotency keys.
   */
  sealedFor(person: string): readonly SealedFor[];
  /**
   * What the read models kept in their personal fields of the person, in a category forgotten
   * since; with `categories`, in one of those alone.
   */
  keptFor(person: string, categories?: readonly string[]): readonly unknown[];
  /**
   * Every person the app sealed a value of, or a read model kept one of.
   */
  persons(): readonly string[];
  /**
   * Everything the read models kept in their personal fields of the person, whatever was forgotten
   * since.
   */
  allKeptFor(person: string): readonly unknown[];
}

/**
 * The text of an error, which may quote anything: what its person's values are is found in the
 * fields they came from, and a whole message would match every other letter that failed alike.
 */
const ERROR_TEXT = new Set(["errorMessage", "errorStack"]);

/**
 * The stores that seal a record of the runtime's own whole under a person's keys, not the values
 * of their fields: a remembered answer holds the caller's key, ids, types and versions, which stay
 * by design, or a rejection's message, left out as `ERROR_TEXT` is.
 */
const SEALED_WHOLE: ReadonlySet<string> = new Set<keyof Storage>(["idempotencyStore"]);

export interface CreatePersonDataFunction {
  (): PersonData;
}

export const createPersonData: CreatePersonDataFunction = () => {
  const keys = new Map<string, Map<string, PersonalKey>>();
  const envelopes = new Map<string, Map<string, PersonalEnvelope>>();
  const kept = new Map<string, KeptValue[]>();
  const forgettings = new Map<string, Forgetting[]>();
  const wrapped = new WeakMap<Adapter, Adapter>();
  const redacted = new Map<string, unknown[]>();

  const observe = (value: unknown, field: string | null, seen: WeakSet<object>): void => {
    if (typeof value !== "object" || value === null || seen.has(value)) return;
    seen.add(value);
    if (isSealed(value)) {
      if (field !== null && ERROR_TEXT.has(field)) return;
      const envelope = value.$personal;
      const sealed = envelopes.get(envelope.person) ?? new Map<string, PersonalEnvelope>();
      sealed.set(envelope.data, envelope);
      envelopes.set(envelope.person, sealed);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) observe(item, field, seen);
      return;
    }
    const record = value as Record<string, unknown>;
    if (
      record.type === PERSONAL_DATA_FORGOTTEN_EVENT &&
      record.aggregateType === BOUNDA_AGGREGATE &&
      typeof record.aggregateId === "string"
    ) {
      const forgot: unknown = Reflect.get(Object(record.payload), "categories");
      forgettings.set(record.aggregateId, [
        ...(forgettings.get(record.aggregateId) ?? []),
        Array.isArray(forgot) ? forgot.map(String) : null,
      ]);
    }
    for (const [name, inner] of Object.entries(record)) observe(inner, name, seen);
  };
  const observeArgs = (args: readonly unknown[]): void => {
    const seen = new WeakSet<object>();
    for (const arg of args) observe(arg, null, seen);
  };

  // Every call on a store, so a value sealed and then removed, as a cancelled command's, is
  // still known.
  const observed = <T extends object>(store: T): T =>
    new Proxy(store, {
      get: (target, property, receiver) => {
        const member: unknown = Reflect.get(target, property, receiver);
        if (typeof member !== "function") return member;
        return (...args: unknown[]) => {
          observeArgs(args);
          return Reflect.apply(member, target, args) as unknown;
        };
      },
    });

  const observedStores = <T extends object>(stores: T): T =>
    Object.fromEntries(
      Object.entries(stores).map(([name, member]) => [
        name,
        typeof member === "object" && member !== null && !SEALED_WHOLE.has(name)
          ? observed(member)
          : member,
      ]),
    ) as T;

  const observedStorage = (storage: Storage): Storage => ({
    ...observedStores(storage),
    forgotten: () => observedStorage(storage.forgotten()),
    transact: (work) => storage.transact((transaction) => work(observedStores(transaction))),
  });

  const keep = (row: Record<string, unknown>, marks: ReadModelMarks): void => {
    observeArgs([row]);
    const person = marks.person === null ? undefined : row[marks.person];
    if (typeof person !== "string") return;
    const values = kept.get(person) ?? [];
    for (const { name, category } of marks.personal) {
      if (row[name] === undefined || row[name] === null) continue;
      // A sealed field holds the JSON of its envelope: known as any other envelope is.
      const envelope = parseEnvelope(row[name]);
      if (envelope !== null) {
        observeArgs([envelope]);
        continue;
      }
      values.push({
        value: row[name],
        category,
        forgettings: forgettings.get(person)?.length ?? 0,
      });
    }
    kept.set(person, values);
  };

  const keptBy = <Row extends object>(table: Table<Row>, marks: ReadModelMarks): Table<Row> => ({
    ...table,
    upsert: async (row) => {
      keep(row as Record<string, unknown>, marks);
      await table.upsert(row);
    },
    insert: async (row) => {
      keep(row as Record<string, unknown>, marks);
      await table.insert(row);
    },
    update: async (where, patch) => {
      const changes = patch as Record<string, unknown>;
      if (marks.personal.some(({ name }) => changes[name] !== undefined)) {
        for (const row of await table.findMany({ where })) {
          keep({ ...(row as Record<string, unknown>), ...changes }, marks);
        }
      }
      await table.update(where, patch);
    },
  });

  const keptIn = <Row extends object>(
    transaction: ReadModelTransaction<Row>,
    marks: ReadModelMarks,
  ): ReadModelTransaction<Row> => ({ ...transaction, table: keptBy(transaction.table, marks) });

  const readModelStorage = <Row extends object>(
    storage: ReadModelStorage<Row>,
    marks: ReadModelMarks,
  ): ReadModelStorage<Row> => ({
    ...storage,
    table: keptBy(storage.table, marks),
    transact: (args) =>
      storage.transact({ ...args, work: (transaction) => args.work(keptIn(transaction, marks)) }),
  });

  const readModelRebuild = <Row extends object>(
    rebuild: ReadModelRebuild<Row>,
    marks: ReadModelMarks,
  ): ReadModelRebuild<Row> => ({
    ...rebuild,
    table: keptBy(rebuild.table, marks),
    transact: (work) => rebuild.transact((transaction) => work(keptIn(transaction, marks))),
  });

  const storage = function observe(adapter: Adapter): Adapter {
    const existing = wrapped.get(adapter);
    if (existing !== undefined) return existing;
    const file = adapter.encryptedFile;
    const observing: Adapter = {
      ...adapter,
      // The adapter the app opens the file through is observed in its place.
      ...(file === undefined
        ? {}
        : { encryptedFile: { ...file, open: async (args) => observe(await file.open(args)) } }),
      createStorage: async () => observedStorage(await adapter.createStorage()),
      createReadModel: async (args) =>
        readModelStorage(await adapter.createReadModel(args), marksOf(args.fields)),
      rebuildReadModel: async (args) =>
        readModelRebuild(await adapter.rebuildReadModel(args), marksOf(args.fields)),
    };
    wrapped.set(adapter, observing);
    return observing;
  };

  const onPersonalKey = (person: string, key: PersonalKey): void => {
    const held = keys.get(person) ?? new Map<string, PersonalKey>();
    held.set(key.fingerprint, key);
    keys.set(person, held);
  };

  // The key a redaction let go opens what it sealed, as a key a forgetting destroyed does.
  const onRedacted = (person: string, values: readonly unknown[], key: PersonalKey): void => {
    onPersonalKey(person, key);
    redacted.set(person, [...(redacted.get(person) ?? []), ...values]);
  };

  return {
    storage,
    onPersonalKey,
    onRedacted,
    redactedFor: (person) => redacted.get(person) ?? [],
    keyOf: (person, fingerprint) => keys.get(person)?.get(fingerprint) ?? null,
    sealedFor: (person) =>
      [...(envelopes.get(person)?.values() ?? [])].map((envelope) => ({
        envelope,
        key: keys.get(person)?.get(envelope.key) ?? null,
      })),
    keptFor: (person, categories) => {
      const since = forgettings.get(person) ?? [];
      return (kept.get(person) ?? [])
        .filter(
          ({ category, forgettings: before }) =>
            (categories === undefined || categories.includes(category)) &&
            since.slice(before).some((forgot) => forgot === null || forgot.includes(category)),
        )
        .map(({ value }) => value);
    },
    persons: () => [...new Set([...envelopes.keys(), ...kept.keys()])],
    allKeptFor: (person) => (kept.get(person) ?? []).map(({ value }) => value),
  };
};

interface ReadModelMarks {
  readonly person: string | null;
  readonly personal: readonly { readonly name: string; readonly category: string }[];
}

const marksOf = (fields: FieldsRecord): ReadModelMarks => {
  const entries = Object.entries(fields);
  return {
    person: entries.find(([, field]) => field.mark === "person")?.[0] ?? null,
    personal: entries
      .filter(([, field]) => field.mark === "personal")
      .map(([name, field]) => ({ name, category: field.category ?? DEFAULT_PERSONAL_CATEGORY })),
  };
};
