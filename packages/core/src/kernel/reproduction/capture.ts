import type { z } from "zod";
import type { StoredDeadLetter } from "../../adapter/storage/dead-letter-store.ts";
import type { EventStore } from "../../adapter/storage/event-store.ts";
import type { StoredEvent, StreamIdentity } from "../../contracts/event.ts";
import type { RestrictionBasis } from "../../modules/personal-data.ts";
import { storedTypeOf } from "../aggregate/as-stored.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import { holderOf, shapeRuntimeOf, withHolder } from "../aggregate/stored-types.ts";
import { keepingUnread, unreadOf } from "../aggregate/unread.ts";
import { letterCommandOf } from "../command/stored-commands.ts";
import { olderCommandShapeOf } from "../personal-data/command-shapes.ts";
import { openCommandPayload } from "../personal-data/commands.ts";
import { envelopesIn, withoutRetained } from "../personal-data/event-store.ts";
import type { PersonalMarks } from "../personal-data/marks.ts";
import { type OlderShape, olderShapeOf } from "../personal-data/older-shapes.ts";
import { commandPlaces } from "../personal-data/places.ts";
import { statePersonOf } from "../personal-data/process-state.ts";
import { opensRequested } from "../personal-data/refusal.ts";
import { eventMarksOf } from "../personal-data/stored-marks.ts";
import type { PersonalKeys } from "../personal-data/wrapped-keys.ts";
import { PROCESS_EVENTS, processAggregateType, processOfStream } from "../process/lifecycle.ts";
import { type AsBackfilledArgs, asBackfilled } from "../samples/as-backfilled.ts";
import { payloadPersonOf } from "../samples/capture.ts";
import { isRecord } from "../shared/merge-fields.ts";
import {
  REPRODUCTION_FORMAT,
  REPRODUCTION_VERSION,
  type ReproducedEvent,
  type ReproducedLetter,
  type Reproduction,
} from "./format.ts";
import { createStandIns, namesId } from "./stand-ins.ts";
import { type ValueShape, valueShapeOf } from "./value-shape.ts";

export interface KnownPersonsArgs {
  readonly texts: readonly string[];
  /**
   * Parts of longer texts, thousands in a long history.
   */
  readonly words: readonly string[];
}

export interface KnownPersonsFunction {
  /**
   * Which of them are the id of a person the store knows.
   */
  (args: KnownPersonsArgs): Promise<ReadonlySet<string>>;
}

export interface ReproducibleLetter extends StoredDeadLetter {
  readonly kind: ReproducedLetter["kind"];
}

export interface CreateReproductionCaptureArgs {
  readonly letter: ReproducibleLetter;
  /**
   * The events as stored, under their current names, with their personal fields opened.
   */
  readonly eventStore: Pick<EventStore, "load" | "readByPerson">;
  readonly aggregates: AggregatesRuntime;
  readonly keys: PersonalKeys;
  readonly restricted: (person: string) => Promise<boolean>;
  /**
   * The basis the failed handler processes restricted data on, which it read all the same.
   */
  readonly basis: RestrictionBasis | undefined;
  readonly known: KnownPersonsFunction;
  /**
   * Given each person whose data is read, as it is read.
   */
  readonly persons: Set<string>;
}

export interface CapturedReproduction {
  readonly reproduction: Reproduction;
  /**
   * The fields whose value is another in the file, `customer.CustomerRegistered.email`: the personal
   * ones, and any that holds the same as one.
   */
  readonly personal: readonly string[];
}

export interface ReproductionCapture {
  /**
   * Takes in the stream the file calls `stream`; `false` when the store held nothing of it by the
   * time of the failure, or it was taken already.
   */
  add(stream: StreamIdentity): Promise<boolean>;
  reproduction(ports: Reproduction["ports"]): CapturedReproduction;
  /**
   * An error's message as the replay would word it: in each way, the likeliest first, where a short
   * value it quotes may be a word of its own.
   */
  messages(production: string): readonly [string, ...string[]];
}

export interface CreateReproductionCaptureFunction {
  (args: CreateReproductionCaptureArgs): Promise<ReproductionCapture>;
}

// A payload, or the state a process's event carries, before anything stands in for what it holds.
interface Held {
  readonly fields: unknown;
  readonly personal: ReadonlySet<string>;
  // Those that read as `null`, as what the app keeps from a handler does.
  readonly withheld: ReadonlySet<string>;
  readonly shape: ValueShape;
  readonly persons: readonly string[];
}

interface PickedEvent {
  readonly event: StoredEvent;
  readonly type: string;
  readonly held: Held | null;
}

const FEW_DIGITS = /^\d{1,5}$/;
// Up to here a number is an amount that some person's id may be by chance.
const LARGEST_AMOUNT = 99_999_999;

// Every text in a value that may be a person's id: under a key that names an id, any.
const idsIn = (value: unknown, isId: boolean, into: Set<string>): Set<string> => {
  if (typeof value === "string" || typeof value === "number") {
    const text = String(value);
    const isQuantity = typeof value === "number" ? value <= LARGEST_AMOUNT : FEW_DIGITS.test(value);
    if (text !== "" && (isId || !isQuantity)) into.add(text);
  } else if (Array.isArray(value)) for (const item of value) idsIn(item, isId, into);
  else if (isRecord(value)) {
    for (const [key, item] of Object.entries(value)) {
      idsIn(key, false, into);
      idsIn(item, namesId(key), into);
    }
  }
  return into;
};

// A UUID is one part of an id, however many hyphens it has, and Latin letters are apart from those
// of a script written without spaces.
const PARTS =
  /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[\p{Script=Latin}\p{M}\d]+|(?:(?!\p{Script=Latin}|\d)[\p{L}\p{M}\p{N}])+/giu;
// An id of more is looked for whole alone: every stretch of a long text would be too many.
const MOST_PARTS = 12;
const MOST_SPACED_PARTS = 5;
const SPACE = /\s/;

// Sign by sign, since a text that quotes a URL may hold a `%` of its own.
const decoded = (text: string): string =>
  text.replace(/(?:%[0-9a-f]{2})+/gi, (signs) => {
    try {
      return decodeURIComponent(signs);
    } catch {
      return signs;
    }
  });

// Every stretch of a text that may be an id written in it, whatever is around it: an id may hold
// any sign itself, so none tells where it ends.
const stretchesOf = (text: string): readonly string[] => {
  const parts = [...text.matchAll(PARTS)].map(({ 0: part, index }) => ({
    from: index,
    to: index + part.length,
  }));
  return parts.flatMap(({ from }, first) =>
    parts
      .slice(first, first + MOST_PARTS)
      .map(({ to }) => text.slice(from, to))
      .filter((stretch, index) => index < MOST_SPACED_PARTS || !SPACE.test(stretch)),
  );
};

// An accent is written composed or apart, as a file's name has it.
const wordsIn = (text: string): readonly string[] =>
  [...new Set([text, decoded(text)])]
    .flatMap((written) => [written, ...stretchesOf(written)])
    .flatMap((word) => [word, word.toLowerCase()])
    .flatMap((word) => [word, word.normalize("NFC"), word.normalize("NFD")])
    .filter((word) => word !== text && !FEW_DIGITS.test(word));

// How many of a person's events are read at once.
const PERSON_BATCH = 500;

interface HeldArgs {
  /**
   * Whether only its copies matter, as it is not itself in the file.
   */
  readonly isApart?: boolean;
  readonly fields: unknown;
  readonly sealed: readonly string[];
  readonly marks: PersonalMarks | null;
  readonly shape: OlderShape | null;
  readonly personIn: AsBackfilledArgs["personIn"];
  readonly schema: z.ZodType | null;
  readonly named: readonly (string | null | undefined)[];
  // The fields a forgetting kept, which no handler reads.
  readonly retained: readonly string[];
}

// What the runtime writes beside a process's state that names no one.
const NAMING: ReadonlySet<string> = new Set([
  "eventType",
  "aggregateType",
  "field",
  "deadline",
  "at",
  "timeoutAt",
  "errorName",
  "errorCode",
]);

/**
 * Gathers what a failed handler read, stream by stream, up to its failure: the letter's own first,
 * then each its replay asks for. Whatever a mark, in force or recorded, makes personal, sealed or
 * still in the clear, never leaves it, only what stands in for it.
 */
export const createReproductionCapture: CreateReproductionCaptureFunction = async ({
  letter,
  eventStore,
  aggregates,
  keys,
  restricted,
  basis,
  known,
  persons,
}) => {
  const standIns = createStandIns({ now: new Date(letter.lastFailedAt) });
  const looked = new Set<string>();
  const lookedWords = new Set<string>();
  // Whoever the capture names, and those of them whose events it went through.
  const named = new Set<string>();
  const searched = new Set<string>();
  const personal = new Set<string>();
  const taken = new Set<string>();
  const picked: PickedEvent[] = [];
  const failedAt = Date.parse(letter.lastFailedAt);

  const name = (person: string): void => {
    named.add(person);
    standIns.person(person);
  };

  const fieldsOf = ({ fields, personal: marked, withheld, shape }: Held): unknown =>
    isRecord(fields)
      ? Object.fromEntries(
          Object.entries(fields).map(([field, value]) => {
            if (!marked.has(field)) return [field, standIns.clean(value, field, shape.at(field))];
            return [
              field,
              withheld.has(field) ? null : standIns.value(value, shape.at(field), field),
            ];
          }),
        )
      : standIns.clean(fields);

  // A record names persons no mark tells of, such as who referred a customer.
  const findPersons = async (records: readonly unknown[], areIds = false): Promise<void> => {
    const texts = new Set<string>();
    for (const record of records) idsIn(record, areIds, texts);
    const fresh = [...texts].filter((text) => !looked.has(text));
    for (const text of fresh) looked.add(text);
    const words = [...new Set(fresh.flatMap(wordsIn))].filter(
      (word) => !looked.has(word) && !lookedWords.has(word),
    );
    for (const word of words) lookedWords.add(word);
    if (fresh.length === 0) return;
    for (const person of await known({ texts: fresh, words })) name(person);
  };

  const heldOf = async (args: HeldArgs): Promise<Held> => {
    const { fields, marks, shape, personIn } = args;
    const backfilled = asBackfilled({ held: fields, marks, shape, personIn });
    const cleared = isRecord(fields)
      ? Object.keys(fields).filter(
          (field) =>
            fields[field] !== null && isRecord(backfilled.held) && backfilled.held[field] === null,
        )
      : [];
    let isRestricted = false;
    const of = [...args.named, ...backfilled.persons].filter(
      (person) => person !== null && person !== undefined,
    );
    for (const person of of) {
      persons.add(person);
      standIns.person(person);
      isRestricted ||= await restricted(person);
    }
    const marked = new Set([...args.sealed, ...cleared]);
    const held: Held = {
      fields,
      personal: marked,
      withheld:
        isRestricted && !opensRequested(basis)
          ? marked
          : new Set(basis === undefined ? args.retained : []),
      shape: valueShapeOf(args.schema),
      persons: of,
    };
    // Every value is given what stands in for it before any record is written out, so the copies an
    // earlier record holds are found too.
    for (const [field, value] of isRecord(fields) ? Object.entries(fields) : []) {
      if (!marked.has(field)) continue;
      if (args.isApart === true) standIns.copied(value, held.shape.at(field));
      else standIns.value(value, held.shape.at(field), field);
    }
    return held;
  };

  // Those no mark makes personal whose value is one all the same, and so is another in the file.
  const equalIn = (held: Held | null, of: string): readonly string[] =>
    held === null
      ? []
      : Object.entries(unmarkedOf(held) ?? {})
          .filter(([field, value]) => standIns.holdsValue(value, held.shape.at(field)))
          .map(([field]) => `${of}.${field}`);

  const unmarkedOf = ({ fields, personal: marked }: Held): unknown =>
    isRecord(fields)
      ? Object.fromEntries(Object.entries(fields).filter(([field]) => !marked.has(field)))
      : fields;

  const heldInEvent = async (event: StoredEvent, isApart = false): Promise<Held | null> => {
    const fields = holderOf(event);
    if (fields === null) return null;
    const runtime = shapeRuntimeOf({ aggregates, event });
    const envelopes = envelopesIn(event);
    const readable = holderOf(withoutRetained(event));
    return heldOf({
      isApart,
      fields,
      sealed: Object.keys(envelopes),
      retained: Object.keys(envelopes).filter(
        (field) => fields[field] !== null && readable?.[field] === null,
      ),
      marks: runtime === null ? eventMarksOf({ aggregates, event }) : runtime.personal,
      shape: olderShapeOf({ event, aggregates }),
      personIn:
        processOfStream(event.aggregateType) === null
          ? payloadPersonOf(event.aggregateId)
          : (state, marks) => statePersonOf({ marks, state, instanceId: event.aggregateId }),
      schema: runtime?.schema ?? null,
      named: [event.person, ...Object.values(envelopes).map(({ person }) => person)],
    });
  };

  // What was captured may quote a value whose marked original is in a stream the handler never
  // read: only the person's own events tell it is personal. The persons those name in turn are not
  // gone through, or it would read the whole store.
  const searchNamed = async (): Promise<boolean> => {
    const fresh = [...named].filter((person) => !searched.has(person));
    for (const person of fresh) {
      searched.add(person);
      let afterPosition = 0;
      for (;;) {
        const events = await eventStore.readByPerson(
          keepingUnread({ person, afterPosition, limit: PERSON_BATCH }),
        );
        if (events.some((event) => Object.keys(envelopesIn(event)).length > 0)) persons.add(person);
        // One that cannot be read is no reason to refuse a capture whose handler did not read it.
        for (const event of events) {
          if (unreadOf(event) === undefined) await heldInEvent(event, true);
        }
        const last = events.at(-1);
        if (last === undefined) break;
        afterPosition = last.position;
      }
    }
    return fresh.length > 0;
  };

  const pick = async (event: StoredEvent): Promise<PickedEvent> => {
    const { actor } = event.metadata;
    if (actor !== undefined) name(actor);
    const { correlationId, causationId } = event.metadata;
    await findPersons([event.aggregateId, correlationId, causationId], true);
    const type = storedTypeOf(event);
    const held = await heldInEvent(event);
    await findPersons([held === null ? event.payload : unmarkedOf(held)]);
    if (held === null) return { event, type, held };
    held.persons.forEach(name);
    for (const field of held.personal) {
      personal.add(`${event.aggregateType}.${event.type}.${field}`);
    }
    return { event, type, held };
  };

  const processStream =
    letter.kind === "process"
      ? {
          aggregateType: processAggregateType(letter.handler),
          aggregateId: letter.instanceId ?? letter.aggregateId,
        }
      : null;
  // The position of the failure, when its process recorded it: what other streams held by then is
  // told exactly, where two clocks could not.
  let failedPosition: number | null = null;

  const take = async (stream: StreamIdentity): Promise<boolean> => {
    const { events } = await eventStore.load(stream);
    const [first] = events;
    if (first === undefined) return false;
    const id = JSON.stringify([first.aggregateType, first.aggregateId]);
    if (taken.has(id)) return false;
    taken.add(id);
    if (stream === processStream) {
      failedPosition =
        events.findLast(
          ({ type, payload, timestamp }) =>
            type === PROCESS_EVENTS.failed &&
            isRecord(payload) &&
            payload.letterId === letter.id &&
            // A retry that failed on something else left the letter's failure newer than its event.
            Date.parse(timestamp) >= failedAt,
        )?.position ?? null;
    }
    const by = events.filter(
      ({ id: eventId, position, timestamp }) =>
        eventId === letter.eventId ||
        (failedPosition === null ? Date.parse(timestamp) <= failedAt : position <= failedPosition),
    );
    // Whom the stream names only later is as much a person in what it held by then.
    for (const { person } of events) if (typeof person === "string") name(person);
    for (const event of by) picked.push(await pick(event));
    return by.length > 0;
  };

  for (const person of [letter.person, letter.statePerson, ...(letter.readPersons ?? [])]) {
    if (person === null || person === undefined) continue;
    persons.add(person);
    name(person);
  }
  await findPersons([letter.aggregateId, letter.instanceId], true);
  if (processStream !== null) await take(processStream);
  await take(letter);

  const command = async (): Promise<Held | null> => {
    if (letter.kind !== "scheduled") return null;
    const stored = letterCommandOf(letter);
    const of = aggregates.commandLineage.get(stored.type);
    const { payload, envelopes, opened } = await openCommandPayload({
      payload: letter.payload,
      places: commandPlaces(stored),
      keys,
    });
    const sealed = Object.keys(envelopes);
    const held = await heldOf({
      fields: payload,
      sealed,
      retained: opened.some(({ retained }) => retained === true) ? sealed : [],
      marks: of?.command.personal ?? null,
      shape: of === undefined ? null : olderCommandShapeOf({ of, stored }),
      personIn: payloadPersonOf(letter.aggregateId),
      schema: of?.command.schema ?? null,
      named: (letter.persons ?? []).map(({ person }) => person),
    });
    await findPersons([unmarkedOf(held)]);
    held.persons.forEach(name);
    for (const field of held.personal) personal.add(`${stored.type}.${field}`);
    return held;
  };
  const payload = await command();
  await searchNamed();

  const reproduction = (ports: Reproduction["ports"]): CapturedReproduction => {
    const inOrder = picked.toSorted((a, b) => a.event.position - b.event.position);
    const seeds = new Map(inOrder.map(({ event }, index) => [event.id, `seed-${index + 1}`]));
    const id = (stored: string): string => seeds.get(stored) ?? standIns.text(stored);
    const lifecycle = (value: unknown): unknown =>
      Array.isArray(value)
        ? value.map(lifecycle)
        : typeof value === "string"
          ? id(value)
          : standIns.clean(value);
    const payloadOf = ({ event, held }: PickedEvent): unknown => {
      const fields = held === null ? null : fieldsOf(held);
      if (processOfStream(event.aggregateType) === null) {
        return held === null ? standIns.clean(event.payload) : fields;
      }
      const beside = Object.fromEntries(
        Object.entries(isRecord(event.payload) ? event.payload : {}).map(([key, value]) => [
          key,
          NAMING.has(key) ? value : key === "state" ? null : lifecycle(value),
        ]),
      );
      return held === null
        ? beside
        : withHolder({ aggregateType: event.aggregateType, payload: beside }, fields);
    };
    const events = inOrder.map((each): ReproducedEvent => {
      const { aggregateType, aggregateId, timestamp, metadata } = each.event;
      const { correlationId, causationId, depth, system, actor, schemaVersion } = metadata;
      return {
        aggregateType,
        aggregateId: standIns.text(aggregateId),
        type: each.type,
        schemaVersion,
        timestamp,
        payload: payloadOf(each),
        metadata: {
          correlationId: id(correlationId),
          causationId: id(causationId),
          depth,
          system,
          actor: actor === undefined ? undefined : standIns.person(actor),
        },
      };
    });
    const reproduced: Reproduction = {
      format: REPRODUCTION_FORMAT,
      version: REPRODUCTION_VERSION,
      letter: {
        id: letter.id,
        kind: letter.kind,
        handler: letter.handler,
        eventId: id(letter.eventId),
        eventType: letter.eventType,
        aggregateType: letter.aggregateType,
        aggregateId: standIns.text(letter.aggregateId),
        instanceId: letter.instanceId === undefined ? undefined : standIns.text(letter.instanceId),
        errorType: letter.errorType,
        errorName: letter.errorName,
        errorCode: letter.errorCode,
        attempts: letter.attempts,
        firstFailedAt: letter.firstFailedAt,
        lastFailedAt: letter.lastFailedAt,
        payload: payload === null ? undefined : fieldsOf(payload),
        schemaVersion: letter.schemaVersion,
        scheduledAt: letter.scheduledAt,
      },
      ports,
      events,
    };
    return {
      // As it is written to a file: what is `undefined` is not there.
      reproduction: JSON.parse(JSON.stringify(reproduced)) as Reproduction,
      personal: [
        ...new Set([
          ...personal,
          ...picked.flatMap(({ event, held }) =>
            equalIn(held, `${event.aggregateType}.${event.type}`),
          ),
          ...equalIn(payload, letterCommandOf(letter).type),
        ]),
      ].sort(),
    };
  };

  return {
    add: async ({ aggregateType, aggregateId }) => {
      const isTaken = await take({ aggregateType, aggregateId: standIns.original(aggregateId) });
      // What a new person's values replace changes the file, so it is replayed again.
      return (await searchNamed()) || isTaken;
    },
    reproduction,
    messages: (production) => [
      // Its own words may be a personal value by chance.
      production,
      standIns.message(production),
      standIns.otherMessage(production),
      standIns.text(production),
      String(standIns.clean(production)),
    ],
  };
};
