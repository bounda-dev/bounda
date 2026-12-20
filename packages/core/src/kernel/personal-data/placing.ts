import type { Storage, StorageTransaction } from "../../adapter/adapter.ts";
import type {
  AcceptedDeclaration,
  AcceptedField,
} from "../../adapter/storage/accepted-declaration-store.ts";
import type { HeldPersonalKey, RetainKeyArgs } from "../../adapter/storage/personal-key-store.ts";
import type { Clock } from "../../contracts/clock.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import type { PersonalDataForgottenReason } from "../../modules/bounda-events.ts";
import { isRetiredType } from "../aggregate/build-aggregates.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import { keepingUnread, unreadOf } from "../aggregate/upcasting.ts";
import type { ProcessesRuntime } from "../process/build-processes.ts";
import { processOfStream } from "../process/lifecycle.ts";
import { recordSealedForGood } from "../read-model/settled-scrubs.ts";
import { isRecord } from "../shared/merge-fields.ts";
import {
  acceptedFieldOf,
  acceptedOf,
  categoryAt,
  keepingUnder,
  keepsAsMuch,
  leftWaiting,
  waitingMovesOf,
} from "./accepted-declaration.ts";
import { lastActivity } from "./activity.ts";
import { walkAgain, walkBegun, walkedThrough } from "./backfill.ts";
import type { PersonalCategories } from "./categories.ts";
import { categoryOf, isSealed, type PersonalKey, type SealedValue, seal } from "./crypto.ts";
import { eventOwner } from "./field-categories.ts";
import { markedIn, renamedThrough, whereaboutsOf } from "./field-moves.ts";
import { sealedBeforeIn } from "./held-moves.ts";
import { fieldCategory, type PersonalMarks } from "./marks.ts";
import { fedFrom, namesThrough, olderShapeOf } from "./older-shapes.ts";
import { lifecycleStateOf } from "./process-state.ts";
import { createResealKeys, type OpenSealedFunction, openSealedWith } from "./resealing.ts";
import type { PersonalKeys, PersonalKeyWrapping } from "./wrapped-keys.ts";

/**
 * Puts a person's values where their fields were accepted to be when a forgetting was asked for,
 * before it runs. A forgetting destroys keys, and until the walk moves a value it is under the key
 * of the category its field left: forgetting that category would take it along, and forgetting the
 * one it moved to would miss it.
 */
export interface ValuePlacing {
  /**
   * Before a forgetting asked for now is written down, so it names the keys the values moved to.
   * A value it reaches neither where it is nor where its field is stays for the walk, as nothing
   * the forget ledger holds would tell a copy restored that it moved. One for `reason` keeps what an
   * exemption does, and one without destroys all it covers.
   */
  now(
    personId: string,
    covers: (key: HeldPersonalKey) => boolean,
    reason?: PersonalDataForgottenReason,
  ): Promise<void>;
  /**
   * Unwraps the person's keys, so the transaction `asOf` runs in waits for no remote key service.
   */
  unwrap(personId: string): Promise<void>;
  /**
   * In the transaction that applies a forgetting again, `committed` to be called once it did.
   */
  asOf(transaction: StorageTransaction, forgetting: AppliedAgain): Promise<PlacedAsOf>;
  readonly reaches: ReachesFunction;
}

// A forgetting as it is applied again.
export interface AppliedAgain {
  readonly personId: string;
  readonly asked: string;
  // The keys it names, any when left out.
  readonly fingerprints?: readonly string[] | undefined;
  covers(key: HeldPersonalKey): boolean;
  // Whether it reached one like the key when it was asked for, as what it left alone stayed.
  reached(key: HeldPersonalKey): boolean;
  // Whether it kept what it reached of the category, under an exemption.
  kept(category: string): boolean;
}

export interface PlacedAsOf {
  // The keys of the values that were where a moved field was then, which the forgetting reached
  // under keys a copy restored from before the move never had, and so names no other way.
  readonly keys: readonly string[];
  // Of those, the ones made for it, kept already as it would keep them: the key in force of their
  // category was given to the person since, and stays.
  readonly own: readonly string[];
  committed(): void;
}

type PlacedStores = Pick<StorageTransaction, "acceptedDeclaration" | "eventStore" | "personalKeys">;

export interface ReachesFunction {
  (
    stores: PlacedStores,
    personId: string,
    asked: string,
    covers: (key: HeldPersonalKey) => boolean,
  ): Promise<boolean>;
}

interface PlacedValue {
  readonly field: string;
  // The name the event holds it under, its field's but in an older shape.
  readonly stored: string;
  readonly value: SealedValue;
  // Where it belongs, its own category when it is there already.
  readonly into: string;
  // Whether that is where the code marks the field.
  readonly own: boolean;
  // Where the field was, the value's earlier names included.
  readonly history: AcceptedField;
  // The other fields the value gives that were elsewhere than where it goes.
  readonly beside?: readonly PlacedValue[];
}

interface PlacedEvent {
  readonly owner: string;
  readonly values: readonly PlacedValue[];
  written(sealed: Readonly<Record<string, unknown>>): unknown;
}

export interface PlacedValuesArgs {
  readonly categories: PersonalCategories;
  readonly aggregates: AggregatesRuntime;
  readonly processes: Pick<ProcessesRuntime, "byName">;
}

interface OpenHeldFunction {
  (
    keys: Pick<PersonalKeys, "open" | "opened">,
    person: string,
    held: readonly HeldPersonalKey[],
  ): OpenSealedFunction;
}

// Opens a value of the person under one of the keys listed, without reading it from the store
// again for each value, and one of anybody else under theirs.
const openHeld: OpenHeldFunction = (keys, person, held) => {
  const listed = new Map(held.map(({ key }) => [key.fingerprint, key]));
  return openSealedWith({
    opened: async (of, fingerprint) => {
      if (of !== person) return keys.opened(of, fingerprint);
      const key = listed.get(fingerprint);
      return key === undefined ? null : keys.open(person, key);
    },
  });
};

interface FieldOfValue {
  readonly stored: string;
  readonly field: string;
  // The names it went by, from the one it is stored under to its field's, `null` where the upcasts
  // do not tell.
  readonly names?: readonly string[] | null;
}

type Held = Readonly<Record<string, unknown>>;

interface FieldsOfValuesArgs {
  readonly aggregates: AggregatesRuntime;
  readonly event: StoredEvent;
  readonly held: Held;
  readonly marks: PersonalMarks;
  readonly person: string;
  readonly open: OpenSealedFunction | null;
}

// The marked fields each value the event holds of the person gives once upcast. The one of its
// name in the current shape, where the upcasts cannot read it, and where they take it nowhere. With
// no key to `open` them with, nothing tells, so each may give any.
const fieldsOfValues = async ({
  aggregates,
  event,
  held,
  marks,
  person,
  open,
}: FieldsOfValuesArgs): Promise<readonly FieldOfValue[]> => {
  const named = marks.fields.map((field) => ({ stored: field, field }));
  const shape = olderShapeOf({ event, aggregates });
  if (shape === null) return named;
  const payload: Record<string, unknown> = { ...held };
  const theirs: string[] = [];
  for (const [stored, value] of Object.entries(held)) {
    if (!isSealed(value)) continue;
    if (value.$personal.person === person) theirs.push(stored);
    if (open !== null) payload[stored] = (await open(value))?.value ?? null;
  }
  if (open === null) {
    return theirs.flatMap((stored) => marks.fields.map((field) => ({ stored, field })));
  }
  if (shape.shapesOf(payload) === null) return named;
  const feeding = fedFrom({ shape, payload, fields: theirs });
  const fed = marks.fields.flatMap((field) =>
    (feeding.get(field) ?? []).map((stored) => ({
      stored,
      field,
      names: namesThrough({ shape, payload, stored, field }),
    })),
  );
  const taken = new Set(fed.map(({ stored }) => stored));
  return [...fed, ...named.filter(({ stored }) => !taken.has(stored))];
};

// Whether a forgetting reaches the value, were it in the category.
interface CoversValueFunction {
  (value: SealedValue, category: string): boolean;
}

interface PlacedInArgs {
  readonly declaration: AcceptedDeclaration | null;
  readonly person: string;
  readonly event: StoredEvent;
  readonly asked: string | undefined;
  readonly reached?: CoversValueFunction | undefined;
  // `null` where no key is at hand, as in a prune.
  readonly open: OpenSealedFunction | null;
  // What the forgetting the values are placed for reaches: a value that gives several fields then
  // goes to one place. It has a place for each of them without.
  readonly sparing?: CoversValueFunction;
  // Whether the forgetting keeps what it reaches of the category.
  readonly keeps?: (category: string) => boolean;
}

// The person's values an event holds of fields that moved, and where each belongs: where its field
// was at `asked` for what was written by then, and where it is now for the rest.
const placedIn = async (
  { categories, aggregates, processes }: PlacedValuesArgs,
  { declaration, person, event, asked, reached, open, sparing, keeps }: PlacedInArgs,
): Promise<PlacedEvent | null> => {
  const owner = eventOwner({ aggregates, processes }, event);
  // Newer code has where the values of what it wrote are.
  if (
    owner === null ||
    unreadOf(event) !== undefined ||
    isRetiredType(aggregates, event.aggregateType, event.type)
  ) {
    return null;
  }
  const process = processOfStream(event.aggregateType);
  const marks =
    process === null
      ? aggregates.byName[event.aggregateType]?.eventsByType[event.type]?.personal
      : processes.byName[process]?.personal;
  const held = process === null ? event.payload : lifecycleStateOf(event.payload);
  if (marks === undefined || marks === null || !isRecord(held)) return null;
  const acceptedOfField = (field: string) => acceptedFieldOf(declaration, `${owner}:${field}`);
  const moved = (field: string): boolean => acceptedOfField(field)?.before !== undefined;
  if (!marks.fields.some(moved)) return null;
  const at = asked !== undefined && event.timestamp <= asked ? asked : undefined;
  const historyOf = (names: readonly string[] | null): AcceptedField | null =>
    names && renamedThrough(names.map(acceptedOfField), event.timestamp);
  const belongsIn = (field: string, value: SealedValue, accepted: AcceptedField): string => {
    const from = categoryOf(value);
    if (acceptedOfField(field)?.before === undefined) return from;
    const marked = fieldCategory(marks, field);
    const stays =
      at === undefined &&
      (accepted.categories.includes(from) ||
        // The walk holds there what some other field's move waits to take where this one is.
        waitingMovesOf(declaration, categories).has(JSON.stringify([from, marked])) ||
        // The code before the deploy still wrote it there, and nobody accepted that it leaves.
        (event.timestamp > accepted.acceptedAt &&
          !keepsAsMuch({ declaration, categories, from, into: marked })));
    const then = stays
      ? from
      : categoryAt({
          field: accepted,
          from,
          written: event.timestamp,
          position: event.position,
          schemaVersion: event.metadata.schemaVersion,
          asked: at,
          reached: reached && ((category) => reached(value, category)),
        });
    // A category the code no longer declares is no place to seal in.
    return then === from || (then !== undefined && categories.of(then)) ? then : marked;
  };
  const fields = await fieldsOfValues({ aggregates, event, held, marks, person, open });
  // Where nothing tells the names one went by, each is taken by the one it is stored under.
  const told = fields.every(
    ({ names }) =>
      names === undefined || (names !== null && (names.length === 1 || historyOf(names) !== null)),
  );
  const asStored = marks.fields.map((field): FieldOfValue => ({ stored: field, field }));
  const byStored = new Map<string, PlacedValue[]>();
  for (const { stored, field, names } of told ? fields : asStored) {
    const value = held[stored];
    if (!isSealed(value) || value.$personal.person !== person) continue;
    const accepted = acceptedOfField(field) ?? { categories: [categoryOf(value)], acceptedAt: "" };
    // With no key to tell which name is the value's, wherever any may have been.
    const through = open === null && stored !== field ? [stored, field] : (names ?? [field]);
    for (const history of new Set([
      through.length === 1 || open === null ? accepted : null,
      through.length === 1 ? null : historyOf(through),
    ])) {
      if (history === null) continue;
      const into = belongsIn(field, value, history);
      const own = into === fieldCategory(marks, field);
      byStored.set(stored, [
        ...(byStored.get(stored) ?? []),
        { field, stored, value, into, own, history },
      ]);
    }
  }
  // Of those the forgetting does not reach, where it is kept the most: the walk then seals each
  // field in its own category, and the forgetting ends the ones it does reach. Where a move waits in
  // what the forgetting reaches and keeps, there, if it would keep what the others give as well: it
  // is then kept for what the law says alone, whichever field it gives.
  const placeOf = (given: readonly PlacedValue[]): readonly PlacedValue[] => {
    if (sparing === undefined) return given;
    const spared = given.filter(({ value, into }) => !sparing(value, into));
    const among = spared.length === 0 ? given : spared;
    const lawful = given.every(({ into }) => keeps?.(into) === true)
      ? given.find(({ value, into, own }) => !own && sparing(value, into))
      : undefined;
    const most =
      lawful ??
      among.find((one) =>
        among.every(({ into }) =>
          keepsAsMuch({ declaration, categories, from: into, into: one.into }),
        ),
      ) ??
      // Where two keep it apart, one for longer and the other past a request, past it.
      among.find(({ into }) => acceptedOf(declaration, into)?.survivesRequest) ??
      among[0];
    const there = given.filter(({ into }) => into === most?.into);
    const beside = given.filter(
      ({ field, into, own }) => moved(field) && !own && into !== most?.into,
    );
    return there
      .filter(({ field }) => moved(field))
      .slice(0, 1)
      .map((one) => ({ ...one, beside }));
  };
  const values = [...byStored.values()].flatMap(placeOf).filter(({ field }) => moved(field));
  if (values.length === 0) return null;
  return {
    owner,
    values,
    written: (sealed) =>
      process === null
        ? { ...held, ...sealed }
        : { ...(event.payload as object), state: { ...held, ...sealed } },
  };
};

const hasMoved = (declaration: AcceptedDeclaration | null): boolean =>
  Object.values(declaration?.fields ?? {}).some(({ before }) => before !== undefined);

export interface CreateReachesArgs extends PlacedValuesArgs {
  readonly batchSize: number;
  // Left out where no key is at hand, as in a prune: an event in an older shape then counts as
  // reached wherever any field its values may give was, so nothing due is taken as applied.
  readonly wrapping?: PersonalKeyWrapping;
}

export interface CreateReachesFunction {
  (args: CreateReachesArgs): ReachesFunction;
}

// Whether a forgetting asked for at `asked` reached a value the person still holds, by where the
// value's field was then, `covers` telling whether it reached a key of that category.
export const createReaches: CreateReachesFunction =
  ({ batchSize, wrapping, ...declared }) =>
  async (stores, person, asked, covers) => {
    const declaration = await stores.acceptedDeclaration.get();
    if (!hasMoved(declaration)) return false;
    const listed = await stores.personalKeys.list(person);
    const held = new Map(listed.map((key) => [key.key.fingerprint, key]));
    const open =
      wrapping === undefined ? null : openHeld(wrapping.over(stores.personalKeys), person, listed);
    for (let after = 0; held.size > 0; ) {
      const events = await stores.eventStore.readByPerson(
        keepingUnread({ person, afterPosition: after, limit: batchSize }),
      );
      for (const event of events) {
        if (event.timestamp > asked) continue;
        // One it found where the field no longer was, it moved to where it was.
        let found = false;
        const placed = await placedIn(declared, {
          declaration,
          person,
          event,
          asked,
          open,
          reached: ({ $personal }, category) => {
            const key = held.get($personal.key);
            const reached = key !== undefined && covers({ ...key, category });
            found ||= reached;
            return reached;
          },
        });
        if (
          found ||
          placed?.values.some(({ value, into }) => {
            const key = held.get(value.$personal.key);
            return key !== undefined && covers({ ...key, category: into });
          })
        ) {
          return true;
        }
      }
      const last = events[batchSize - 1];
      if (last === undefined) return false;
      after = last.position;
    }
    return false;
  };

// What placing one page of the person's events came to.
interface PlacedPage {
  // Where the next one starts, `null` past the last.
  readonly next: number | null;
  // The keys of what was written by then and is now where its field was.
  readonly named: readonly string[];
  // Whether it sealed a value for good.
  readonly discarded: boolean;
}

export interface CreateValuePlacingArgs extends PlacedValuesArgs {
  // The store as written.
  readonly storage: Pick<
    Storage,
    "transact" | "acceptedDeclaration" | "personalKeys" | "checkpointStore"
  >;
  readonly wrapping: PersonalKeyWrapping;
  // The fingerprint of what the backfill walks for.
  readonly marks: string;
  readonly batchSize: number;
  readonly clock: Clock;
  // Told once a transaction sealed values for good, as the backfill tells it.
  readonly sealedForGood: () => void;
}

export interface CreateValuePlacingFunction {
  (args: CreateValuePlacingArgs): ValuePlacing;
}

// What a forgetting applied again puts in place, across the pages of the person's events.
interface Again {
  readonly asked: string;
  // The keys in force it covers that were given to the person after it was asked for.
  readonly since: ReadonlyMap<string, string>;
  // The key of its own that takes their place, by category, once one is needed.
  readonly own: Map<string, PersonalKey>;
  readonly kept: () => Promise<RetainKeyArgs>;
  // Whether it reached the value when it was asked for, had it been in the category.
  readonly reached: CoversValueFunction;
  readonly keeps: (category: string) => boolean;
  // The keys of the person it found.
  readonly held: readonly HeldPersonalKey[];
}

// A forgetting asked for now.
interface AskedNow {
  readonly covers: (key: HeldPersonalKey) => boolean;
  readonly reason: PersonalDataForgottenReason | undefined;
}

interface CoveredNowFunction {
  (
    held: readonly HeldPersonalKey[],
    covers: (key: HeldPersonalKey) => boolean,
  ): CoversValueFunction;
}

const coveredNow: CoveredNowFunction = (held, covers) => {
  const keys = new Map(held.map((key) => [key.key.fingerprint, key]));
  const categories = new Set(held.filter(covers).map(({ category }) => category));
  return (value, category) => {
    const key = keys.get(value.$personal.key);
    if (key === undefined) return false;
    return (
      covers({ ...key, category }) || (category !== categoryOf(value) && categories.has(category))
    );
  };
};

// The fingerprints a payload's values are sealed under.
const sealedUnder = (payload: unknown): readonly string[] =>
  [payload, lifecycleStateOf(payload)].flatMap((held) =>
    isRecord(held)
      ? Object.values(held).flatMap((value) => (isSealed(value) ? [value.$personal.key] : []))
      : [],
  );

export const createValuePlacing: CreateValuePlacingFunction = ({
  storage,
  wrapping,
  marks,
  batchSize,
  clock,
  sealedForGood,
  ...declared
}) => {
  const place = async (
    transaction: StorageTransaction,
    person: string,
    after: number,
    // What a forgetting asked for now covers, or what one applied again puts in place.
    by: AskedNow | Again,
  ): Promise<PlacedPage> => {
    const again = "asked" in by ? by : undefined;
    const listed = "asked" in by ? by.held : await transaction.personalKeys.list(person);
    const sparing = "asked" in by ? by.reached : coveredNow(listed, by.covers);
    const declaration = await transaction.acceptedDeclaration.get();
    const keeping = keepingUnder(declaration, declared.categories);
    const keeps = (category: string): boolean =>
      "asked" in by
        ? by.keeps(category)
        : by.reason !== undefined && keeping.keeps(category, by.reason);
    // Where it is or where it belongs.
    const reached = ({ value, into }: PlacedValue): boolean =>
      again !== undefined || sparing(value, into) || sparing(value, categoryOf(value));
    const events = await transaction.eventStore.readByPerson(
      keepingUnread({ person, afterPosition: after, limit: batchSize }),
    );
    const held = wrapping.over(transaction.personalKeys);
    const open = openHeld(held, person, listed);
    const keys = createResealKeys({ transaction, keys: held });
    const ownKey = async ({ own, kept }: Again, category: string): Promise<PersonalKey> => {
      const key = own.get(category) ?? (await held.createKept(person, category, await kept()));
      own.set(category, key);
      return key;
    };
    const named = new Set<string>();
    const discarded = new Set<string>();
    let away = Number.POSITIVE_INFINITY;
    let moved = false;
    // The categories nobody accepted some field's values leaving, by the field.
    const left = new Map<string, Set<string>>();
    // Those it puts them back in though nothing waits there, until the walk.
    const behind = new Map<string, Set<string>>();
    for (const event of events) {
      const placed = await placedIn(declared, {
        declaration,
        person,
        event,
        asked: again?.asked,
        reached: again?.reached,
        open,
        sparing,
        keeps,
      });
      if (placed === null) continue;
      const before = sealedBeforeIn(transaction, () => placed.owner);
      const then = again !== undefined && event.timestamp <= again.asked ? again : undefined;
      const sealed: Record<string, unknown> = {};
      const acceptedIn = ({ field }: PlacedValue): AcceptedField =>
        acceptedFieldOf(declaration, `${placed.owner}:${field}`) as AcceptedField;
      const waits = (one: PlacedValue): boolean =>
        then === undefined
          ? acceptedIn(one).categories.slice(0, -1).includes(one.into)
          : leftWaiting({
              declaration: declaration as AcceptedDeclaration,
              categories: declared.categories,
              field: one.history,
              from: one.into,
              position: event.position,
              schemaVersion: event.metadata.schemaVersion,
              asked: then.asked,
            });
      const leave = (one: PlacedValue, category: string): void => {
        const id = `${placed.owner}:${one.field}`;
        left.set(id, (left.get(id) ?? new Set(acceptedIn(one).categories)).add(category));
      };
      for (const one of placed.values.filter(reached)) {
        const { field, stored, value, into, own, beside = [] } = one;
        if (then !== undefined && !own) {
          if (waits(one)) leave(one, into);
          else if (!whereaboutsOf(acceptedIn(one)).has(into)) {
            const id = `${placed.owner}:${field}`;
            behind.set(id, (behind.get(id) ?? new Set()).add(into));
          }
        }
        // What else it gives waits for its operator there as well, unless the forgetting destroys it.
        for (const other of beside) {
          const marked = markedIn(acceptedIn(other)) as string;
          const asks = !keepsAsMuch({
            declaration,
            categories: declared.categories,
            from: into,
            into: marked,
          });
          const destroyed = sparing(value, other.into) && !keeps(other.into);
          if (into !== categoryOf(value) && asks && !destroyed && waits(other)) leave(other, into);
        }
        const given = then?.since.get(into);
        const there = into === categoryOf(value);
        if (there && (given === undefined || given !== value.$personal.key)) {
          if (then !== undefined) named.add(value.$personal.key);
          continue;
        }
        const opened = await open(value);
        if (opened === null) continue;
        const from = [value.$personal.key];
        const followed = there
          ? null
          : await keys.event(
              person,
              into,
              event.position,
              own ? await before({ field, category: into, from }) : { from, acceptedAt: null },
            );
        const apart =
          then !== undefined && (followed === null || followed.key.fingerprint === given);
        const chosen =
          followed === null || apart
            ? { key: await ownKey(then as Again, into), discarded: true }
            : followed;
        sealed[stored] = await seal({
          key: chosen.key,
          person,
          category: into,
          value: opened.value,
        });
        if (then !== undefined) named.add(chosen.key.fingerprint);
        if (chosen.discarded) discarded.add(`${event.aggregateType}.${event.type}`);
        if (!own) away = Math.min(away, event.position);
      }
      if (Object.keys(sealed).length === 0) continue;
      moved = true;
      await transaction.eventStore.reseal([
        { position: event.position, payload: placed.written(sealed), person: event.person },
      ]);
      // It holds the value under the key it left.
      const { aggregateType, aggregateId } = event;
      if ((declared.aggregates.byName[aggregateType]?.snapshot ?? null) !== null) {
        await transaction.snapshotStore.remove({ aggregateType, aggregateId });
      }
    }
    if (discarded.size > 0) {
      await recordSealedForGood({
        checkpoints: transaction.checkpointStore,
        types: [...discarded],
      });
    }
    if (left.size + behind.size > 0 && declaration !== null) {
      const placed = [...new Set([...left.keys(), ...behind.keys()])].map((id) => {
        const field = acceptedFieldOf(declaration, id) as AcceptedField;
        const own = markedIn(field) as string;
        const held = [...(left.get(id) ?? [])].filter(
          (category) => !field.categories.includes(category),
        );
        const put = [...(behind.get(id) ?? [])].map((category) => [category, own]);
        return [
          id,
          {
            ...field,
            categories: [...held, ...field.categories],
            ...(put.length === 0
              ? {}
              : { behind: { ...Object.fromEntries(put), ...field.behind } }),
          },
        ] as const;
      });
      await transaction.acceptedDeclaration.put({
        ...declaration,
        fields: { ...declaration.fields, ...Object.fromEntries(placed) },
      });
    }
    if (moved) await walkBegun(transaction.checkpointStore, marks, clock.now().getTime());
    // The walk brings to where the field is now what was put where it was then.
    if (away !== Number.POSITIVE_INFINITY) {
      await walkAgain(transaction.checkpointStore, marks, away);
    }
    return {
      next: events[batchSize - 1]?.position ?? null,
      named: [...named],
      discarded: discarded.size > 0,
    };
  };

  // Of the keys in force a forgetting does not name, those given to the person after it: one that
  // seals nothing written by then, or something written since. Any other was made by one applied
  // before it, for what that one put in place.
  const givenSince = async (
    { eventStore }: StorageTransaction,
    person: string,
    asked: string,
    unnamed: readonly HeldPersonalKey[],
  ): Promise<ReadonlyMap<string, string>> => {
    const by = new Set<string>();
    const since = new Set<string>();
    for (let after: number | null = unnamed.length === 0 ? null : 0; after !== null; ) {
      const events: readonly StoredEvent[] = await eventStore.readByPerson(
        keepingUnread({ person, afterPosition: after, limit: batchSize }),
      );
      for (const { timestamp, payload } of events) {
        for (const key of sealedUnder(payload)) (timestamp <= asked ? by : since).add(key);
      }
      after = events[batchSize - 1]?.position ?? null;
    }
    return new Map(
      unnamed
        .filter(({ key }) => since.has(key.fingerprint) || !by.has(key.fingerprint))
        .map(({ category, key }) => [category, key.fingerprint]),
    );
  };

  const unwrap = async (person: string): Promise<void> => {
    if (!hasMoved(await storage.acceptedDeclaration.get())) return;
    await wrapping.over(storage.personalKeys).heldAll(person);
  };

  return {
    reaches: createReaches({ ...declared, batchSize, wrapping }),
    now: async (person, covers, reason) => {
      if (!hasMoved(await storage.acceptedDeclaration.get())) return;
      await unwrap(person);
      // What the walk went past is where its field is.
      let after: number | null = walkedThrough(await storage.checkpointStore.list(), marks);
      while (after !== null) {
        const from: number = after;
        const page = await storage.transact((transaction) =>
          place(transaction, person, from, { covers, reason }),
        );
        if (page.discarded) sealedForGood();
        after = page.next;
      }
    },
    unwrap,
    asOf: async (transaction, { personId, asked, fingerprints, covers, reached, kept }) => {
      const keys: string[] = [];
      let discarded = false;
      if (!hasMoved(await transaction.acceptedDeclaration.get())) {
        return { keys, own: [], committed: () => undefined };
      }
      const held = await transaction.personalKeys.list(personId);
      const byFingerprint = new Map(held.map((key) => [key.key.fingerprint, key]));
      const given = held.filter(
        (key) =>
          key.retainedSince === null &&
          fingerprints?.includes(key.key.fingerprint) === false &&
          covers(key),
      );
      const again: Again = {
        asked,
        since: await givenSince(transaction, personId, asked, given),
        own: new Map(),
        held,
        reached: ({ $personal }, category) => {
          const key = byFingerprint.get($personal.key);
          return key !== undefined && reached({ ...key, category });
        },
        keeps: kept,
        kept: async () => ({
          since: clock.now().toISOString(),
          lastActiveAt:
            (await lastActivity({
              persons: transaction.persons,
              eventStore: transaction.eventStore,
              person: personId,
              batchSize,
            })) ?? clock.now().toISOString(),
        }),
      };
      for (let after: number | null = 0; after !== null; ) {
        const page = await place(transaction, personId, after, again);
        keys.push(...page.named);
        discarded ||= page.discarded;
        after = page.next;
      }
      return {
        keys,
        own: [...again.own.values()].map(({ fingerprint }) => fingerprint),
        committed: () => (discarded ? sealedForGood() : undefined),
      };
    },
  };
};
