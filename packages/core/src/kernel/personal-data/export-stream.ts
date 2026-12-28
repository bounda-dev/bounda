import type { ReadModelStorage } from "../../adapter/adapter.ts";
import type { StoredDeadLetter } from "../../adapter/storage/dead-letter-store.ts";
import { DEFAULT_PERSONAL_CATEGORY } from "../../adapter/storage/personal-key-store.ts";
import type { StoredSubscriberFailure } from "../../adapter/storage/subscriber-failure-store.ts";
import type { Clock } from "../../contracts/clock.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import type { ExportOutcome } from "../../modules/audit.ts";
import {
  BOUNDA_AGGREGATE,
  PERSONAL_DATA_REDACTED_EVENT,
  type PersonalDataRedactedPayload,
} from "../../modules/bounda-events.ts";
import { isRetiredType } from "../aggregate/build-aggregates.ts";
import {
  type LetterNames,
  letterUnderCurrentName,
  outcomeUnderCurrentNames,
} from "../aggregate/lineage.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import { scheduledCommandId } from "../command/pipeline.ts";
import {
  letterCommandOf,
  type StoredCommand,
  type StoredCommands,
  scheduledCommandOf,
} from "../command/stored-commands.ts";
import type { AppStorage } from "../events/app-event-store.ts";
import type { Law } from "../laws/law.ts";
import type { ProcessesRuntime } from "../process/build-processes.ts";
import { processOfStream } from "../process/lifecycle.ts";
import type { SealingSource } from "../projection/runner.ts";
import type {
  ReadModelPersonalData,
  ReadModelRuntime,
  ReadModelsRuntime,
} from "../read-model/build-read-models.ts";
import { fingerprintIn, openRow, parseEnvelope } from "../read-model/sealed-rows.ts";
import { createSealingKeyRing } from "../read-model/sealing-keys.ts";
import type { RecipientsRuntime } from "../recipients/build.ts";
import { PersonalDataChangedError } from "../recipients/gate.ts";
import { recipientsOf } from "../recipients/listing.ts";
import { isRecord } from "../shared/merge-fields.ts";
import { keepingUnder } from "./accepted-declaration.ts";
import { openAnswer } from "./answers.ts";
import type { PersonalCategories } from "./categories.ts";
import { commandAsHeld, commandCategoriesOf } from "./command-shapes.ts";
import { openCommandPayload, sealedKeys } from "./commands.ts";
import {
  failureText,
  type HeldText,
  letterText,
  type OpenTextFunction,
  openedText,
  openTextWith,
} from "./errors.ts";
import {
  type Envelopes,
  envelopesIn,
  openedUnder,
  redactedIn,
  sealedCategoriesIn,
} from "./event-store.ts";
import {
  collectPersonalDataExport,
  countPart,
  type ExportedCategories,
  type ExportedCounts,
  type ExportedData,
  type ExportedDeadLetter,
  type ExportedRedaction,
  type ExportedRestricted,
  type ExportedStore,
  type ExportedWithheld,
  NO_EXPORTED_RECORDS,
  PERSONAL_DATA_EXPORT_VERSION,
  type PersonalDataExport,
  type PersonalDataExportHeader,
  type PersonalDataExportPart,
  type PersonalDataExportRecord,
} from "./export.ts";
import { storesUnder } from "./export-laws.ts";
import { withCopiesOfKept } from "./export-restricted.ts";
import { withFreshMarks } from "./fresh-marks.ts";
import { createHeldValues } from "./held-values.ts";
import { personalDataInformation } from "./information.ts";
import { fieldCategory, type PersonalMarks } from "./marks.ts";
import { commandPlaces, textPersons } from "./places.ts";
import { lifecycleStateOf } from "./process-state.ts";
import { restrictedAmong } from "./restricted-reads.ts";
import { processingRestrictionsOf } from "./restriction.ts";
import { categoriesTodayOf, eventMarksOf } from "./stored-marks.ts";
import { checkPersonId } from "./transact.ts";
import { undisclosedUnder } from "./undisclosed.ts";

export interface StreamPersonalDataArgs {
  /**
   * The app's storage, whose event store opens the fields and upcasts the payloads.
   */
  readonly storage: AppStorage;
  readonly aggregates: AggregatesRuntime;
  /**
   * What tells a scheduled command, or its letter, that newer code scheduled, which fails the
   * export whole.
   */
  readonly storedCommands: StoredCommands;
  readonly failureUnderCurrentName: (
    failure: StoredSubscriberFailure,
  ) => Promise<StoredSubscriberFailure>;
  /**
   * Whose state schemas mark the fields their lifecycle events hold.
   */
  readonly processes: Pick<ProcessesRuntime, "byName">;
  // The fingerprint of the app's marks, which an answer sealed under others does not have.
  readonly marks?: string | null;
  // Whose lineages name a dead letter's policy as it reads now.
  readonly policies?: LetterNames["policies"];
  readonly readModels: ReadModelsRuntime;
  /**
   * What the read models' values are opened with.
   */
  readonly sealing: SealingSource;
  readonly clock: Clock;
  /**
   * How many records each read takes: the export holds no more than one page of them at a time.
   */
  readonly batchSize: number;
  readonly categories: PersonalCategories;
  /**
   * The recipients the app declares, which the export lists beside those the store recorded.
   */
  readonly recipients: RecipientsRuntime;
  /**
   * The stores whose keeping is a transfer out of `storage`'s legal regime, which every export
   * lists.
   */
  readonly stores: readonly ExportedStore[];
  readonly personId: string;
  /**
   * The laws the export is asked under, among the app's: it says what these say, and no other's.
   * Every one of them when left out.
   */
  readonly laws?: readonly Law[];
  /**
   * Whether what the export holds back is opened, still marked.
   */
  readonly includeWithheld: boolean;
  /**
   * Runs once the header is read and once each page of records is, every value of the page opened,
   * before anything read for it is handed out; what it throws is the export's failure.
   */
  readonly onPage: () => Promise<void>;
}

// The header, read whole, and every record, each read only as it is asked for.
export interface StreamedExport {
  readonly header: PersonalDataExportHeader;
  readonly records: AsyncGenerator<PersonalDataExportRecord, void, undefined>;
  // Everyone else whose data the values opened in spite of article 15(4) may quote, so far.
  readonly others: () => readonly string[];
}

export interface StreamPersonalDataFunction {
  (args: StreamPersonalDataArgs): Promise<StreamedExport>;
}

// An export's records a page at a time, each page built whole before it is handed on.
interface Pages extends AsyncGenerator<readonly PersonalDataExportRecord[], void, undefined> {}

interface Marked {
  readonly data: ExportedData;
  readonly categories: ExportedCategories;
}

// Every category a field counts in: those what it holds was sealed in, and the one it is in today.
interface CategoriesOfField {
  (field: string): readonly string[];
}

// What of `marked` the export hands out, with what it holds back where a law it is asked under
// never discloses some kinds of data.
interface Disclosing {
  (
    marked: Marked,
    counted: CategoriesOfField,
    // The category the code marks the field in today, and so says what it is; `null` for none.
    declared: (field: string) => string | null,
  ): Marked & { readonly withheld?: readonly ExportedWithheld[] };
}

const NOTHING_MARKED: Marked = { data: {}, categories: {} };

export const WITHHELD_FOR_OTHERS = { reason: "rights-of-others" } as const;

const NEVER_DISCLOSED = { reason: "never-disclosed" } as const;

export const TEXT_FIELDS = ["errorMessage", "errorStack"] as const;

export const ANSWER_FIELDS = ["idempotencyKey", "outcome"] as const;

const markedFields = (marks: PersonalMarks | null, payload: unknown): Marked => {
  if (marks === null || !isRecord(payload)) return NOTHING_MARKED;
  const fields = marks.fields.filter((field) => payload[field] !== undefined);
  return {
    data: Object.fromEntries(fields.map((field) => [field, payload[field]])),
    categories: Object.fromEntries(fields.map((field) => [field, fieldCategory(marks, field)])),
  };
};

// What the marks name, but for a field the store held sealed under someone else, whose data it is,
// and every other field it held sealed under the person: a type retired, or a field no longer
// marked, still holds their data. A sealed field is of the category
// its envelope names, since code that marked it in another may have sealed it; the marks give the
// category only of a value in the clear.
const heldFields = (
  marks: PersonalMarks | null,
  payload: unknown,
  sealed: Envelopes,
  personId: string,
): Marked => {
  if (!isRecord(payload)) return NOTHING_MARKED;
  const theirs = Object.entries(payload).filter(
    ([field]) => (sealed[field]?.person ?? personId) === personId,
  );
  const marked = markedFields(marks, Object.fromEntries(theirs));
  const enveloped = Object.entries(sealed).filter(
    ([field, { person }]) => person === personId && payload[field] !== undefined,
  );
  return {
    data: {
      ...marked.data,
      ...Object.fromEntries(enveloped.map(([field]) => [field, payload[field]])),
    },
    categories: {
      ...marked.categories,
      ...Object.fromEntries(enveloped.map(([field, { category }]) => [field, category])),
    },
  };
};

// Pages by a key no write changes, so a record written or removed meanwhile cannot make another
// one skip a page or repeat; the last page is the first that comes back empty.
async function* paged<Item>(
  read: (after: string | undefined) => Promise<readonly Item[]>,
  keyOf: (item: Item) => string,
  build: (items: readonly Item[]) => Promise<readonly PersonalDataExportRecord[]>,
): Pages {
  let after: string | undefined;
  for (;;) {
    const page = await read(after);
    if (page.length === 0) return;
    yield await build(page);
    after = keyOf(page.at(-1) as Item);
  }
}

// Each item's record, in order, one at a time; an item built as `null` has none.
const built = async <Item>(
  items: readonly Item[],
  build: (item: Item) => Promise<PersonalDataExportRecord | null>,
): Promise<readonly PersonalDataExportRecord[]> => {
  const records: PersonalDataExportRecord[] = [];
  for (const item of items) {
    const record = await build(item);
    if (record !== null) records.push(record);
  }
  return records;
};

// Each read model through its own storage, which may be another adapter's.
async function* exportedRows(
  readModel: string,
  storage: ReadModelStorage,
  { person, personal, primaryKey }: ReadModelPersonalData,
  { fields, layout }: Pick<ReadModelRuntime, "fields" | "layout">,
  sealing: SealingSource,
  personId: string,
  batchSize: number,
  restricted: (categories: ExportedCategories) => ExportedRestricted,
  // `null` where no law the export is asked under holds anything back by its category.
  disclosing: Disclosing | null,
): Pages {
  // Holds the person's keys alone, each read once.
  const keys = createSealingKeyRing({ keys: sealing.keys, fetching: true });
  let after: unknown;
  for (;;) {
    const page = await storage.table.findMany({
      where: {
        [person]: personId,
        ...(after === undefined ? {} : { [primaryKey]: { gt: after } }),
      },
      orderBy: { field: primaryKey, direction: "asc" },
      limit: batchSize,
    });
    const rows: PersonalDataExportRecord[] = [];
    for (const stored of page) {
      // Every value opened, what a forgetting kept included: the export marks it restricted.
      const { row, retainedFields } = await openRow({
        context: { layout, keys },
        stored,
        hideRetained: false,
      });
      const held = personal.filter((field) => row[field] !== undefined);
      const categories = Object.fromEntries(
        held.map((field) => [field, fields[field]?.category ?? DEFAULT_PERSONAL_CATEGORY]),
      );
      const marked = {
        data: Object.fromEntries(held.map((field) => [field, row[field]])),
        categories,
      };
      const sealedIn = new Map<string, readonly (string | null)[]>();
      for (const { field, keyField } of disclosing === null ? [] : layout.personal) {
        const keyText = stored[keyField];
        if (typeof keyText !== "string") continue;
        const envelope = parseEnvelope(stored[field]);
        sealedIn.set(field, [
          await keys.categoryOf(personId, fingerprintIn(keyText)),
          ...(envelope?.$personal.before ?? []),
        ]);
      }
      const disclosed =
        disclosing === null
          ? marked
          : disclosing(
              marked,
              (field) =>
                [categories[field], ...(sealedIn.get(field) ?? [])].filter((name) => name != null),
              (field) => categories[field] ?? null,
            );
      rows.push({
        kind: "row",
        readModel,
        row: {
          key: primaryKey in disclosed.data ? disclosed.data[primaryKey] : row[primaryKey],
          ...disclosed,
          restricted: [...new Set([...restricted(categories), ...retainedFields])],
        },
      });
    }
    yield rows;
    after = page.at(-1)?.[primaryKey];
    // A person field that is the primary key names one row at most, and a range on it would
    // take the place of the person's own value.
    if (page.length < batchSize || person === primaryKey) return;
  }
}

// The version of the person's own stream, whose events are the runtime's about them: read alone,
// however many they are.
const personVersion = async (storage: AppStorage, personId: string): Promise<number> =>
  (
    await storage.eventStore.load({
      aggregateType: BOUNDA_AGGREGATE,
      aggregateId: personId,
      fromVersion: Number.MAX_SAFE_INTEGER,
    })
  ).version;

// The redactions of the person's own stream up to `version`, a window of it at a time.
async function* exportedRedactions(
  storage: AppStorage,
  personId: string,
  version: number,
  batchSize: number,
): Pages {
  for (let from = 1; from <= version; from += batchSize) {
    const { events } = await storage.eventStore.load({
      aggregateType: BOUNDA_AGGREGATE,
      aggregateId: personId,
      fromVersion: from,
      toVersion: Math.min(from + batchSize - 1, version),
    });
    yield events
      .filter((event) => event.type === PERSONAL_DATA_REDACTED_EVENT)
      .map((event) => {
        const redaction: ExportedRedaction = {
          eventId: event.id,
          at: event.timestamp,
          events: (event.payload as PersonalDataRedactedPayload).events.map(({ id, fields }) => ({
            id,
            fields,
          })),
        };
        return { kind: "redaction", redaction };
      });
  }
}

// Resolves once the header is read and `onPage` let it through, so a refusal rejects before
// anything is handed out. What the person's own stream says of them holds for the whole export: a
// change to it since the start, found once the last page is read, rejects it with
// `PersonalDataChangedError`.
export const streamPersonalData: StreamPersonalDataFunction = async ({
  storage,
  aggregates: started,
  storedCommands,
  failureUnderCurrentName,
  processes,
  marks: marksNow = null,
  policies,
  readModels,
  sealing,
  clock,
  batchSize,
  categories,
  recipients,
  stores,
  personId,
  laws = categories.laws,
  includeWithheld,
  onPage,
}) => {
  checkPersonId(personId, "exportPersonalData");
  // A retired type's values are told as the marks the store holds now say, which a walk of other
  // code may have changed since the start; marks that no longer settle one refuse, as a start does.
  const aggregates = await withFreshMarks({ eventStore: storage.eventStore, aggregates: started });
  const exportedAt = clock.now().toISOString();
  // The person's stream before the head: whatever it gains after this, the end finds.
  const before = await personVersion(storage, personId);
  const position = await storage.eventStore.lastPosition();
  const restrictions = processingRestrictionsOf(await storage.persons.restrictions(personId));
  const personKeys = await storage.personalKeys.list(personId);
  const declaration = await storage.acceptedDeclaration.get();
  const information = personalDataInformation({
    categories,
    laws,
    keeping: keepingUnder(declaration, categories),
    keys: personKeys,
    person: await storage.persons.get(personId),
  });
  const exportedCategories = information.categories;
  const header: PersonalDataExportHeader = {
    version: PERSONAL_DATA_EXPORT_VERSION,
    personId,
    exportedAt,
    position,
    ...information,
    restrictions,
    recipients: await recipientsOf({ storage, recipients, categories, personId, laws }),
    stores: storesUnder(stores, laws),
    readModels: Object.values(readModels.byName)
      .filter(({ personalData }) => personalData !== null)
      .map(({ name }) => name),
  };
  const whole = restrictions.some((restriction) => restriction.categories === null);
  const requested = new Set<string>(
    restrictions.flatMap((restriction) => restriction.categories ?? []),
  );
  const kept = new Set<string>(
    Object.entries(exportedCategories)
      .filter(([, category]) => category.restrictedUntil !== null)
      .map(([name]) => name),
  );
  const fieldsIn = (of: ExportedCategories, covers: (category: string) => boolean) =>
    Object.entries(of)
      .filter(([, category]) => whole || covers(category))
      .map(([field]) => field);
  // What a restriction the person asked for covers.
  const requestedFields = (of: ExportedCategories): ExportedRestricted =>
    fieldsIn(of, (category) => requested.has(category));
  // And what a forgetting kept, by category, for a record that does not say its key.
  const restrictedFields = (of: ExportedCategories): ExportedRestricted =>
    fieldsIn(of, (category) => requested.has(category) || kept.has(category));
  // An event says the keys it was opened under, all of the one person it names: what a forgetting
  // kept is restricted only when one of them is a key it kept, so what the person wrote after they
  // came back is not.
  const eventRestricted = (event: StoredEvent, of: ExportedCategories): ExportedRestricted =>
    openedUnder(event).some(({ retained }) => retained === true)
      ? withCopiesOfKept({ event, of, restricted: restrictedFields(of) })
      : requestedFields(of);
  const undisclosed = undisclosedUnder({ categories, laws, recorded: declaration?.kinds });
  // Whether the person has data of a category never disclosed, which text may then quote: by their
  // keys, or by a value met so far, sealed in another category before its field moved. The events
  // and commands that hold their data come before any text.
  let hasUndisclosed =
    undisclosed !== null && personKeys.some(({ category }) => undisclosed.ever(category));
  // Read again before the texts, live as they are: a person's first such value may have come since.
  const metUndisclosed = async (): Promise<void> => {
    if (undisclosed === null || hasUndisclosed) return;
    const now = await storage.personalKeys.list(personId);
    hasUndisclosed = now.some(({ category }) => undisclosed.ever(category));
  };
  const keepsUndisclosed =
    undisclosed !== null && categories.all.some(({ name }) => undisclosed.ever(name));
  // The values held back whose field was, or is, in a category that is disclosed too: a row or a
  // state written from one since the move has it there, and nothing else tells it is that value.
  // One that never moved is where the app says it is, whatever another field says alike.
  const heldValues = createHeldValues(personId);
  const disclosing: Disclosing = (marked, counted, declared) => {
    if (undisclosed === null) return marked;
    const { data } = marked;
    const given = Object.keys(data).filter((field) => data[field] != null);
    // What another category gave a field may be of a kind that one dropped since.
    const own = given.filter((field) =>
      counted(field).some((category) =>
        category === declared(field) ? undisclosed.now(category) : undisclosed.ever(category),
      ),
    );
    const never = (field: string) =>
      declared(field) === null ? undisclosed.ever : undisclosed.now;
    heldValues.add(
      own.filter((field) => !counted(field).every(never(field))).map((field) => data[field]),
    );
    const held = given.filter((field) => own.includes(field) || heldValues.quotedBy(data[field]));
    hasUndisclosed ||= held.length > 0;
    return {
      ...marked,
      data: includeWithheld
        ? data
        : { ...data, ...Object.fromEntries(held.map((field) => [field, null])) },
      withheld: held.map((field) => ({ field, ...NEVER_DISCLOSED })),
    };
  };
  const textRestricted: ExportedRestricted =
    restrictions.length > 0 ? ["errorMessage", "errorStack"] : [];
  // A process's lifecycle event holds the fields its state marks, in that state: a retired
  // process's, those the sets the store recorded for it mark.
  const eventData = (event: StoredEvent): ReturnType<Disclosing> => {
    const process = processOfStream(event.aggregateType);
    const running = process === null ? undefined : processes.byName[process];
    const marks = running === undefined ? eventMarksOf({ aggregates, event }) : running.personal;
    const retired = isRetiredType(aggregates, event.aggregateType, event.type);
    const sealedIn = sealedCategoriesIn(event);
    const today = categoriesTodayOf({ aggregates, event, marks });
    return disclosing(
      heldFields(
        marks,
        process === null ? event.payload : lifecycleStateOf(event.payload),
        envelopesIn(event),
        personId,
      ),
      (field) => [...sealedIn(field), ...today(field)],
      (field) => (!retired && marks?.fields.includes(field) ? fieldCategory(marks, field) : null),
    );
  };
  // Each key read once a page, and let go with it. A stored command's data is read in the shape
  // its command takes now; one newer code stored fails the export whole.
  const opener = () => {
    const keyOf = sealedKeys(storage.personalKeys);
    return {
      openText: openTextWith(keyOf),
      openedData: async (
        stored: StoredCommand,
        payload: unknown,
      ): Promise<{ readonly type: string; readonly data: ReturnType<Disclosing> }> => {
        const of = await storedCommands.of(stored);
        const opened = await openCommandPayload({
          payload,
          places: commandPlaces(stored),
          keys: storage.personalKeys,
          keyOf,
        });
        const held = commandAsHeld({ of, stored, ...opened, person: personId });
        const counted = commandCategoriesOf({ of, envelopes: opened.envelopes, held });
        return {
          type: of?.command.type ?? stored.type,
          data: disclosing(
            heldFields(held.marks, held.payload, held.envelopes, personId),
            counted,
            (field) =>
              !held.unshaped && held.marks?.fields.includes(field)
                ? fieldCategory(held.marks, field)
                : null,
          ),
        };
      },
    };
  };
  // Everyone else whose data a value opened in spite of article 15(4) may quote.
  const others = new Set<string>();
  const restrictedOther = restrictedAmong(storage.persons);
  // What of a value sealed under `sealedUnder` the person gets, as `fields`: all of it when it is
  // sealed under them alone; when it is sealed under someone else too, it may quote their data, so
  // it is held back, reading `null`, unless `includeWithheld` opens it, restricted while one of
  // those others is. So it is when it may quote what a law never discloses, as `quoting` says. A
  // value no key opens any more holds nothing to hold back.
  const shared = async <Opened extends Record<string, unknown>>(
    sealedUnder: readonly string[],
    opened: Opened,
    fields: readonly (keyof Opened & string)[],
    quoting: boolean = hasUndisclosed,
  ): Promise<{
    readonly values: { readonly [Field in keyof Opened]: Opened[Field] | null };
    readonly withheld: readonly ExportedWithheld[];
    readonly restricted: ExportedRestricted;
  }> => {
    const elsewhere = sealedUnder.filter((person) => person !== personId);
    const held = fields.filter((field) => opened[field] !== null);
    const withheld = held.flatMap((field) => [
      ...(elsewhere.length === 0 ? [] : [{ field, ...WITHHELD_FOR_OTHERS }]),
      ...(quoting ? [{ field, ...NEVER_DISCLOSED }] : []),
    ]);
    if (withheld.length === 0) return { values: opened, withheld, restricted: [] };
    if (!includeWithheld) {
      return {
        values: { ...opened, ...Object.fromEntries(held.map((field) => [field, null])) },
        withheld,
        restricted: [],
      };
    }
    for (const person of elsewhere) others.add(person);
    const restricted = await Promise.all(elsewhere.map((person) => restrictedOther(person)));
    return { values: opened, withheld, restricted: restricted.includes(true) ? held : [] };
  };
  // An error's text, opened, as the person gets it.
  const exportedText = async (
    openText: OpenTextFunction,
    sealedUnder: readonly string[],
    text: HeldText,
  ) =>
    shared(
      sealedUnder,
      { ...(await openedText(openText, text)) },
      text.errorStack === undefined ? ["errorMessage"] : TEXT_FIELDS,
    );
  // A letter's error text is the person's only when it is sealed under them: one listed for the
  // persons its payload names keeps whatever its own `person` holds.
  const exportedLetter = async (
    { openText, openedData }: ReturnType<typeof opener>,
    letter: StoredDeadLetter,
  ): Promise<ExportedDeadLetter> => {
    const sealedUnder = textPersons(letter);
    const theirs = sealedUnder.includes(personId);
    // Before the text, which may quote what it holds.
    const { withheld = [], ...data } =
      letter.kind === "scheduled"
        ? (await openedData(letterCommandOf(letter), letter.payload)).data
        : disclosing(
            NOTHING_MARKED,
            () => [],
            () => null,
          );
    const text = theirs ? await exportedText(openText, sealedUnder, letterText(letter)) : null;
    return {
      id: letter.id,
      kind: letter.kind,
      handler: letterUnderCurrentName({ aggregates, processes, policies }, letter).handler,
      ...text?.values,
      ...data,
      restricted: [
        ...new Set([
          ...restrictedFields(data.categories),
          ...(theirs
            ? textRestricted.filter(
                (field) => field === "errorMessage" || letter.errorStack !== undefined,
              )
            : []),
          ...(text?.restricted ?? []),
        ]),
      ],
      withheld: [...withheld, ...(text?.withheld ?? [])],
    };
  };

  const exportedEvent = (event: StoredEvent): PersonalDataExportRecord => {
    const data = eventData(event);
    return {
      kind: "event",
      event: {
        id: event.id,
        type: event.type,
        aggregateType: event.aggregateType,
        aggregateId: event.aggregateId,
        version: event.version,
        position: event.position,
        timestamp: event.timestamp,
        ...data,
        restricted: eventRestricted(event, data.categories),
        redacted: redactedIn(event).filter((field) => field in data.data),
      },
    };
  };

  // The person's events up to the head the header names.
  async function* eventPages(): Pages {
    let afterPosition = 0;
    for (;;) {
      const page = (
        await storage.eventStore.readByPerson({ person: personId, afterPosition, limit: batchSize })
      ).filter((event) => event.position <= position);
      yield page.map(exportedEvent);
      if (page.length < batchSize) return;
      afterPosition = (page.at(-1) as StoredEvent).position;
    }
  }

  const scheduledPages = (): Pages =>
    paged(
      (after) => storage.scheduler.listByPerson({ person: personId, after, limit: batchSize }),
      ({ dedupeKey }) => dedupeKey,
      (entries) => {
        const { openedData } = opener();
        return built(entries, async (entry) => {
          const { type, data } = await openedData(scheduledCommandOf(entry), entry.command.payload);
          return {
            kind: "scheduledCommand",
            scheduledCommand: {
              commandId: scheduledCommandId(entry.dedupeKey) ?? entry.dedupeKey,
              type,
              executeAt: entry.executeAt,
              ...(entry.scheduledAt === undefined ? {} : { scheduledAt: entry.scheduledAt }),
              ...data,
              restricted: restrictedFields(data.categories),
            },
          };
        });
      },
    );

  const letterPages = (): Pages =>
    paged(
      (after) =>
        storage.deadLetterStore.listByPerson({ person: personId, after, limit: batchSize }),
      ({ id }) => id,
      async (letters) => {
        const opening = opener();
        await metUndisclosed();
        return built(letters, async (letter) => ({
          kind: "deadLetter",
          deadLetter: await exportedLetter(opening, letter),
        }));
      },
    );

  // One row per subscriber: few enough to read whole, as one page.
  const failuresPage = async (): Promise<readonly PersonalDataExportRecord[]> => {
    const { openText } = opener();
    const failures = await storage.subscriberFailures.list();
    await metUndisclosed();
    return built(failures, async (stored) => {
      const sealedUnder = textPersons(stored);
      if (!sealedUnder.includes(personId)) return null;
      const failure = await failureUnderCurrentName(stored);
      const text = await exportedText(openText, sealedUnder, failureText(stored));
      return {
        kind: "subscriberFailure",
        subscriberFailure: {
          subscriber: failure.subscriber,
          eventId: failure.eventId,
          eventType: failure.eventType,
          errorMessage: text.values.errorMessage,
          ...(text.values.errorStack === undefined ? {} : { errorStack: text.values.errorStack }),
          restricted: [
            ...new Set([
              ...textRestricted.filter(
                (field) => field === "errorMessage" || failure.errorStack !== undefined,
              ),
              ...text.restricted,
            ]),
          ],
          withheld: text.withheld,
        },
      };
    });
  };

  // An answer a key it is sealed under no longer opens holds nothing to hand out. One kept before
  // keys were filed by their HMAC holds no key of its own, and is filed under it in the clear.
  const answerPages = (): Pages => {
    const now = clock.now();
    return paged(
      (after) =>
        storage.idempotencyStore.listByPerson({ person: personId, now, after, limit: batchSize }),
      ({ key }) => key,
      async (records) => {
        await metUndisclosed();
        return built(records, async (record) => {
          const remembered = await openAnswer({
            keys: storage.personalKeys,
            atRest: storage.atRest,
            record,
          });
          if (remembered === null) return null;
          const opened = await shared(
            record.persons.map(({ person }) => person),
            {
              idempotencyKey: remembered.key ?? record.key,
              outcome: outcomeUnderCurrentNames(aggregates, remembered.outcome),
            },
            ANSWER_FIELDS,
            // Sealed under other marks, it may quote what these mark, under no key that says so.
            hasUndisclosed || (keepsUndisclosed && (remembered.marks ?? null) !== marksNow),
          );
          return {
            kind: "answer",
            answer: {
              idempotencyKey: opened.values.idempotencyKey,
              expiresAt: record.expiresAt,
              outcome: opened.values.outcome,
              restricted: [
                ...new Set([...(restrictions.length > 0 ? ["outcome"] : []), ...opened.restricted]),
              ],
              withheld: opened.withheld,
            },
          };
        });
      },
    );
  };

  async function* rowPages(): Pages {
    for (const { name, storage: rowsStorage, personalData, fields, layout } of Object.values(
      readModels.byName,
    )) {
      if (personalData === null) continue;
      yield* exportedRows(
        name,
        rowsStorage,
        personalData,
        { fields, layout },
        sealing,
        personId,
        batchSize,
        requestedFields,
        undisclosed === null ? null : disclosing,
      );
    }
  }

  async function* pages(): Pages {
    yield* exportedRedactions(storage, personId, before, batchSize);
    yield* eventPages();
    yield* scheduledPages();
    yield* letterPages();
    yield await failuresPage();
    yield* answerPages();
    yield* rowPages();
  }

  // Each page is built whole, every key and restriction it opens read, before `onPage` runs, so
  // nothing read for it is handed out unchecked; a page with nothing to hand out needs no check.
  async function* records(): AsyncGenerator<PersonalDataExportRecord, void, undefined> {
    for await (const page of pages()) {
      if (page.length === 0) continue;
      await onPage();
      yield* page;
    }
    const after = await personVersion(storage, personId);
    if (after !== before) throw new PersonalDataChangedError(personId, before, after);
  }

  await onPage();
  return { header, records: records(), others: () => [...others] };
};

async function* exportParts({
  header,
  records,
}: StreamedExport): AsyncGenerator<PersonalDataExportPart, void, undefined> {
  yield { kind: "header", header };
  yield* records;
}

export interface ExportPersonalDataFunction {
  (args: StreamPersonalDataArgs): Promise<PersonalDataExport>;
}

export const exportPersonalData: ExportPersonalDataFunction = async (args) =>
  collectPersonalDataExport(exportParts(await streamPersonalData(args)));

export interface RecordedExportArgs {
  readonly streamed: StreamedExport;
  readonly record: (
    outcome: ExportOutcome,
    error: unknown,
    counts: ExportedCounts,
  ) => Promise<void>;
  readonly onError: (error: unknown) => void;
}

export interface RecordedExportFunction {
  (args: RecordedExportArgs): Promise<AsyncGenerator<PersonalDataExportPart, void, undefined>>;
}

async function* ended(
  { streamed: { header, records }, record, onError }: RecordedExportArgs,
  started: ExportedCounts,
): AsyncGenerator<PersonalDataExportPart, void, undefined> {
  let counts = started;
  let outcome: ExportOutcome = "cancelled";
  let failure: unknown;
  try {
    yield { kind: "header", header };
    for await (const part of records) {
      counts = countPart(counts, part);
      yield part;
    }
    outcome = "ok";
  } catch (error) {
    outcome = "failed";
    failure = error;
    onError(error);
    throw error;
  } finally {
    await record(outcome, failure, counts);
  }
}

// Recorded `started` before the header is handed out, so an export its reader leaves unread, or
// whose process dies, is recorded all the same; then however the reading ends, with what was
// handed out by then: whole, failed, or stopped by its reader. A record that fails rejects in place
// of what it records, as `recorded` does.
export const recordedExport: RecordedExportFunction = async (args) => {
  const started = countPart(NO_EXPORTED_RECORDS, { kind: "header", header: args.streamed.header });
  await args.record("started", undefined, started);
  return ended(args, started);
};
