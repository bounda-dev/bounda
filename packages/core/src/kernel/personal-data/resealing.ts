import type { z } from "zod";
import type { StorageTransaction } from "../../adapter/adapter.ts";
import { codePointOrder } from "../../adapter/sql/order.ts";
import {
  DEFAULT_PERSONAL_CATEGORY,
  type SealedValue,
  type StoredPersonalKey,
} from "../../adapter/storage/personal-key-store.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import {
  BOUNDA_AGGREGATE,
  PERSONAL_DATA_FORGOTTEN_EVENT,
  type PersonalDataForgottenPayload,
} from "../../modules/bounda-events.ts";
import { contextOf } from "../aggregate/as-stored.ts";
import { everyAggregate, isRetiredType } from "../aggregate/build-aggregates.ts";
import type { AggregatesRuntime, ShapeRuntime } from "../aggregate/runtime.ts";
import { stateHistoryOf, withHolder } from "../aggregate/stored-types.ts";
import { upcastPayload } from "../aggregate/upcasting.ts";
import type { ProcessesRuntime } from "../process/build-processes.ts";
import {
  PROCESS_STATE_EVENTS,
  processAggregateType,
  processOfStream,
} from "../process/lifecycle.ts";
import { digest } from "../read-model/fingerprint.ts";
import { isRecord } from "../shared/merge-fields.ts";
import {
  categoryOf,
  createDisposableKey,
  isSealed,
  type PersonalKey,
  seal,
  unseal,
} from "./crypto.ts";
import { fieldCategory, type PersonalMarks, personNamedBy } from "./marks.ts";
import { type RedactedFeeds, redactedFeeds, undeclaredIn } from "./older-shapes.ts";
import { lifecycleStateOf, sealState, statePersonOf } from "./process-state.ts";
import { canonicalMarks, markedOf, type RetiredMarks, retiredMarksOf } from "./stored-marks.ts";
import { type CategoryKey, inSealingOrder, type PersonalKeys } from "./wrapped-keys.ts";

export interface MarksFingerprintArgs {
  readonly aggregates: AggregatesRuntime;
  readonly processes: Pick<ProcessesRuntime, "all" | "retired">;
}

export interface MarksFingerprintFunction {
  (args: MarksFingerprintArgs): string | null;
}

// An event's, a process state's or a command's schema version is named once it has upcasts: what
// is stored in an older shape is rewritten in the current one, which a new upcast changes.
const entryOf = (
  name: string,
  marks: PersonalMarks | null,
  schemaVersion = 1,
): readonly string[] =>
  marks === null
    ? []
    : [
        JSON.stringify([
          name,
          ...canonicalMarks(marks),
          ...(schemaVersion === 1 ? [] : [schemaVersion]),
        ]),
      ];

// What a kind a set was recorded for is named by when it is a type of a retired aggregate, or the
// state of one of its processes, which the registry no longer lists: by the aggregate's identity,
// and as stored, since nothing renames it any more; apart from what it was named while current,
// since code that retired the aggregate reads none of its events, so it is other code than code
// that has it, which a scrub that reached them waits for. `null` for any other kind.
const retiredAggregateKind = (
  aggregates: AggregatesRuntime,
  aggregateType: string,
  type: string,
): string | null => {
  const process = processOfStream(aggregateType);
  const owner = process === null ? aggregateType : process.slice(0, process.indexOf("."));
  const retired = aggregates.retiredAggregates.find(({ name }) => name === owner);
  if (retired === undefined || !isRetiredType(aggregates, aggregateType, type)) return null;
  return process === null
    ? `retired:event:${retired.identity}.${type}`
    : `retired:process:${retired.identity}.${process.slice(owner.length + 1)}`;
};

// A retired type, and a retired process's state, is named by every set the store recorded for it,
// which the walk seals under: one set names it as it was named while current. An event is named by
// its lineage's identity, and an aggregate and a process by theirs, so a rename, the first or a
// later one, names the same marks, and code from before it takes the same walk and answers. The
// walk's also names the types merged into the event: code from before the merge read each as a
// type of its own, in that type's versions, so it is other code, which the walk and a redaction
// never rewrite an event beside.
const fingerprintOf = (
  { aggregates, processes }: MarksFingerprintArgs,
  versions: boolean,
): string | null => {
  const marked = new Set<string>();
  const add = (entries: readonly string[]): void => {
    for (const entry of entries) marked.add(entry);
  };
  for (const aggregate of everyAggregate(aggregates)) {
    const named = (type: string): string =>
      `event:${aggregate.identity}.${aggregate.lineage.get(type)?.identity ?? type}`;
    const merged = (type: string): string => {
      const absorbed = [...aggregate.lineage]
        .filter(([, of]) => of.type === type && of.merged)
        .map(([name]) => name)
        .sort(codePointOrder);
      return [named(type), ...absorbed].join("+");
    };
    for (const event of Object.values(aggregate.eventsByType)) {
      add(
        versions
          ? entryOf(merged(event.type), event.personal, event.schemaVersion)
          : entryOf(named(event.type), event.personal),
      );
    }
    for (const type of aggregate.retired) {
      for (const set of aggregates.storedMarks.of(aggregate.name, type)) {
        add(entryOf(named(type), set));
      }
    }
    for (const command of Object.values(aggregate.commands)) {
      const named = `command:${aggregate.identity}.${command.identity}`;
      add(
        versions
          ? entryOf(named, command.personal, command.schemaVersion)
          : entryOf(named, command.personal),
      );
    }
  }
  for (const process of processes.all) {
    add(
      entryOf(`process:${process.identity}`, process.personal, versions ? process.stateVersion : 1),
    );
  }
  for (const process of processes.retired) {
    for (const type of PROCESS_STATE_EVENTS) {
      for (const set of aggregates.storedMarks.of(processAggregateType(process.name), type)) {
        add(entryOf(`process:${process.identity}`, set));
      }
    }
  }
  for (const { aggregateType, type } of aggregates.storedMarks.kinds) {
    const named = retiredAggregateKind(aggregates, aggregateType, type);
    if (named === null) continue;
    for (const set of aggregates.storedMarks.of(aggregateType, type)) add(entryOf(named, set));
  }
  return marked.size === 0 ? null : digest(JSON.stringify([...marked].sort()));
};

/**
 * Names what every event, command and process state of the registry marks, so any change to a
 * mark names another set; `null` when nothing is marked. What a remembered answer is sealed
 * under: whom and what it quotes depends on the marks alone.
 */
export const marksFingerprint: MarksFingerprintFunction = (args) => fingerprintOf(args, false);

/**
 * The marks, and the schema version of every marked event, process state and command with
 * upcasts: what the backfill walks once for, since a new upcast changes the shape what it holds is
 * rewritten in. `null` when nothing is marked.
 */
export const walkFingerprint: MarksFingerprintFunction = (args) => fingerprintOf(args, true);

/**
 * The key to seal a value written in the clear with, and whether no store keeps it: the person
 * was forgotten after the value was written, so it must read as forgotten.
 */
export interface ChosenKey {
  readonly key: PersonalKey;
  readonly discarded: boolean;
}

/**
 * The keys to seal the text of an error with, one inside the other, as a failure seals it.
 */
export interface ChosenKeys {
  readonly keys: readonly CategoryKey[];
  readonly discarded: boolean;
}

/**
 * Chooses, in the transaction that reseals, the key for what a record written in the clear holds
 * of a person, as the forget the record escaped would have left it.
 */
export interface ResealKeys {
  /**
   * For a value of `category` in an event at `position`: a key no store keeps when a forgetting
   * of that category of the person came after it, the key it retained when it retained the
   * category instead, while it lasts, and their key in force otherwise, created when they hold
   * none.
   */
  event(person: string, category: string, position: number): Promise<ChosenKey>;
  /**
   * For a value of `category` in a stored command's payload, written at `at`, when it was
   * scheduled or filed: their key in force when they hold one and that category was not forgotten
   * after `at`, a new key when they hold none and it was never forgotten, and else a key no store
   * keeps. A payload nothing says the time of, `null`, is taken as written before any forgetting.
   */
  payload(person: string, category: string, at: string | null): Promise<ChosenKey>;
  /**
   * For the text of an error filed at `at`: every key they hold when they hold one and nothing of
   * theirs was forgotten after `at`, and else a key no store keeps, never a new one, as a failure
   * seals it.
   */
  errorText(person: string, at: string): Promise<ChosenKeys>;
  /**
   * Opens a value sealed under a key the person still holds, in force or kept, to seal it anew.
   */
  open: OpenSealedFunction;
}

export interface CreateResealKeysArgs {
  /**
   * The store as written, in the transaction that reseals: forgettings are read from it.
   */
  readonly transaction: Pick<StorageTransaction, "eventStore">;
  /**
   * The transaction's keys as the kernel reads and writes them, unwrapped.
   */
  readonly keys: PersonalKeys;
}

export interface CreateResealKeysFunction {
  (args: CreateResealKeysArgs): ResealKeys;
}

interface Forgetting {
  readonly position: number;
  readonly timestamp: string;
  // `null` for one recorded before categories, which forgot every category.
  readonly payload: PersonalDataForgottenPayload | null;
}

// What a forgetting did to a category: forgot it, kept it, or nothing. An end of what an earlier
// one kept forgets only what that one kept, which the retention ends again on its own.
const coverOf = (forgetting: Forgetting, category: string): "forgot" | "retained" | null => {
  const { payload } = forgetting;
  if (payload === null || !Array.isArray(payload.categories)) return "forgot";
  const retained: readonly string[] = payload.retained;
  const forgot: readonly string[] = payload.categories;
  if (retained.includes(category)) return "retained";
  // A forgetting as a whole forgot every category it did not keep, one declared since included.
  return payload.whole !== false || forgot.includes(category) ? "forgot" : null;
};

const cached = <Value>() => {
  const values = new Map<string, Promise<Value>>();
  return (id: string, read: () => Promise<Value>): Promise<Value> => {
    const known = values.get(id);
    if (known !== undefined) return known;
    const value = read();
    values.set(id, value);
    return value;
  };
};

export interface OpenSealedWithFunction {
  (keys: Pick<PersonalKeys, "opened">): OpenSealedFunction;
}

// Opens a value under the key its envelope names, of any person, while they still hold it.
export const openSealedWith: OpenSealedWithFunction = (keys) => async (sealed) => {
  const key = await keys.opened(sealed.$personal.person, sealed.$personal.key);
  return key === null ? null : { value: await unseal({ key, sealed }) };
};

// Each person's forgettings, keys and discarded key are read once per transaction, which a store
// whose transactions run one at a time keeps from changing while it runs.
export const createResealKeys: CreateResealKeysFunction = ({ transaction, keys }) => {
  const forgettings = cached<readonly Forgetting[]>();
  const held = new Map<string, Promise<PersonalKey | null>>();
  const discarded = cached<PersonalKey>();

  const forgettingsOf = (person: string): Promise<readonly Forgetting[]> =>
    forgettings(person, async () => {
      const { events } = await transaction.eventStore.load({
        aggregateType: BOUNDA_AGGREGATE,
        aggregateId: person,
      });
      return events
        .filter((event) => event.type === PERSONAL_DATA_FORGOTTEN_EVENT)
        .map((event) => ({
          position: event.position,
          timestamp: event.timestamp,
          payload: isRecord(event.payload)
            ? (event.payload as unknown as PersonalDataForgottenPayload)
            : null,
        }));
    });

  // The last forgetting that forgot or kept the category, and what it did.
  const lastCovering = async (
    person: string,
    category: string,
  ): Promise<{ readonly forgetting: Forgetting; readonly cover: "forgot" | "retained" } | null> => {
    for (const forgetting of [...(await forgettingsOf(person))].reverse()) {
      const cover = coverOf(forgetting, category);
      if (cover !== null) return { forgetting, cover };
    }
    return null;
  };

  const current = (person: string, category: string): Promise<PersonalKey | null> => {
    const id = JSON.stringify([person, category]);
    const known = held.get(id);
    if (known !== undefined) return known;
    const read = keys.held(person, category);
    held.set(id, read);
    return read;
  };

  const thrownAway = async (person: string): Promise<ChosenKey> => ({
    key: await discarded(person, createDisposableKey),
    discarded: true,
  });

  // The key in force, which the add answers, is the one the person holds from then on.
  const kept = async (person: string, category: string): Promise<ChosenKey> => {
    const key = await current(person, category);
    if (key !== null) return { key, discarded: false };
    const added = keys.create(person, category);
    held.set(JSON.stringify([person, category]), added);
    return { key: await added, discarded: false };
  };

  // The key a forgetting kept for the category, while it lasts: the last one kept by then.
  const retainedBy = async (
    person: string,
    category: string,
    forgetting: Forgetting,
  ): Promise<ChosenKey> => {
    let latest: { readonly key: StoredPersonalKey; readonly since: string } | null = null;
    for (const { category: of, key, retainedSince } of await keys.list(person)) {
      if (of !== category || retainedSince === null || retainedSince > forgetting.timestamp) {
        continue;
      }
      if (latest === null || latest.since <= retainedSince) latest = { key, since: retainedSince };
    }
    if (latest === null) return thrownAway(person);
    return { key: { ...(await keys.open(person, latest.key)), retained: true }, discarded: false };
  };

  return {
    open: openSealedWith(keys),
    event: async (person, category, position) => {
      const last = await lastCovering(person, category);
      if (last === null || last.forgetting.position < position) return kept(person, category);
      switch (last.cover) {
        case "retained":
          return retainedBy(person, category, last.forgetting);
        case "forgot":
          return thrownAway(person);
      }
    },
    payload: async (person, category, at) => {
      const [last, key] = await Promise.all([
        lastCovering(person, category),
        current(person, category),
      ]);
      if (key === null) return last === null ? kept(person, category) : thrownAway(person);
      return last !== null && (at === null || last.forgetting.timestamp > at)
        ? thrownAway(person)
        : { key, discarded: false };
    },
    errorText: async (person, at) => {
      const [all, every] = await Promise.all([forgettingsOf(person), keys.heldAll(person)]);
      const since = all.some(
        (forgetting) =>
          forgetting.timestamp > at &&
          (forgetting.payload === null ||
            !Array.isArray(forgetting.payload.categories) ||
            forgetting.payload.categories.length + forgetting.payload.retained.length > 0),
      );
      if (every.length > 0 && !since) {
        return {
          keys: inSealingOrder(every),
          discarded: false,
        };
      }
      const { key } = await thrownAway(person);
      return {
        keys: [{ category: DEFAULT_PERSONAL_CATEGORY, key, retainedSince: null }],
        discarded: true,
      };
    },
  };
};

/**
 * What resealing one record takes: the person its marks name, the categories of the values it
 * holds in the clear, and how its stored value reads once they are sealed, each under the key
 * chosen for its category.
 */
export interface ResealPlan<Value> {
  readonly person: string;
  /**
   * Whether the record also holds values in the clear it cannot seal under that person, as when a
   * set recorded for a retired type names another person for them.
   */
  readonly unsealable?: boolean;
  /**
   * Opens the values sealed under a category their field is no longer in; `null` when nothing is
   * left to write, as when no key opens any of them and the record names its person already.
   */
  opened(open: OpenSealedFunction): Promise<OpenedReseal<Value> | null>;
}

/**
 * A plan once what it moves is opened: the categories of the values it seals, the fingerprints of
 * the keys the opened values leave, and the record as it reads once they are sealed.
 */
export interface OpenedReseal<Value> {
  readonly categories: readonly string[];
  readonly movedFrom: readonly string[];
  // The fields sealed for good again in the shape the record is rewritten in, where its upcasts
  // could not tell which of them what a redaction sealed for good gives: every marked one left
  // `null`.
  readonly guessed?: readonly string[];
  seal(keyOf: (category: string) => PersonalKey): Promise<Value>;
}

/**
 * Opens a sealed value, `null` when no key the person holds opens it any more, or, for a value
 * moving `into` another category, when it stays where it is.
 */
export interface OpenSealedFunction {
  (sealed: SealedValue, into?: string): Promise<{ readonly value: unknown } | null>;
}

/**
 * `null` for a record with nothing to reseal; `unsealable` for one holding personal values in the
 * clear that names no person to seal them under, or another person than the one it was sealed
 * for.
 */
export type ResealPlanOf<Value> = ResealPlan<Value> | "unsealable" | null;

const sealFields = async (
  payload: Readonly<Record<string, unknown>>,
  marks: PersonalMarks,
  fields: readonly string[],
  person: string,
  keyOf: (category: string) => PersonalKey,
): Promise<Record<string, unknown>> => {
  const sealed: Record<string, unknown> = { ...payload };
  for (const field of fields) {
    const category = fieldCategory(marks, field);
    sealed[field] = await seal({ key: keyOf(category), person, category, value: payload[field] });
  }
  return sealed;
};

const categoriesOf = (marks: PersonalMarks, fields: readonly string[]): readonly string[] => [
  ...new Set(fields.map((field) => fieldCategory(marks, field))),
];

// The fields that hold a value sealed for the person under another category than the field's, as
// one marked again in another category since: they are opened and sealed anew under their own.
const movedFields = (
  marks: PersonalMarks,
  fields: Readonly<Record<string, unknown>>,
  person: string | null,
): readonly string[] =>
  marks.fields.filter((field) => {
    const value = fields[field];
    return (
      isSealed(value) &&
      value.$personal.person === person &&
      categoryOf(value) !== fieldCategory(marks, field)
    );
  });

interface Opened {
  readonly fields: Readonly<Record<string, unknown>>;
  // The fields that hold a value in the clear now: those that did, and the moved ones opened.
  readonly pending: readonly string[];
  readonly movedFrom: readonly string[];
}

const openMoved = async (
  fields: Readonly<Record<string, unknown>>,
  clear: readonly string[],
  moved: readonly string[],
  open: OpenSealedFunction,
  marks: PersonalMarks,
): Promise<Opened> => {
  const opened: Record<string, unknown> = { ...fields };
  const pending = [...clear];
  const from = new Set<string>();
  for (const field of moved) {
    const sealed = fields[field] as SealedValue;
    const value = await open(sealed, fieldCategory(marks, field));
    if (value === null) continue;
    opened[field] = value.value;
    pending.push(field);
    from.add(sealed.$personal.key);
  }
  return { fields: opened, pending, movedFrom: [...from] };
};

export interface PlanPayloadResealArgs {
  readonly marks: PersonalMarks | null;
  readonly payload: unknown;
  /**
   * The id of the aggregate, which names the person when the marks name no field.
   */
  readonly aggregateId: string;
}

export interface PlanPayloadResealFunction {
  (args: PlanPayloadResealArgs): ResealPlanOf<Record<string, unknown>>;
}

/**
 * For a command's payload, as a scheduled command or a dead letter holds it: its marked fields
 * that hold a value in the clear, sealed as `sealCommandPayload` seals them, and those sealed under
 * another category than the field's, sealed anew under their own.
 */
export const planPayloadReseal: PlanPayloadResealFunction = ({ marks, payload, aggregateId }) => {
  if (marks === null || !isRecord(payload)) return null;
  const clear = marks.fields.filter(
    (field) => payload[field] !== undefined && !isSealed(payload[field]),
  );
  const person = marks.person === null ? aggregateId : personNamedBy(payload[marks.person]);
  const moved = movedFields(marks, payload, person);
  if (clear.length === 0 && moved.length === 0) return null;
  if (person === null) return "unsealable";
  return {
    person,
    opened: async (open) => {
      const { fields, pending, movedFrom } = await openMoved(payload, clear, moved, open, marks);
      if (pending.length === 0) return null;
      return {
        categories: categoriesOf(marks, pending),
        movedFrom,
        seal: (keyOf) => sealFields(fields, marks, pending, person, keyOf),
      };
    },
  };
};

export interface PlanEventResealArgs {
  readonly event: StoredEvent;
  readonly aggregates: AggregatesRuntime;
  readonly processes: Pick<ProcessesRuntime, "byName">;
}

export interface PlanEventResealFunction {
  (args: PlanEventResealArgs): ResealPlanOf<unknown>;
}

const holdsValue = (value: unknown): boolean => value !== undefined && value !== null;

// Clear values with nobody to seal them under, or under another person than the event names, are
// left as they are; an event with none, and nothing moved, is left alone whatever it names. Values
// sealed under another category than the field's move to it only when `moves`.
const planned = <Value>(
  event: StoredEvent,
  marks: PersonalMarks,
  fields: Readonly<Record<string, unknown>>,
  clear: readonly string[],
  person: string | null,
  seal: (
    person: string,
    fields: Readonly<Record<string, unknown>>,
    pending: readonly string[],
    keyOf: (category: string) => PersonalKey,
  ) => Promise<Value>,
  moves = true,
): ResealPlanOf<Value> => {
  const moved = moves ? movedFields(marks, fields, person) : [];
  if (clear.length === 0 && moved.length === 0 && event.person !== null) return null;
  if (person === null || (event.person !== null && event.person !== person)) {
    return clear.length === 0 ? null : "unsealable";
  }
  return {
    person,
    opened: async (open) => {
      const opened = await openMoved(fields, clear, moved, open, marks);
      if (opened.pending.length === 0 && event.person !== null) return null;
      return {
        categories: categoriesOf(marks, opened.pending),
        movedFrom: opened.movedFrom,
        seal: (keyOf) => seal(person, opened.fields, opened.pending, keyOf),
      };
    },
  };
};

// A plan that leaves in the clear values no set settles for the event's person marks them as
// unsealable too.
const withElsewhere = <Value>(
  plan: ResealPlanOf<Value>,
  elsewhere: readonly string[],
): ResealPlanOf<Value> => {
  if (elsewhere.length === 0 || plan === "unsealable") return plan;
  return plan === null ? "unsealable" : { ...plan, unsealable: true };
};

/**
 * For an event as the store holds it: the marked fields of a domain event's payload, or of the
 * state a process lifecycle event carries, that hold a value in the clear, sealed as the event
 * store seals them as it appends, and the person the marks name, whom the event then names too.
 * An event with no value in the clear that names nobody yet gets its person all the same. A
 * retired type, and the state of a retired process, is marked by every set the store recorded for
 * it, as `retiredMarksOf` reads them, and what it holds sealed stays as it is: no schema says
 * which category is its own any more.
 */
export const planEventReseal: PlanEventResealFunction = ({ event, aggregates, processes }) => {
  const retired = isRetiredType(aggregates, event.aggregateType, event.type);
  const retiredMarks = (): RetiredMarks =>
    retiredMarksOf({
      sets: aggregates.storedMarks.of(event.aggregateType, event.type),
      authority: aggregates.storedMarks.authority(event.aggregateType, event.type),
      event: markedOf(event),
    });
  const process = processOfStream(event.aggregateType);
  if (process !== null) {
    const state = lifecycleStateOf(event.payload);
    if (state === null) return null;
    const { marks, elsewhere } = retired
      ? retiredMarks()
      : { marks: processes.byName[process]?.personal ?? null, elsewhere: [] };
    if (marks === null) return elsewhere.length > 0 ? "unsealable" : null;
    const clear = marks.fields.filter(
      (field) => holdsValue(state[field]) && !isSealed(state[field]),
    );
    const person = statePersonOf({ marks, state, instanceId: event.aggregateId });
    const plan = planned(
      event,
      marks,
      state,
      clear,
      person,
      async (named, opened, _pending, keyOf) => ({
        ...(event.payload as object),
        state: await sealState({
          marks,
          state: opened,
          person: named,
          key: async (_person, category) => keyOf(category),
        }),
      }),
      !retired,
    );
    return withElsewhere(plan, elsewhere);
  }
  const aggregate = aggregates.byName[event.aggregateType];
  const { marks, elsewhere } = retired
    ? retiredMarks()
    : { marks: aggregate?.eventsByType[event.type]?.personal ?? null, elsewhere: [] };
  const { payload } = event;
  if (!isRecord(payload)) return null;
  if (marks === null) return elsewhere.length > 0 ? "unsealable" : null;
  const clear = marks.fields.filter(
    (field) => payload[field] !== undefined && !isSealed(payload[field]),
  );
  const person = marks.person === null ? event.aggregateId : personNamedBy(payload[marks.person]);
  const plan = planned(
    event,
    marks,
    payload,
    clear,
    person,
    (named, opened, pending, keyOf) => sealFields(opened, marks, pending, named, keyOf),
    !retired,
  );
  return withElsewhere(plan, elsewhere);
};

export interface UpcastRewriteArgs {
  readonly event: StoredEvent;
  readonly aggregates: AggregatesRuntime;
}

export interface NeedsUpcastRewriteFunction {
  (args: UpcastRewriteArgs): boolean;
}

interface UpcastRewrite {
  readonly runtime: ShapeRuntime;
  readonly marks: PersonalMarks;
  // Whether what holds the event's fields is the state its process's lifecycle event carries,
  // whose personal fields hold nothing of the person while `null`.
  readonly state: boolean;
}

const rewriteOf = ({ event, aggregates }: UpcastRewriteArgs): UpcastRewrite | null => {
  const { aggregateType, type } = event;
  const state = processOfStream(aggregateType) !== null;
  const runtime = state
    ? stateHistoryOf({ aggregates, aggregateType, type })
    : event.metadata.system
      ? null
      : (aggregates.byName[aggregateType]?.eventsByType[type] ?? null);
  if (runtime === null || runtime.personal === null) return null;
  return event.metadata.schemaVersion < runtime.schemaVersion
    ? { runtime, marks: runtime.personal, state }
    : null;
};

/**
 * Whether an event of a type that marks personal fields, or a process's lifecycle event whose
 * state does, is stored in an older shape than the one its upcasts bring it to.
 */
export const needsUpcastRewrite: NeedsUpcastRewriteFunction = (args) => rewriteOf(args) !== null;

/**
 * An event that names nobody, rewritten in its current shape as it is: none of its marked fields
 * holds a value.
 */
export interface BareRewrite {
  readonly bare: unknown;
  readonly schemaVersion: number;
}

/**
 * A plan that writes the event in its current shape, at `schemaVersion`, which always has it to
 * write.
 */
export interface UpcastPlan extends ResealPlan<unknown> {
  readonly schemaVersion: number;
  opened(open: OpenSealedFunction): Promise<OpenedReseal<unknown>>;
}

export interface PlanUpcastResealFunction {
  (args: UpcastRewriteArgs): UpcastPlan | BareRewrite | "unsealable" | null;
}

interface Undeclared {
  readonly current: unknown;
  readonly derived: ReadonlySet<string>;
}

// What the upcasts make of the payload as stored, or that payload when they make no object of it,
// as when they cannot read an envelope where they expected a value.
const passedAlong = (
  stored: Readonly<Record<string, unknown>>,
  shape: (payload: unknown) => unknown,
): Readonly<Record<string, unknown>> => {
  try {
    const made = shape(stored);
    return isRecord(made) ? made : stored;
  } catch {
    return stored;
  }
};

// A key no schema declares holds, once the upcasts ran over what was opened, an envelope they
// passed along, which keeps it unopened, or a value they made from an opened one, which is sealed
// again as `derived`: any value they did not pass along as it is counts as made from one.
const undeclaredOf = (
  schema: z.ZodType | null,
  stored: unknown,
  opened: unknown,
  shape: (payload: unknown) => unknown,
): Undeclared => {
  const derived = new Set<string>();
  if (!isRecord(opened) || !isRecord(stored) || !Object.values(stored).some(isSealed)) {
    return { current: opened, derived };
  }
  const current: Record<string, unknown> = { ...opened };
  const passed = passedAlong(stored, shape);
  for (const field of undeclaredIn(schema, opened)) {
    if (isSealed(passed[field])) current[field] = passed[field];
    else if (
      holdsValue(opened[field]) &&
      JSON.stringify(passed[field]) !== JSON.stringify(opened[field])
    ) {
      derived.add(field);
    }
  }
  return { current, derived };
};

// A derived field is in no category of the marks, so it is sealed in the default one.
const withDerived = (marks: PersonalMarks, derived: ReadonlySet<string>): PersonalMarks => ({
  ...marks,
  fields: [...marks.fields, ...derived],
});

// The payload with every value it holds sealed opened, `null` where no key opens it any more.
const openedAll = async (
  payload: Readonly<Record<string, unknown>>,
  open: OpenSealedFunction,
): Promise<Readonly<Record<string, unknown>>> => {
  const opened: Record<string, unknown> = { ...payload };
  for (const [field, value] of Object.entries(payload)) {
    if (isSealed(value)) opened[field] = (await open(value))?.value ?? null;
  }
  return opened;
};

// What holds the event's fields as stored, as its upcasts read it: its payload, or the state its
// process's lifecycle event carries.
const heldIn = (event: StoredEvent, { state }: UpcastRewrite): unknown =>
  !state ? event.payload : isRecord(event.payload) ? event.payload.state : undefined;

const shapedOf =
  (event: StoredEvent, { runtime }: UpcastRewrite) =>
  (held: unknown): unknown =>
    upcastPayload(runtime.upcasts, event.metadata.schemaVersion, held, contextOf(event));

// The fields of the payload a redaction sealed for good.
const redactedFields = (payload: unknown): readonly string[] =>
  isRecord(payload)
    ? Object.keys(payload).filter((field) => {
        const value = payload[field];
        return isSealed(value) && value.$personal.redacted === true;
      })
    : [];

const NOTHING_REDACTED: RedactedFeeds = { fields: [], guessed: false };

const upcastPlanOf = (event: StoredEvent, rewrite: UpcastRewrite, person: string): UpcastPlan => {
  const { runtime, marks, state } = rewrite;
  const shaped = shapedOf(event, rewrite);
  const held = heldIn(event, rewrite);
  const redacted = redactedFields(held);
  // A state's personal field that holds `null` holds nothing of the person, and is kept so, as
  // the store seals a state.
  const sealable = (value: unknown): boolean =>
    value !== undefined && (!state || value !== null) && !isSealed(value);
  return {
    person,
    schemaVersion: runtime.schemaVersion,
    opened: async (open) => {
      const stored = isRecord(held) ? await openedAll(held, open) : held;
      const shape = shaped(stored);
      const { current, derived } = undeclaredOf(runtime.schema, held, shape, shaped);
      // What a redaction sealed for good reads `null` once opened: what it gives in the current
      // shape is sealed for good again there, never for the person. What holds fields it sealed is
      // a record.
      const feeds =
        redacted.length === 0
          ? NOTHING_REDACTED
          : redactedFeeds({
              upcast: shaped,
              payload: stored as Readonly<Record<string, unknown>>,
              current: shape,
              redacted,
              marked: marks.fields,
            });
      const sealing = withDerived(marks, derived);
      const unsealed = (field: string): boolean =>
        isRecord(current) && current[field] !== undefined && !isSealed(current[field]);
      const gone = feeds.fields.filter(unsealed);
      // A marked field is one the schema declares, so the upcasts carry no envelope there; one
      // that held one all the same is left as it is, not sealed again.
      const pending = sealing.fields.filter(
        (field) => isRecord(current) && sealable(current[field]) && !gone.includes(field),
      );
      return {
        categories: categoriesOf(sealing, pending),
        movedFrom: [],
        ...(feeds.guessed && gone.length > 0 ? { guessed: gone } : {}),
        seal: async (keyOf) => {
          if (!isRecord(current)) return withHolder(event, current);
          const sealed = await sealFields(current, sealing, pending, person, keyOf);
          if (gone.length === 0) return withHolder(event, sealed);
          const disposable = await createDisposableKey();
          for (const field of gone) {
            sealed[field] = await seal({
              key: disposable,
              person,
              category: fieldCategory(sealing, field),
              value: current[field],
              redacted: true,
            });
          }
          return withHolder(event, sealed);
        },
      };
    },
  };
};

// Whom what holds the event's fields in its current shape names: the field the marks name, or,
// for an event whose marks name none, its aggregate; for a state, as `statePersonOf` tells.
const personIn = (event: StoredEvent, { marks, state }: UpcastRewrite, current: unknown) => {
  if (state) {
    return isRecord(current)
      ? statePersonOf({ marks, state: current, instanceId: event.aggregateId })
      : null;
  }
  if (marks.person === null) return event.aggregateId;
  return isRecord(current) ? personNamedBy(current[marks.person]) : null;
};

/**
 * For an event of a marked type stored in an older shape, or a process's lifecycle event whose
 * marked state is: every value it holds sealed is opened, `null` when no key the person holds
 * opens it any more, as the upcasts read it; the payload, or the state, is brought to its current
 * shape, and what the marks of today name in it is sealed as the event store seals it as it
 * appends, under the person it was sealed for, or else the one the current shape names. Nothing
 * it held sealed is written back in the clear under a key the current schema does not declare: an
 * envelope the upcasts carried there keeps it, unopened, and a value they made there from an
 * opened one is sealed in the default category. `null` for any other event.
 */
export const planUpcastReseal: PlanUpcastResealFunction = (args) => {
  const rewrite = rewriteOf(args);
  if (rewrite === null) return null;
  const { event } = args;
  const { runtime, marks, state } = rewrite;
  const marked = (held: unknown): readonly string[] =>
    isRecord(held)
      ? marks.fields.filter((field) =>
          state ? holdsValue(held[field]) : held[field] !== undefined,
        )
      : [];
  let person = event.person;
  if (person === null) {
    const current = shapedOf(event, rewrite)(heldIn(event, rewrite));
    person = personIn(event, rewrite, current);
    if (person === null) {
      return marked(current).length > 0
        ? "unsealable"
        : { bare: withHolder(event, current), schemaVersion: runtime.schemaVersion };
    }
  }
  return upcastPlanOf(event, rewrite, person);
};

export interface PlanUpcastRewriteArgs extends UpcastRewriteArgs {
  readonly person: string;
}

export interface PlanUpcastRewriteFunction {
  (args: PlanUpcastRewriteArgs): UpcastPlan | null;
}

// `planUpcastReseal` of an event that names `person`.
export const planUpcastRewrite: PlanUpcastRewriteFunction = ({ person, ...args }) => {
  const rewrite = rewriteOf(args);
  return rewrite === null ? null : upcastPlanOf(args.event, rewrite, person);
};
