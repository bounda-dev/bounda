import type { Adapter } from "../adapter/adapter.ts";
import type { InspectedStore, InspectedTable } from "../adapter/storage/inspection.ts";
import type { SealedValue } from "../adapter/storage/personal-key-store.ts";
import { isSealed } from "../kernel/personal-data/crypto.ts";
import {
  REDACTION_SCRUB_COMMAND,
  type RedactionScrubPayload,
} from "../kernel/personal-data/redaction.ts";
import { openedForSources } from "../kernel/read-model/source-seal.ts";
import { leavesIn, needlesOf } from "../kernel/shared/value-search.ts";
import type { Witness } from "../kernel/witness.ts";
import { openAnywhere } from "./open-anywhere.ts";
import type { PersonData } from "./person-data.ts";
import {
  type FoundValue,
  findIn,
  outsidePlaces,
  type Place,
  placesOfTable,
  rowOfTable,
} from "./places.ts";
import { scopesOf } from "./watched.ts";

/**
 * Where `expectRedacted` found a value a redaction should have made unreadable.
 */
export type RedactedValueFound = FoundValue;

/**
 * What `expectRedacted` rejects with when an old value can still be read. Its message lists every
 * place and says what to do about each kind.
 */
export class NotRedactedError extends Error {
  readonly personId: string;
  readonly found: readonly RedactedValueFound[];

  constructor(personId: string, found: readonly RedactedValueFound[], advice: readonly string[]) {
    super(
      [
        `A value redacted of person "${personId}" can still be read: ${found.length} ${found.length === 1 ? "place holds" : "places hold"} it.`,
        ...found.map(
          ({ value, store, row, field }) => `  - "${value}" in ${store}, ${row}, ${field}`,
        ),
        "What to do:",
        ...advice.map((line) => `  - ${line}`),
      ].join("\n"),
    );
    this.name = "NotRedactedError";
    this.personId = personId;
    this.found = found;
  }
}

/**
 * What `expectRedacted` searches for and where, beyond what it finds on its own.
 */
export interface ExpectRedactedOptions {
  /**
   * More values that must be read nowhere: what was derived from a redacted value, which only the
   * test can name. Against an adapter, these are all it looks for.
   */
  readonly values?: readonly unknown[];
  /**
   * More places to search, each under the name the report gives it: what a test double of a port
   * was sent, a log of your own.
   */
  readonly places?: Readonly<Record<string, unknown>>;
}

/**
 * The app `createTestApp` returned, an app given a witness, a client of either, a Durable Object
 * of a class `witnessObjects` watches, a witness, or an adapter.
 */
export type ExpectRedactedTarget =
  { exportPersonalData(personId: string, ...rest: never[]): Promise<unknown> } | Witness | Adapter;

export interface ExpectRedactedFunction {
  (target: ExpectRedactedTarget, personId: string, options?: ExpectRedactedOptions): Promise<void>;
}

const LOGS_ADVICE =
  "A log entry quotes the value, and a log cannot be corrected: log ids, never the data itself.";

const SPANS_ADVICE =
  "A span carries the value to the tracing backend, where it cannot be corrected: put ids in attributes and errors, never the data itself.";

const OTHERWISE =
  "Find where the value is written in the clear and mark the field it comes from personal(), so a redaction reaches it.";

const SEALED_ADVICE =
  "A value sealed under a key the person still holds reads as the old one: redact that field of its event too, which the person's export lists, or the field of the command it came in.";

const STORE_ADVICE: Readonly<Partial<Record<InspectedStore, string>>> = {
  readModel:
    "A read model keeps the value in the clear: mark the field .personal(), so a redaction writes null over what holds the old value, or project the event that corrects it.",
  events:
    "An event holds the value in a field left unmarked: mark it personal() in the event's payload, or the process state's, so a redaction reaches it.",
  scheduledCommands:
    "A stored command holds the value in a field left unmarked: mark it personal() in the command's payload.",
  deadLetters:
    "A dead letter holds the value in the clear: mark the field of the command's payload personal(), or name the person whose data the failed work read, and keep personal data out of error messages.",
  idempotencyKeys:
    "A remembered answer holds the value outside the person's keys: the command it answered names nobody, so mark the field of its payload the value comes from personal(), or it was kept before answers were sealed and goes when its idempotency key expires.",
  snapshots:
    "A snapshot holds the value from a field left unmarked: mark it personal() where the state's value comes from.",
  subscriberFailures:
    "A subscriber's last failure quotes the value in the clear: mark the field the value comes from personal(), and keep personal data out of error messages.",
};

const REBUILD_ADVICE =
  "A read model that projects an event the redaction reached may keep what it derived from the old value, reformatted or hashed, until the worker has rebuilt it from after the redaction: run the worker (await app.runUntilIdle()) before checking, and keep one running in production.";

// The person's redactions the worker has not settled yet: until it has, a read model that projects
// an event type one reached may hold a copy derived from an old value that no search finds.
const unsettled = async (
  adapters: readonly Adapter[],
  personId: string,
): Promise<readonly RedactedValueFound[]> => {
  const found: RedactedValueFound[] = [];
  for (const adapter of adapters) {
    const storage = await adapter.createStorage();
    try {
      for (const { dedupeKey, command } of await storage.scheduler.list()) {
        if (command.type !== REDACTION_SCRUB_COMMAND) continue;
        const { personId: person, types } = command.payload as RedactionScrubPayload;
        if (person !== personId) continue;
        found.push({
          value: "a copy derived from a redacted value",
          store: "readModel",
          row: `projecting ${types.join(", ")}`,
          field: `not rebuilt since ${dedupeKey}`,
        });
      }
    } finally {
      await storage.close();
    }
  }
  return found;
};

const adviceOf = (store: InspectedStore | null): string =>
  (store === null ? undefined : STORE_ADVICE[store]) ?? OTHERWISE;

const parsed = (text: string): unknown => {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
};

// Every envelope a stored value holds, however deep, a JSON document kept as text included.
const envelopesIn = (value: unknown, into: SealedValue[]): void => {
  if (typeof value === "string") {
    const inner = parsed(value);
    if (inner !== undefined) envelopesIn(inner, into);
    return;
  }
  if (typeof value !== "object" || value === null) return;
  if (isSealed(value)) {
    into.push(value);
    return;
  }
  for (const inner of Object.values(value)) envelopesIn(inner, into);
};

// What an envelope opens to under the keys its person holds now, an envelope sealed inside it
// opened in turn; `undefined` once one of them is gone.
const openedNow = async (
  sealed: SealedValue,
  witness: PersonData,
  held: ReadonlySet<string>,
): Promise<unknown> => {
  const { person, key: fingerprint } = sealed.$personal;
  const heldKey = (of: string, named: string) =>
    held.has(JSON.stringify([of, named])) ? witness.keyOf(of, named) : null;
  const key = heldKey(person, fingerprint);
  if (key === null) return undefined;
  const value = await openAnywhere(key, sealed);
  if (isSealed(value)) return openedNow(value, witness, held);
  const { value: opened, sources } = await openedForSources({
    keys: { forOpen: async (of, named) => heldKey(of, named) },
    open: (inner, under) => openAnywhere(under, inner),
    opened: value,
  });
  return sources.some((source) => source.key === null) ? undefined : opened;
};

// The rows' sealed values the keys held now still open: a value sealed under a key the person
// holds is readable, however it is stored.
const sealedPlaces = async (
  tables: readonly InspectedTable[],
  witness: PersonData,
): Promise<readonly Place[]> => {
  const held = new Set(
    tables
      .filter((table) => table.store === "personalKeys")
      .flatMap((table) =>
        table.rows.map((row) => JSON.stringify([String(row.person), String(row.fingerprint)])),
      ),
  );
  const places: Place[] = [];
  for (const table of tables) {
    for (const [index, row] of table.rows.entries()) {
      for (const [column, value] of Object.entries(row)) {
        if (table.opaque.includes(column)) continue;
        const envelopes: SealedValue[] = [];
        envelopesIn(value, envelopes);
        for (const envelope of envelopes) {
          const opened = await openedNow(envelope, witness, held);
          if (opened === undefined) continue;
          places.push({
            store: table.name,
            row: rowOfTable(table, row, index),
            leaves: leavesIn(opened).map((leaf) => ({
              ...leaf,
              path: [`${column} (sealed)`, ...leaf.path],
            })),
            advice: SEALED_ADVICE,
          });
        }
      }
    }
  }
  return places;
};

/**
 * Checks that what a person's redactions made unreadable can be read nowhere: rejects with a
 * `NotRedactedError` that lists where each value turned up, and what to do about it, and resolves
 * when there is none.
 *
 * Given an app from `createTestApp`, an app given a witness, a client of either, a Durable Object
 * of a class `witnessObjects` watches, or the witness, it looks for every value the app's
 * redactions of the person sealed for good, as each read before, and adds `values`. It searches
 * each table of the storage and of every read model as stored, the forget ledger, every entry the
 * app logged and every span it started, as `expectForgotten` does, each tenant's values in its own
 * places; and it opens every value stored sealed that a key the person, or anyone, still holds
 * opens, so a copy in an event, a command or a read model that was not redacted is found too.
 * Given an adapter, it searches that adapter's tables as stored for `values` alone. Either way it
 * rejects while the worker has not settled a redaction of the person, since a read model that
 * projects an event it reached may hold a copy derived from an old value, reformatted or hashed,
 * until the worker has rebuilt it. A value is matched as `expectForgotten` matches one.
 * Rejects with an `Error` when it has nothing to look for. Works with any test runner.
 */
export const expectRedacted: ExpectRedactedFunction = async (target, personId, options = {}) => {
  let needles = 0;
  const found: RedactedValueFound[] = [];
  const pending: RedactedValueFound[] = [];
  const advice = new Set<string>();
  for (const scope of scopesOf("expectRedacted", target)) {
    const inspected = await Promise.all(scope.adapters.map((adapter) => adapter.inspect()));
    const tables = inspected.flat();
    // A read model's own database keeps no scheduler, and opening storage there would create one.
    pending.push(
      ...(await unsettled(
        scope.adapters.filter((_, index) =>
          inspected[index]?.some((table) => table.store === "scheduledCommands"),
        ),
        personId,
      )),
    );
    const sought = needlesOf({
      values: [...(scope.data?.redactedFor(personId) ?? []), ...(options.values ?? [])],
      personId,
    });
    needles += sought.length;
    if (sought.length === 0) continue;
    const places: Place[] = [
      ...tables.flatMap((table) => placesOfTable(table, adviceOf)),
      ...(scope.data === null ? [] : await sealedPlaces(tables, scope.data)),
      ...(await outsidePlaces({
        logs: scope.logs,
        ledgers: scope.ledgers,
        traces: scope.traces,
        places: options.places,
        advice: { logs: LOGS_ADVICE, spans: SPANS_ADVICE, otherwise: OTHERWISE },
      })),
    ];
    const inScope = findIn(places, sought);
    found.push(...inScope.found);
    for (const line of inScope.advice) advice.add(line);
  }
  if (needles === 0) {
    throw new Error(
      `expectRedacted found no redacted value of "${personId}" to look for: redact a field of theirs first, or pass the old values as values`,
    );
  }
  if (found.length + pending.length > 0) {
    throw new NotRedactedError(
      personId,
      [...pending, ...found],
      pending.length === 0 ? [...advice] : [REBUILD_ADVICE, ...advice],
    );
  }
};
