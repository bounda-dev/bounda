import type { StorageTransaction } from "../../adapter/adapter.ts";
import { codePointOrder } from "../../adapter/sql/order.ts";
import type {
  AcceptedCategory,
  AcceptedRule,
} from "../../adapter/storage/accepted-declaration-store.ts";
import type { EndedMove } from "../../adapter/storage/ended-moves.ts";
import type { KeyOrigin } from "../../adapter/storage/key-origins.ts";
import {
  DEFAULT_PERSONAL_CATEGORY,
  type HeldPersonalKey,
  type SealedValue,
  type StoredPersonalKey,
} from "../../adapter/storage/personal-key-store.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { BOUNDA_AGGREGATE } from "../../modules/bounda-events.ts";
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
import { withEnded } from "./accepted-declaration.ts";
import {
  categoriesSealedIn,
  categoryOf,
  createDisposableKey,
  isSealed,
  type PersonalKey,
  seal,
} from "./crypto.ts";
import { declaredIn, prunedIn } from "./declared.ts";
import { endedUnder, mergedEnded } from "./ended-moves.ts";
import { type EndedTold, endedDigest } from "./ended-told.ts";
import {
  coverOf,
  type Forgetting,
  firstCovering,
  forgettingsAmong,
  type KeptKey,
  keptUnder,
  namedBy,
  onlyKept,
} from "./forgettings.ts";
import { mergedOrigins, sameOrigins } from "./key-origins.ts";
import { fieldCategory, type PersonalMarks, personNamedBy } from "./marks.ts";
import {
  copiedFrom,
  fedBy,
  fedFrom,
  namesInTheClear,
  namesThrough,
  type OlderShape,
  olderShapeThrough,
  type RedactedFeeds,
  redactedFeeds,
  undeclaredIn,
} from "./older-shapes.ts";
import { type PastItsDaysArgs, pastItsDays, withinItsDays } from "./past-its-days.ts";
import { eventPlaces } from "./places.ts";
import { lifecycleStateOf, sealState, statePersonOf } from "./process-state.ts";
import type { RetentionDueFunction } from "./reconciliation.ts";
import { type CopySource, mergedSources, openCopy, sealCopy } from "./sealed-copy.ts";
import type { FieldPlaces, SealedAt, SealedPlace } from "./sealed-place.ts";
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
 * A move a value went through, by when it was accepted and the category it left.
 */
export interface DatabaseMove {
  readonly acceptedAt: string;
  readonly category: string;
}

/**
 * What a value sealed anew was sealed under, so it follows what happened to it there.
 */
export interface SealedBefore {
  /**
   * The id of its field, left out where it gives others too, or nothing says.
   */
  readonly field?: string;
  /**
   * The moves the database accepted that may have ended the value on its way from the category
   * given, `null` where nothing says: of a value its database judged when it moved it, a copy
   * restored does not judge again.
   */
  readonly made?: (from: string, person: string, told: EndedTold) => readonly DatabaseMove[] | null;
  /**
   * What holds it, as the note of what a move ended names it; nothing is noted without it.
   */
  readonly record?: string;
  /**
   * The id of the field it is sealed as, whatever others it gives, those of the other names what
   * holds it had it under, and what holds it: where its value was is noted by them. Left out where
   * the database accepted no such field.
   */
  readonly into?: {
    readonly field: string;
    readonly formerly?: readonly string[];
    readonly record: string;
    /**
     * Whether others of the field may stay under the key it leaves.
     */
    readonly some?: boolean;
  };
  /**
   * For one written in the clear that a copy restored holds, whose field the ledger tells was
   * elsewhere: where the database had each value it is made of at a time, or has it waiting now.
   */
  readonly clearNow?: () => readonly string[];
  readonly clearWas?: (asked: string) => readonly string[];
  /**
   * `clearWas`, for one of a field that took over another's values too, and whether the database had
   * some field in a category at a time.
   */
  readonly wentBy?: (asked: string) => readonly string[];
  readonly wasMarked?: (category: string, asked: string) => boolean;
  /**
   * Beside it, where the database took them from then on, but for where the field is now, with what
   * each category was held to by then.
   */
  readonly clearWent?: (
    asked: string,
  ) => readonly { readonly category: string; readonly rule: AcceptedRule | undefined }[];
  /**
   * Whether what is in the category given waits there, as its move has yet to be accepted. Left out
   * where nothing says.
   */
  readonly waits?: (there: string) => boolean;
  /**
   * The fingerprint of each key the values it is made of opened under, none for one written in the
   * clear.
   */
  readonly from: readonly string[];
  /**
   * When the database accepted its field in the category it is sealed in now, as an ISO timestamp:
   * from then on a forgetting of that category reaches it, though its value was not moved yet.
   * `null` when nothing says, as for a field no schema declares.
   */
  readonly acceptedAt: string | null;
  /**
   * Set when the database took that move in from the forget ledger: the one that accepted it tells
   * what it ended, by an activity this one may not know of, and where what it moved was, so neither
   * is noted here.
   */
  readonly fromLedger?: true;
  /**
   * What the database accepted of that category, left out for one it knows nothing of. A forgetting
   * asked before the value was moved found no key of it there to keep, and names the category as
   * forgotten all the same.
   */
  readonly rule?: AcceptedCategory;
  /**
   * What the database held each category to at a time, by which a value whose keys were past their days
   * where they are is told without a read. Left out where nothing says, as then none is.
   */
  readonly ruleOf?: PastItsDaysArgs["ruleOf"];
  /**
   * For a value that gives another field too, and so was sealed for one of them alone: where this
   * field had it at a time, by the category of its key, with what was accepted of that one. What a
   * forgetting forgot there is forgotten in this field, though the other kept the value, and what
   * one kept there goes on kept. `since` is when the last move took it there, none where it began.
   */
  readonly was?: (
    from: string,
    asked: string,
  ) =>
    | {
        readonly category: string;
        readonly rule?: AcceptedCategory;
        readonly since?: string;
        readonly fromHere?: true;
      }
    | undefined;
  /**
   * Beside `was`, when the database accepted each move of the field, and the categories the value
   * itself has been sealed in.
   */
  readonly wentAt?: readonly string[];
  readonly sealedIn?: readonly string[];
}

/**
 * Where the database a copy was taken from had, at a time, a value the copy holds in the clear:
 * what a forgetting forgot there is forgotten, though it was taken to another category since.
 */
export interface ClearWasFunction {
  (asked: string): string | undefined;
}

/**
 * Chooses, in the transaction that reseals, the key for what a record holds of a person. A value
 * written in the clear is left as the forget the record escaped would have left it. One that was
 * sealed follows its key instead: what forgettings did to its new category before it was moved
 * there was never about it. It stays in force when it opened under a key in force; kept, with what
 * was left of its retention to run by the rules of the new category, under one a forgetting kept.
 * One whose keys were all past their days when its field was accepted in the new category ends
 * with them.
 */
export interface ResealKeys {
  /**
   * For a value of `category` in an event at `position`, what the first forgetting after it to
   * cover that category of the person did: a key no store keeps when it forgot the category, the
   * key it kept it under, while that lasts, when it retained it, and with none after it their key
   * in force, created when they hold none.
   */
  event(
    person: string,
    category: string,
    position: number,
    before?: SealedBefore,
    was?: ClearWasFunction,
  ): Promise<ChosenKey>;
  /**
   * For a value of `category` in a stored command's payload, written at `at`, when it was
   * scheduled or filed: their key in force when they hold one and that category was not forgotten
   * after `at`, a new key when they hold none and it was never forgotten, and else a key no store
   * keeps. A payload nothing says the time of, `null`, is taken as written before any forgetting.
   */
  payload(
    person: string,
    category: string,
    at: string | null,
    before?: SealedBefore,
    was?: ClearWasFunction,
  ): Promise<ChosenKey>;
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
  /**
   * Notes on their keys, in the transaction, what the moves this database accepted did to the values
   * chosen for so far: which they ended, and where those they took on were. Once they are written,
   * but for the records given, which were not. The entry of the forgetting that takes a key tells a
   * restored copy.
   */
  noteMoves(unwritten?: ReadonlySet<string>): Promise<void>;
  /**
   * Has the note of where the value last chosen for was name `fingerprint` instead, as the caller
   * seals it under that one.
   */
  noteInstead(fingerprint: string): void;
  /**
   * Notes on `fingerprint` too what moves ended so far of the record's values that were under `from`:
   * what gives another field as well goes on for that one alone under it, and nothing else tells the
   * walk that takes them apart.
   */
  noteEndedIn(fingerprint: string, from: string, record: string): void;
}

export interface CreateResealKeysArgs {
  /**
   * The store as written, in the transaction that reseals: forgettings, and what the retention
   * judges by, are read from it.
   */
  readonly transaction: Pick<
    StorageTransaction,
    "eventStore" | "persons" | "acceptedDeclaration" | "checkpointStore"
  >;
  /**
   * The transaction's keys as the kernel reads and writes them, unwrapped.
   */
  readonly keys: PersonalKeys;
  /**
   * Whether the retention would forget keys at a time, as it judges them. Without it, no value is
   * taken as past its days.
   */
  readonly due?: RetentionDueFunction;
  /**
   * What the ledger tells of what the moves taken in from it ended; nothing when left out.
   */
  readonly told?: EndedTold | undefined;
  /**
   * The instance whose walk reseals, left out for what is not a walk.
   */
  readonly instance?: string | undefined;
  /**
   * Whether it reseals for a forgetting applied again that was no retention's, which the person does
   * not hold yet.
   */
  readonly requested?: boolean | undefined;
}

export interface CreateResealKeysFunction {
  (args: CreateResealKeysArgs): ResealKeys;
}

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

// Opens a value under the keys its envelope names, of any person, while they still hold them all.
// What is sealed again goes under the sources given, so each is the key in place of one a reseal
// superseded.
export const openSealedWith: OpenSealedWithFunction = (keys) => async (sealed, at) => {
  const keyOf = (person: string, fingerprint: string) => keys.opened(person, fingerprint);
  const opened = await openCopy({ sealed, at, keyOf });
  if (opened === null || opened.sources.length === 0) return opened;
  const sources = await Promise.all(
    opened.sources.map(async ({ category, key }) => ({
      category,
      key: (key.successor && (await keyOf(sealed.$personal.person, key.successor))) || key,
    })),
  );
  return { ...opened, sources };
};

export interface ResealElsewhereFunction {
  (args: {
    readonly sealed: SealedValue;
    readonly from: SealedAt;
    readonly to: SealedPlace;
    readonly open: OpenSealedFunction;
  }): Promise<SealedValue>;
}

/**
 * A value its record keeps under another name from then on, sealed there under the key it has: as it
 * is once that key is gone, which opens nowhere.
 */
export const resealElsewhere: ResealElsewhereFunction = async ({ sealed, from, to, open }) => {
  const opened = await open(sealed, from);
  if (opened === null) return sealed;
  return sealCopy({
    key: opened.key,
    sources: opened.sources,
    place: to,
    person: sealed.$personal.person,
    category: categoryOf(sealed),
    sealedIn: categoriesSealedIn(sealed),
    value: opened.value,
  });
};

// Whether the rule keeps what the forgetting reached.
const survives = (
  rule: Pick<AcceptedRule, "survivesObjection" | "survivesRequest">,
  { payload }: Pick<Forgetting, "payload">,
): boolean => {
  if (payload?.reason === "objection") return rule.survivesObjection;
  // A category's own retention ends what the law keeps in it too; the app's, as a request, does not.
  return (payload?.reason === "requested" || payload?.whole === true) && rule.survivesRequest;
};

// Whether the category the value goes to kept what the forgetting reached when it was asked for.
const spared = (
  { rule }: Pick<SealedBefore, "rule">,
  forgetting: Pick<Forgetting, "payload" | "timestamp">,
): boolean =>
  rule !== undefined && rule.acceptedAt <= forgetting.timestamp && survives(rule, forgetting);

// Whether the forgetting kept the value where it began, for the law and whichever field it gives: it
// ended nothing of it, which had never left for where its field was by then.
export const stoodThrough = (
  was: NonNullable<SealedBefore["was"]>,
  from: string,
  forgetting: Forgetting,
): boolean =>
  coverOf(forgetting, from) === "retained" && was(from, forgetting.timestamp)?.fromHere === true;

export interface DoneWhereItWasFunction {
  (
    was: NonNullable<SealedBefore["was"]>,
    // The category of the key it is under.
    from: string,
    forgettings: readonly Forgetting[],
  ): "forgot" | "kept" | null;
}

// What the forgettings, those asked for since it was written, did to a value that gives another
// field too where this one had it: one of them forgot it, or ended what an earlier one kept, or some
// kept it and none did.
export const doneWhereItWas: DoneWhereItWasFunction = (was, from, forgettings) => {
  // The end of a key names no field: it was this one's when it names a key the first to keep it
  // there named too, as it names those a rotation replaced.
  const endsKept = ({ payload }: Forgetting, category: string): boolean => {
    if (category === from || !payload?.expired?.includes(category as never)) return false;
    const named = forgettings.find(
      (one) =>
        was(from, one.timestamp)?.category === category && coverOf(one, category) === "retained",
    )?.payload?.fingerprints;
    return payload.fingerprints?.some((key) => named?.includes(key)) === true;
  };
  const done = forgettings.flatMap((one) => {
    const there = was(from, one.timestamp);
    if (there === undefined) return [];
    if (endsKept(one, there.category)) return ["forgot" as const];
    const cover = coverOf(one, there.category);
    if (cover === null) return [];
    return cover === "forgot" && !spared(there, one) ? ["forgot" as const] : ["kept" as const];
  });
  return done.includes("forgot") ? "forgot" : (done[0] ?? null);
};

type Retained = Omit<KeptKey<StoredPersonalKey>, "names">;

type KeptSource = HeldPersonalKey & {
  readonly retainedSince: string;
  readonly lastActiveAt: string;
};

// `retain` and `keep` record the last activity of a key with when it was kept.
const isKeptSource = (key: HeldPersonalKey): key is KeptSource => key.retainedSince !== null;

// How many records a person's keys name at most, together, of those moves ended under them. One entry
// of the forget ledger may hold them all, and a store caps how much a row holds: past it a restored
// copy keeps the rest.
const ENDED_RECORDS_LIMIT = 10_000;

const NOTHING_TOLD: EndedTold = { names: () => false, complete: () => false };

const recordsIn = (moves: readonly EndedMove[]): number =>
  moves.reduce((count, { records }) => count + records.length, 0);

// Each person's forgettings, keys and discarded key are read once per transaction, which a store
// whose transactions run one at a time keeps from changing while it runs.
export const createResealKeys: CreateResealKeysFunction = ({
  transaction,
  keys,
  due,
  told = NOTHING_TOLD,
  instance,
  requested = false,
}) => {
  const forgettings = cached<readonly Forgetting[]>();
  const held = new Map<string, Promise<PersonalKey | null>>();
  const retained = cached<readonly Retained[]>();
  const names = cached<readonly string[]>();
  const discarded = cached<PersonalKey>();
  const sources = cached<HeldPersonalKey | null>();
  const following = cached<PersonalKey>();
  // The values chosen for since the last note: those a move ended, by their key, and those one took
  // on. A record is named for a move only when it ended all the record held of the category.
  const ended: {
    readonly person: string;
    readonly key: HeldPersonalKey;
    readonly record: string;
    readonly acceptedAt: string;
    readonly silent: boolean;
    readonly field: string | undefined;
    // The key that holds the value for another field it gives.
    within?: string;
  }[] = [];
  const takenOn = new Set<string>();
  // Those that left the keys they were sealed under, by the key they went to, `null` for one ended.
  const rekeyed: {
    readonly person: string;
    key: string | null;
    readonly category: string;
    readonly field: string;
    readonly formerly?: readonly string[];
    readonly record: string;
    readonly from: readonly (string | null)[];
    readonly some?: boolean;
  }[] = [];

  const forgettingsOf = (person: string): Promise<readonly Forgetting[]> =>
    forgettings(person, async () => {
      const { events } = await transaction.eventStore.load({
        aggregateType: BOUNDA_AGGREGATE,
        aggregateId: person,
      });
      return forgettingsAmong(events);
    });

  // The last forgetting that forgot or kept the category, of those not passed by.
  const lastCovering = async (
    person: string,
    category: string,
    isPassed: (by: Forgetting) => boolean,
  ): Promise<Forgetting | undefined> =>
    (await forgettingsOf(person)).findLast((by) => coverOf(by, category) !== null && !isPassed(by));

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

  const retainedOf = (person: string, category: string): Promise<readonly Retained[]> =>
    retained(JSON.stringify([person, category]), async () =>
      (await keys.list(person)).flatMap(({ category: of, key, retainedSince }) =>
        of === category && retainedSince !== null ? [{ key, retainedSince }] : [],
      ),
    );

  const namesOf = (person: string, fingerprint: string): Promise<readonly string[]> =>
    names(JSON.stringify([person, fingerprint]), async () =>
      namedBy(await forgettingsOf(person)).has(fingerprint)
        ? [fingerprint]
        : [fingerprint, ...(await keys.predecessors(person, [fingerprint]))],
    );

  const retainedBy = async (
    person: string,
    category: string,
    by: Forgetting,
  ): Promise<ChosenKey> => {
    const kept = await retainedOf(person, category);
    const of = { forgettings: await forgettingsOf(person), category, by };
    const key =
      onlyKept({ ...of, kept })?.key ??
      keptUnder({
        ...of,
        kept: await Promise.all(
          kept.map(async (one) => ({ ...one, names: await namesOf(person, one.key.fingerprint) })),
        ),
      });
    if (key === null) return thrownAway(person);
    return { key: { ...(await keys.open(person, key)), retained: true }, discarded: false };
  };

  // The key of the category a value kept elsewhere goes on being kept under: the one that ends with
  // it, when the same forgetting kept both, so a person never holds one for each field moved.
  const keptAs = (
    person: string,
    category: string,
    { retainedSince, lastActiveAt }: Pick<KeptSource, "retainedSince" | "lastActiveAt">,
  ): Promise<PersonalKey> =>
    following(JSON.stringify([person, category, retainedSince, lastActiveAt]), async () => {
      const alike = (await keys.list(person)).find(
        (one) =>
          one.category === category &&
          one.retainedSince === retainedSince &&
          one.lastActiveAt === lastActiveAt,
      );
      return alike === undefined
        ? keys.createKept(person, category, { since: retainedSince, lastActiveAt })
        : { ...(await keys.open(person, alike.key)), retained: true };
    });

  // Whether an objection among those that ended what the category held ended what was kept of it, but
  // for the one that kept `source` where it was. A request leaves what another forgetting kept.
  const objectedTo = async (
    person: string,
    source: KeptSource | null,
    ending: readonly Forgetting[],
  ): Promise<boolean> => {
    const objections = ending.filter(({ payload }) => payload?.reason === "objection");
    if (objections.length === 0) return false;
    const names = source === null ? [] : await namesOf(person, source.key.fingerprint);
    return objections.some(
      ({ payload }) => !payload?.fingerprints?.some((of) => names.includes(of)),
    );
  };

  // Whether the database the value was moved in surely moved it on: it was within its days at each
  // move that may have ended it, as of the category it was in then, even by what a copy knows of the
  // person's activity. Never of one who asked to be forgotten: that may have ended it before the
  // move, whose walk then tells it ended none.
  const movedOnThere = async (
    person: string,
    held: readonly HeldPersonalKey[],
    { made, ruleOf }: SealedBefore,
  ): Promise<boolean> => {
    const [first] = held;
    if (due === undefined || first === undefined || made === undefined || ruleOf === undefined) {
      return false;
    }
    if (held.some(({ category }) => category !== first.category)) return false;
    if (requested) return false;
    if ((await forgettingsOf(person)).some(({ payload }) => payload?.reason !== "retention")) {
      return false;
    }
    const moves = made(first.category, person, told);
    if (moves === null) return false;
    for (const { acceptedAt, category } of moves) {
      const there = held.map((one) => ({ ...one, category }));
      const judged = { stores: transaction, due, person, held: there, acceptedAt, ruleOf };
      if (!(await withinItsDays(judged))) return false;
    }
    return true;
  };

  // Whether the value ends with the keys it opened under rather than starting the days of the
  // category it goes to.
  const endsWithItsKeys = async (
    person: string,
    category: string,
    held: readonly HeldPersonalKey[],
    before: SealedBefore,
  ): Promise<boolean> => {
    const { acceptedAt, ruleOf } = before;
    return (
      due !== undefined &&
      acceptedAt !== null &&
      ruleOf !== undefined &&
      !held.every((one) => one.category === category) &&
      (await pastItsDays({ stores: transaction, due, person, held, acceptedAt, ruleOf })) &&
      !(await movedOnThere(person, held, before))
    );
  };

  // Whether what a forgetting kept of a value that gives another field too was past its days when
  // any move since took it on, each judged by where the one before had left it.
  const pastOnItsWay = async (
    person: string,
    category: string,
    from: string,
    kept: KeptSource,
    before: SealedBefore,
  ): Promise<boolean> => {
    let [into, { acceptedAt }] = [category, before];
    while (acceptedAt !== null && acceptedAt > kept.retainedSince) {
      const until = new Date(Date.parse(acceptedAt) - 1).toISOString();
      const there = before.was?.(from, until);
      const held = [{ ...kept, category: there?.category ?? kept.category }];
      if (await endsWithItsKeys(person, into, held, { ...before, acceptedAt })) return true;
      if (there?.since === undefined) return false;
      into = there.category;
      acceptedAt = there.since;
    }
    return false;
  };

  // Whether a move of its own ended it before it was put under one of the keys for another field it
  // gives: the same move may have ended another value of the record, which was never where this was.
  const isEndedWithin = (
    held: readonly HeldPersonalKey[],
    { record, wentAt = [], sealedIn = [] }: SealedBefore,
  ): boolean =>
    record !== undefined &&
    held.some(({ category, endedMoves = [] }) =>
      endedMoves.some(
        (move) =>
          move.category !== category &&
          sealedIn.includes(move.category) &&
          wentAt.includes(move.acceptedAt) &&
          move.records.includes(record),
      ),
    );

  const taken = (person: string, category: string, record: string, acceptedAt: string): string =>
    JSON.stringify([person, category, record, acceptedAt]);

  const sourceOf = (person: string, fingerprint: string): Promise<HeldPersonalKey | null> =>
    sources(JSON.stringify([person, fingerprint]), () => keys.find(person, fingerprint));

  const noteEnded = async (unwritten: ReadonlySet<string> | undefined): Promise<void> => {
    const persons = new Map<string, Map<string, EndedMove[]>>();
    const digests = new Map<string, { readonly acceptedAt: string; readonly digest: number }>();
    const fields = new Map<string, Set<string | undefined>>();
    for (const { person, key: held, record, acceptedAt, silent, field, within } of ended.splice(
      0,
    )) {
      const { category, key, successor = key.fingerprint } = held;
      if (unwritten?.has(record)) continue;
      const value = taken(person, category, record, acceptedAt);
      digests.set(value, { acceptedAt, digest: endedDigest(person, category, record) });
      fields.set(acceptedAt, (fields.get(acceptedAt) ?? new Set()).add(field));
      const byKey = persons.get(person) ?? new Map<string, EndedMove[]>();
      persons.set(person, byKey);
      const names = silent || takenOn.has(value) ? [] : [successor];
      for (const name of within === undefined ? names : [...names, within]) {
        const moves = byKey.get(name) ?? [];
        byKey.set(name, [...moves, { acceptedAt, category, records: [record] }]);
      }
    }
    takenOn.clear();
    for (const [person, byKey] of persons) {
      const listed = await keys.list(person);
      for (const { acceptedAt, category, records } of endedUnder(listed)) {
        // Counted when it was noted, for another field of the record.
        for (const record of records) digests.delete(taken(person, category, record, acceptedAt));
      }
      let named = listed.reduce((count, { endedMoves = [] }) => count + recordsIn(endedMoves), 0);
      for (const { key, endedMoves = [] } of listed) {
        const moves = byKey.get(key.fingerprint);
        if (moves === undefined) continue;
        const merged = mergedEnded([...endedMoves, ...moves]);
        const more = recordsIn(merged) - recordsIn(endedMoves);
        if (more === 0 || named + more > ENDED_RECORDS_LIMIT) continue;
        await keys.noteEnded(person, key.fingerprint, merged);
        named += more;
      }
    }
    if (fields.size === 0) return;
    const noted = withEnded(await transaction.acceptedDeclaration.get(), {
      moves: [...fields].map(([acceptedAt, of]) => ({
        acceptedAt,
        fields: of,
        digests: [...digests.values()].flatMap((one) =>
          one.acceptedAt === acceptedAt ? [one.digest] : [],
        ),
      })),
      instance,
    });
    if (noted !== null) await transaction.acceptedDeclaration.put(noted);
  };

  // A key says where each value it seals was, with every key it was under on the way, as those may be
  // gone by the time a copy asks. What it says of a field goes once the field's values leave it, as a
  // forgetting of the key reaches them no more.
  const noteOrigins = async (unwritten: ReadonlySet<string> | undefined): Promise<void> => {
    const persons = new Map<string, (typeof rekeyed)[number][]>();
    for (const value of rekeyed.splice(0)) {
      if (unwritten?.has(value.record)) continue;
      persons.set(value.person, [...(persons.get(value.person) ?? []), value]);
    }
    for (const [person, values] of persons) {
      const listed = await keys.list(person);
      const known = new Map(listed.map(({ key, origins = [] }) => [key.fingerprint, origins]));
      const names = new Map<string, readonly string[]>();
      for (const from of new Set(values.flatMap((value) => value.from))) {
        if (from === null) continue;
        const now = (await sourceOf(person, from))?.successor ?? from;
        names.set(from, [...new Set([from, now, ...(await keys.predecessors(person, [now]))])]);
      }
      const namesOf = (from: string): readonly string[] => names.get(from) as readonly string[];
      const noted = new Map<string, readonly KeyOrigin[]>();
      const originsOf = (key: string): readonly KeyOrigin[] =>
        noted.get(key) ?? known.get(key) ?? [];
      const isOf =
        ({ field, formerly = [] }: (typeof rekeyed)[number]) =>
        (origin: KeyOrigin): boolean =>
          origin.field === field || formerly.includes(origin.field);
      for (const value of values) {
        const { key, category, field, from } = value;
        if (key === null) continue;
        const before = from.flatMap((one): readonly (string | null)[] => {
          if (one === null) return [null];
          const keys = namesOf(one);
          const earlier = keys.flatMap((each) =>
            (known.get(each) ?? []).filter(isOf(value)).flatMap((origin) => origin.from),
          );
          // One a reseal replaced by the key itself took it nowhere, nor did a new name.
          return keys.includes(key) ? earlier : [...keys, ...earlier];
        });
        const others = before.filter((one) => one !== key);
        if (others.length === 0) continue;
        noted.set(key, mergedOrigins([...originsOf(key), { category, field, from: others }]));
      }
      for (const value of values) {
        const { key, field, from, some = false } = value;
        if (some) continue;
        for (const one of from.flatMap((from) => (from === null ? [] : namesOf(from)))) {
          if (!known.has(one)) continue;
          const stays = originsOf(one).filter(
            (origin) => !isOf(value)(origin) || (one === key && origin.field === field),
          );
          if (stays.length < originsOf(one).length) noted.set(one, stays);
        }
      }
      for (const [key, origins] of noted) {
        const before = known.get(key);
        if (before === undefined || sameOrigins(origins, before)) continue;
        await keys.noteOrigins(person, key, origins);
      }
    }
  };

  const noteMoves = async (unwritten?: ReadonlySet<string>): Promise<void> => {
    await noteEnded(unwritten);
    await noteOrigins(unwritten);
  };

  let last: (typeof rekeyed)[number] | undefined;
  const noting = (
    person: string,
    category: string,
    chosen: ChosenKey,
    { into, from, fromLedger }: SealedBefore,
  ): ChosenKey => {
    const { fingerprint } = chosen.key;
    last = undefined;
    // One a move this database accepted ended was in the key it ends with; the one that accepted any
    // other may have taken it on.
    if (into !== undefined && (!chosen.discarded || fromLedger === true)) {
      last = {
        ...into,
        person,
        key: chosen.discarded ? null : fingerprint,
        category: chosen.key.category ?? category,
        from: from.length === 0 ? [null] : from,
      };
      rekeyed.push(last);
    }
    return chosen;
  };

  // The key for a value that opened under those of `from`, `written` telling the forgettings that
  // came after it. Made of several, it is kept when any was, and no longer than the first to end.
  const followed = async (
    person: string,
    category: string,
    before: SealedBefore,
    written: (forgetting: Forgetting) => boolean,
  ): Promise<ChosenKey> => {
    const { from, acceptedAt, fromLedger, record } = before;
    const found = await Promise.all(from.map((fingerprint) => sourceOf(person, fingerprint)));
    const held = found.filter((one) => one !== null);
    const [opened] = held;
    // Forgotten since it was opened, outside this transaction.
    if (opened === undefined) return thrownAway(person);
    if (isEndedWithin(held, before)) return thrownAway(person);
    const { was } = before;
    const stood = (one: Forgetting): boolean =>
      was !== undefined && isKeptSource(opened) && stoodThrough(was, opened.category, one);
    if (was !== undefined) {
      const since = (await forgettingsOf(person)).filter((one) => written(one) && !stood(one));
      if (doneWhereItWas(was, opened.category, since) === "forgot") return thrownAway(person);
    }
    const lastActiveAt = (since: string): string =>
      held.reduce(
        (soonest, one) =>
          one.lastActiveAt !== null && one.lastActiveAt < soonest ? one.lastActiveAt : soonest,
        since,
      );
    // What a forgetting kept of it where it was goes on kept, though it is sealed with another.
    let keptThere: (KeptSource & { readonly category: string }) | undefined;
    if (was !== undefined) {
      for (const one of await forgettingsOf(person)) {
        const there = written(one) && !stood(one) ? was(opened.category, one.timestamp) : undefined;
        if (there === undefined || there.category === opened.category) continue;
        // One that found nothing there to keep would have kept it.
        if (coverOf(one, there.category) === null) continue;
        keptThere = {
          ...opened,
          category: there.category,
          retainedSince: one.timestamp,
          lastActiveAt: lastActiveAt(one.timestamp),
        };
        break;
      }
    }
    const past = keptThere
      ? await pastOnItsWay(person, category, opened.category, keptThere, before)
      : await endsWithItsKeys(person, category, held, before);
    if (record !== undefined && acceptedAt !== null) {
      for (const key of held) {
        if (past) {
          const silent = fromLedger === true;
          ended.push({ person, key, record, acceptedAt, silent, field: before.field });
        } else takenOn.add(taken(person, key.category, record, acceptedAt));
      }
    }
    if (past) return thrownAway(person);
    if (keptThere !== undefined && !held.some(isKeptSource)) {
      return { key: await keptAs(person, category, keptThere), discarded: false };
    }
    const reaching =
      acceptedAt === null || held.every((one) => one.category === category)
        ? []
        : (await forgettingsOf(person)).filter(
            (one) => one.timestamp > acceptedAt && written(one) && coverOf(one, category) !== null,
          );
    const ending = reaching.filter(
      (one) => coverOf(one, category) === "forgot" && !spared(before, one),
    );
    const [first, ...rest] = held.filter(isKeptSource);
    if (first !== undefined) {
      const source = rest.reduce(
        (soonest, one) => (one.lastActiveAt < soonest.lastActiveAt ? one : soonest),
        first,
      );
      return (await objectedTo(person, source, ending))
        ? thrownAway(person)
        : { key: await keptAs(person, category, source), discarded: false };
    }
    const [by] = reaching;
    if (by === undefined) return kept(person, category);
    if (coverOf(by, category) === "retained") return retainedBy(person, category, by);
    if (ending.includes(by) || (await objectedTo(person, null, ending))) return thrownAway(person);
    // As that forgetting would have kept it, had the value been there.
    const { timestamp: since } = by;
    return {
      key: await keptAs(person, category, {
        retainedSince: since,
        lastActiveAt: lastActiveAt(since),
      }),
      discarded: false,
    };
  };

  // Where a value held in the clear was at a time, nowhere where nothing tells.
  const clearPlacesOf =
    (went: SealedBefore["wentBy"], was: ClearWasFunction | undefined) =>
    (asked: string): readonly string[] =>
      (was === undefined ? (went?.(asked) ?? []) : [was(asked)]).filter(
        (there) => there !== undefined,
      );

  // Where a value held in the clear was, on its way to the category, by each forgetting since it was
  // written that reached it there or in the category itself.
  const reachedOnItsWay = async (
    person: string,
    before: SealedBefore | undefined,
    was: ClearWasFunction | undefined,
    written: (forgetting: Forgetting) => boolean,
  ): Promise<readonly { readonly by: Forgetting; readonly there: string }[]> => {
    const at = clearPlacesOf(before?.clearWas, was);
    return (await forgettingsOf(person))
      .filter(written)
      .flatMap((by) =>
        at(by.timestamp).flatMap((there) => (coverOf(by, there) === null ? [] : [{ by, there }])),
      );
  };

  // Whether a forgetting reached nothing of a value held in the clear, which was somewhere else by
  // then: it says nothing of what is in the category that value came to since. Where nothing tells
  // where the value was, neither does one of a category that no field was marked in yet. One that did
  // find a key is applied by it, as before.
  const isPassedBy = (
    before: SealedBefore | undefined,
    was: ClearWasFunction | undefined,
    category: string,
  ): ((by: Forgetting) => boolean) => {
    if (was === undefined && before?.wentBy === undefined) return () => false;
    const at = clearPlacesOf(before?.wentBy, was);
    return (by) => {
      if (by.payload?.whole !== false || by.payload.fingerprints?.length !== 0) return false;
      const all = at(by.timestamp);
      return all.length === 0
        ? before?.wasMarked?.(category, by.timestamp) === false
        : all.every((there) => coverOf(by, there) === null);
    };
  };

  // Whether one a forgetting kept was taken to a category that keeps nothing of such a forgetting,
  // where the retention ends it at once, though the field has moved on since.
  const endedOnItsWay = async (
    person: string,
    { clearWas, clearWent }: SealedBefore = { from: [], acceptedAt: null },
    written: (forgetting: Forgetting) => boolean,
  ): Promise<boolean> =>
    clearWas !== undefined &&
    clearWent !== undefined &&
    (await forgettingsOf(person)).some(
      (by) =>
        written(by) &&
        clearWas(by.timestamp).some((there) => coverOf(by, there) === "retained") &&
        clearWent(by.timestamp).some(
          ({ category, rule }) =>
            coverOf(by, category) === "forgot" && !(rule !== undefined && survives(rule, by)),
        ),
    );

  // What those did: a walk of the database threw it away there, or the forgetting did, or it goes on
  // being kept in the category. `null` where none tells but one of the category itself.
  const followedFrom = async (
    person: string,
    category: string,
    reached: readonly { readonly by: Forgetting; readonly there: string }[],
    waits: SealedBefore["waits"],
  ): Promise<ChosenKey | null> => {
    let waiting = false;
    let keptThere = false;
    let stays: ChosenKey | null = null;
    let staysIn: string | undefined;
    for (const { by, there } of reached) {
      // Once kept in the category, any other of the category is for the first of those to tell.
      if (there === category && (keptThere || coverOf(by, there) === "retained")) {
        keptThere = true;
        continue;
      }
      // Its key still stands, so a later one ended only what the person was given there since.
      if (there === staysIn) continue;
      if (coverOf(by, there) === "forgot") return thrownAway(person);
      const kept = await retainedBy(person, there, by);
      // It stays where it was until the operator accepts its move, as in the database.
      if (waits?.(there)) {
        if (kept.discarded) waiting = true;
        else if (stays === null) {
          stays = { ...kept, key: { ...kept.key, category: there } };
          staysIn = there;
        }
        continue;
      }
      const source = kept.discarded ? null : await sourceOf(person, kept.key.fingerprint);
      // Nothing it kept is left: a later one may tell what became of it.
      if (source === null || !isKeptSource(source)) continue;
      return { key: await keptAs(person, category, source), discarded: false };
    }
    // Kept where it waits itself, that is the one of those it is in which keeps the most.
    if (stays !== null && !(keptThere && waits?.(category))) return stays;
    return waiting && !keptThere ? kept(person, category) : null;
  };

  const eventKey: ResealKeys["event"] = async (person, category, position, before, was) => {
    const written = (one: Forgetting): boolean => one.position > position;
    if (before !== undefined && before.from.length > 0)
      return followed(person, category, before, written);
    const reached = await reachedOnItsWay(person, before, was, written);
    if (was === undefined && (await endedOnItsWay(person, before, written))) {
      return thrownAway(person);
    }
    const elsewhere = await followedFrom(person, category, reached, before?.waits);
    if (elsewhere !== null) return elsewhere;
    const passedBy = isPassedBy(before, was, category);
    const reaching = (await forgettingsOf(person)).filter((by) => !passedBy(by));
    const first = firstCovering(reaching, category, position);
    if (first === null) return kept(person, category);
    switch (first.cover) {
      case "retained":
        return retainedBy(person, category, first.forgetting);
      case "forgot":
        return thrownAway(person);
    }
  };

  const payloadKey: ResealKeys["payload"] = async (person, category, at, before, was) => {
    const written = (one: Forgetting): boolean => at === null || one.timestamp > at;
    if (before !== undefined && before.from.length > 0)
      return followed(person, category, before, written);
    const reached = await reachedOnItsWay(person, before, was, written);
    // As one in the clear is where its field is, one a forgetting kept what is there of included, or
    // where its move waits.
    const isElsewhere = reached.some(
      ({ there }) => there !== category && (was === undefined || before?.waits?.(there) === true),
    );
    if (isElsewhere) return thrownAway(person);
    const elsewhere = await followedFrom(person, category, reached, before?.waits);
    if (elsewhere !== null) return elsewhere;
    const [last, key] = await Promise.all([
      lastCovering(person, category, isPassedBy(before, was, category)),
      current(person, category),
    ]);
    if (key === null) return last === undefined ? kept(person, category) : thrownAway(person);
    return last !== undefined && (at === null || last.timestamp > at)
      ? thrownAway(person)
      : { key, discarded: false };
  };

  return {
    open: openSealedWith(keys),
    noteMoves,
    noteInstead: (fingerprint) => {
      if (last !== undefined) last.key = fingerprint;
    },
    noteEndedIn: (fingerprint, from, record) => {
      for (const one of ended) {
        if (one.record === record && one.key.key.fingerprint === from) one.within = fingerprint;
      }
    },
    event: async (person, category, position, before, was) => {
      const chosen = await eventKey(person, category, position, before, was);
      return before === undefined ? chosen : noting(person, category, chosen, before);
    },
    payload: async (person, category, at, before, was) => {
      const chosen = await payloadKey(person, category, at, before, was);
      return before === undefined ? chosen : noting(person, category, chosen, before);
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
 * A value to seal: its field, the category of the field, and the fingerprint of each key what it is
 * made of opened under, none for one the record held in the clear.
 */
export interface FieldToSeal {
  readonly field: string;
  readonly category: string;
  readonly from: readonly string[];
  // Every category what it is made of was sealed in, left out for one the record held in the clear.
  readonly sealedIn?: readonly string[] | undefined;
  // The other categories what it is made of was copied from, which it goes on going with.
  readonly sources?: readonly CopySource[] | undefined;
  // For one the record held in the clear, in a copy restored.
  readonly was?: ClearWasFunction;
  // For one an event stored in an older shape held in the clear: the names each value it is made of
  // went by up to the field, `null` where nothing tells.
  readonly namedAs?: () => readonly (readonly string[] | null)[];
  // For the same, whether an event that waits keeps any of those in the clear.
  readonly leftInClear?: () => boolean;
  /**
   * For a value that gives another marked field too, the names it went by up to this one, and when
   * it was written.
   */
  readonly split?: { readonly names: readonly string[]; readonly written: string };
  /**
   * For a value of an event stored in an older shape: the names the event holds what it is made of
   * under.
   */
  readonly heldAs?: readonly string[];
  /**
   * For what a stored command holds sealed: the names it holds it under, that of the field or, in an
   * older shape, others.
   */
  readonly stored?: readonly string[];
}

/**
 * What resealing one record takes: the person its marks name, the values it holds in the clear or
 * moves to another category, and how its stored value reads once they are sealed, each under the
 * key chosen for it.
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
 * A plan once what it moves is opened: the values it seals, and the record as it reads once they
 * are sealed, each under the key `keyOf` gives its field.
 */
export interface OpenedReseal<Value> {
  readonly sealing: readonly FieldToSeal[];
  // The fields sealed for good again in the shape the record is rewritten in, where its upcasts
  // could not tell which of them what a redaction sealed for good gives: every marked one left
  // `null`.
  readonly guessed?: readonly string[];
  // For an event stored in an older shape: the names of what it holds sealed that gives several
  // marked fields.
  readonly splits?: ReadonlySet<string>;
  seal(keyOf: (field: string) => PersonalKey): Promise<Value>;
  // For an event stored in an older shape that stays in it.
  inPlace?(): ClearInPlace;
}

export interface SealedIn {
  readonly category: string;
  readonly key: PersonalKey;
}

/**
 * What an event that stays in an older shape holds in the clear and gives fields its current shape
 * marks, and nothing else, by its stored name: those fields, and the event with each such value
 * sealed where it is, as `sealing` says. What it holds sealed stays as it is.
 */
export interface ClearInPlace {
  readonly giving: ReadonlyMap<string, readonly FieldToSeal[]>;
  // The same for those left in the clear.
  readonly left: ReadonlyMap<string, readonly FieldToSeal[]>;
  seal(sealing: ReadonlyMap<string, SealedIn>): Promise<unknown>;
}

/**
 * A value opened, with the key it was under.
 */
export interface OpenedValue {
  readonly value: unknown;
  readonly key: PersonalKey;
  // For a copy, as a process's state holds.
  readonly sources?: readonly CopySource[];
}

/**
 * Opens a sealed value found `at` its place, `null` when no key the person holds opens it any more,
 * or, for the value of `field` moving `into` another category, when it stays where it is.
 */
export interface OpenSealedFunction {
  (sealed: SealedValue, at: SealedAt, into?: string, field?: string): Promise<OpenedValue | null>;
}

/**
 * `null` for a record with nothing to reseal; `unsealable` for one holding personal values in the
 * clear that names no person to seal them under, or another person than the one it was sealed
 * for.
 */
export type ResealPlanOf<Value> = ResealPlan<Value> | "unsealable" | null;

const sealFields = async (
  payload: Readonly<Record<string, unknown>>,
  sealing: readonly FieldToSeal[],
  places: FieldPlaces,
  person: string,
  keyOf: (field: string) => PersonalKey,
): Promise<Record<string, unknown>> => {
  const sealed: Record<string, unknown> = { ...payload };
  for (const { field, category, sealedIn, sources } of sealing) {
    const key = keyOf(field);
    sealed[field] = await sealCopy({
      key,
      place: places(field).place,
      person,
      category: key.category ?? category,
      sealedIn,
      sources,
      value: payload[field],
    });
  }
  return sealed;
};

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
  readonly sealing: readonly FieldToSeal[];
}

const openMoved = async (
  fields: Readonly<Record<string, unknown>>,
  places: FieldPlaces,
  clear: readonly string[],
  moved: readonly string[],
  open: OpenSealedFunction,
  marks: PersonalMarks,
  clearIn: ClearInFunction | undefined,
): Promise<Opened> => {
  const opened: Record<string, unknown> = { ...fields };
  const sealing: FieldToSeal[] = clear.map((field) => ({
    field,
    category: fieldCategory(marks, field),
    from: [],
    ...(clearIn === undefined ? {} : { was: (asked: string) => clearIn(field, asked) }),
  }));
  for (const field of moved) {
    const sealed = fields[field] as SealedValue;
    const category = fieldCategory(marks, field);
    const value = await open(sealed, places(field), category, field);
    if (value === null) continue;
    opened[field] = value.value;
    sealing.push({
      field,
      category,
      from: [sealed.$personal.key],
      sealedIn: categoriesSealedIn(sealed),
      sources: value.sources,
    });
  }
  return { fields: opened, sealing };
};

/**
 * In a copy restored, the category the database it was taken from had brought what the copy holds
 * in the clear of a field to, or had it in at `asked`, `undefined` for the one the field is marked
 * in. A plan given it seals the values of those fields alone, and moves none.
 */
export interface ClearInFunction {
  (field: string, asked?: string): string | undefined;
}

const markedWhere = (marks: PersonalMarks, clearIn: ClearInFunction | undefined): PersonalMarks => {
  if (clearIn === undefined) return marks;
  const there = marks.fields.flatMap((field) => {
    const category = clearIn(field);
    return category === undefined ? [] : [[field, category] as const];
  });
  return {
    ...marks,
    fields: there.map(([field]) => field),
    categories: { ...marks.categories, ...Object.fromEntries(there) },
  };
};

export interface PlanPayloadResealArgs {
  readonly marks: PersonalMarks | null;
  readonly payload: unknown;
  /**
   * The id of the aggregate, which names the person when the marks name no field.
   */
  readonly aggregateId: string;
  /**
   * Of the stored command it is the payload of.
   */
  readonly places: FieldPlaces;
  readonly clearIn?: ClearInFunction | undefined;
}

export interface PlanPayloadResealFunction {
  (args: PlanPayloadResealArgs): ResealPlanOf<Record<string, unknown>>;
}

/**
 * For a command's payload, as a scheduled command or a dead letter holds it: its marked fields
 * that hold a value in the clear, sealed as `sealCommandPayload` seals them, and those sealed under
 * another category than the field's, sealed anew under their own.
 */
export const planPayloadReseal: PlanPayloadResealFunction = ({
  marks: declared,
  payload,
  aggregateId,
  places,
  clearIn,
}) => {
  if (declared === null || !isRecord(payload)) return null;
  const marks = markedWhere(declared, clearIn);
  const clear = marks.fields.filter(
    (field) => payload[field] !== undefined && !isSealed(payload[field]),
  );
  const person = marks.person === null ? aggregateId : personNamedBy(payload[marks.person]);
  const moved = clearIn === undefined ? movedFields(marks, payload, person) : [];
  if (clear.length === 0 && moved.length === 0) return null;
  if (person === null) return "unsealable";
  return {
    person,
    opened: async (open) => {
      const { fields, sealing } = await openMoved(
        payload,
        places,
        clear,
        moved,
        open,
        marks,
        clearIn,
      );
      if (sealing.length === 0) return null;
      return { sealing, seal: (keyOf) => sealFields(fields, sealing, places, person, keyOf) };
    },
  };
};

export interface PlanEventResealArgs {
  readonly event: StoredEvent;
  readonly aggregates: AggregatesRuntime;
  readonly processes: Pick<ProcessesRuntime, "byName">;
  readonly clearIn?: ClearInFunction | undefined;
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
  places: FieldPlaces,
  marks: PersonalMarks,
  fields: Readonly<Record<string, unknown>>,
  clear: readonly string[],
  person: string | null,
  seal: (
    person: string,
    fields: Readonly<Record<string, unknown>>,
    sealing: readonly FieldToSeal[],
    keyOf: (field: string) => PersonalKey,
  ) => Promise<Value>,
  moves: boolean,
  clearIn: ClearInFunction | undefined,
): ResealPlanOf<Value> => {
  const moved = moves ? movedFields(marks, fields, person) : [];
  if (clear.length === 0 && moved.length === 0 && event.person !== null) return null;
  if (person === null || (event.person !== null && event.person !== person)) {
    return clear.length === 0 ? null : "unsealable";
  }
  return {
    person,
    opened: async (open) => {
      const { fields: opened, sealing } = await openMoved(
        fields,
        places,
        clear,
        moved,
        open,
        marks,
        clearIn,
      );
      if (sealing.length === 0 && event.person !== null) return null;
      return { sealing, seal: (keyOf) => seal(person, opened, sealing, keyOf) };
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
export const planEventReseal: PlanEventResealFunction = ({
  event,
  aggregates,
  processes,
  clearIn,
}) => {
  const places = eventPlaces(aggregates, event);
  const retired = isRetiredType(aggregates, event.aggregateType, event.type);
  if (retired && clearIn !== undefined) return null;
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
    const { marks: declared, elsewhere } = retired
      ? retiredMarks()
      : { marks: processes.byName[process]?.personal ?? null, elsewhere: [] };
    if (declared === null) return elsewhere.length > 0 ? "unsealable" : null;
    const marks = markedWhere(declared, clearIn);
    const clear = marks.fields.filter(
      (field) => holdsValue(state[field]) && !isSealed(state[field]),
    );
    if (clear.length === 0 && clearIn !== undefined) return null;
    const person = statePersonOf({ marks, state, instanceId: event.aggregateId });
    const plan = planned(
      event,
      places,
      marks,
      state,
      clear,
      person,
      async (named, opened, sealing, keyOf) => ({
        ...(event.payload as object),
        state: await sealState({
          marks,
          state: opened,
          places,
          person: named,
          key: async (_person, category, field) => {
            const one = sealing.find((each) => each.field === field);
            const key = keyOf(field);
            return {
              key,
              category: key.category ?? category,
              sealedIn: one?.sealedIn ?? [],
              sources: one?.sources,
            };
          },
        }),
      }),
      !retired && clearIn === undefined,
      clearIn,
    );
    return withElsewhere(plan, elsewhere);
  }
  const aggregate = aggregates.byName[event.aggregateType];
  const { marks: declared, elsewhere } = retired
    ? retiredMarks()
    : { marks: aggregate?.eventsByType[event.type]?.personal ?? null, elsewhere: [] };
  const { payload } = event;
  if (!isRecord(payload)) return null;
  if (declared === null) return elsewhere.length > 0 ? "unsealable" : null;
  const marks = markedWhere(declared, clearIn);
  const clear = marks.fields.filter(
    (field) => payload[field] !== undefined && !isSealed(payload[field]),
  );
  if (clear.length === 0 && clearIn !== undefined) return null;
  const person = marks.person === null ? event.aggregateId : personNamedBy(payload[marks.person]);
  const plan = planned(
    event,
    places,
    marks,
    payload,
    clear,
    person,
    (named, opened, sealing, keyOf) => sealFields(opened, sealing, places, named, keyOf),
    !retired && clearIn === undefined,
    clearIn,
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
  // With `clear` as `"left"`, a value made of none the event held sealed stays in the clear. The
  // fields of `keeping` that the current schema does not declare, which it is written without, stay
  // there where they are made of one the event held sealed, or, left in the clear, where the event
  // names nobody yet: a redaction is to end them.
  opened(
    open: OpenSealedFunction,
    clear?: "left",
    keeping?: readonly string[],
  ): Promise<OpenedReseal<unknown>>;
}

export interface PlanUpcastResealFunction {
  (args: UpcastRewriteArgs): UpcastPlan | BareRewrite | "unsealable" | null;
}

export interface HoldingFunction {
  (held: Readonly<Record<string, unknown>>, sealed: SealedValue): string | undefined;
}

/**
 * The field that holds the envelope, whose nonce no other has.
 */
export const holding: HoldingFunction = (held, { $personal: { key, iv } }) =>
  Object.keys(held).find((field) => {
    const value = held[field];
    return isSealed(value) && value.$personal.key === key && value.$personal.iv === iv;
  });

interface OpenedPayload {
  readonly fields: Readonly<Record<string, unknown>>;
  // The key each field that opened opened under, of those sealed for the person.
  readonly from: ReadonlyMap<string, string>;
  readonly sources: ReadonlyMap<string, readonly CopySource[]>;
}

// The payload with every value it holds sealed opened, `null` where no key opens it any more.
const openedAll = async (
  payload: Readonly<Record<string, unknown>>,
  open: OpenSealedFunction,
  person: string,
  places: FieldPlaces,
): Promise<OpenedPayload> => {
  const fields: Record<string, unknown> = { ...payload };
  const from = new Map<string, string>();
  const sources = new Map<string, readonly CopySource[]>();
  for (const [field, value] of Object.entries(payload)) {
    if (!isSealed(value)) continue;
    const opened = await open(value, places(field));
    fields[field] = opened?.value ?? null;
    if (opened !== null && value.$personal.person === person) {
      from.set(field, value.$personal.key);
      sources.set(field, opened.sources ?? []);
    }
  }
  return { fields, from, sources };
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

const sealedInOf = (holder: unknown, field: string): readonly string[] => {
  const value = isRecord(holder) ? holder[field] : undefined;
  return isSealed(value) ? categoriesSealedIn(value) : [];
};

interface ClearGivingArgs {
  readonly shape: OlderShape;
  readonly held: Readonly<Record<string, unknown>>;
  // What it holds, opened.
  readonly payload: Readonly<Record<string, unknown>>;
  readonly sealing: readonly FieldToSeal[];
  // The fields of its current shape that its schema does not declare.
  readonly undeclared: readonly string[];
}

// The marked fields each value held in the clear gives, by its stored name, alone or once the sealed
// ones it is held beside are forgotten. `left`, those of the ones no reseal takes in that shape: a
// forgetting would leave `null` a field nothing marks, or what the upcasts throw on.
const clearGiving = ({
  shape,
  held,
  payload,
  sealing,
  undeclared,
}: ClearGivingArgs): Pick<ClearInPlace, "giving" | "left"> => {
  const nulled = (names: readonly string[]): Readonly<Record<string, unknown>> => ({
    ...payload,
    ...Object.fromEntries(names.map((name) => [name, null])),
  });
  const reads = (names: readonly string[]): boolean => shape.shapesOf(nulled(names)) !== null;
  const byField = new Map(sealing.map((value) => [value.field, value]));
  const giving = new Map<string, readonly FieldToSeal[]>();
  const left = new Map<string, readonly FieldToSeal[]>();
  const forgotten = Object.keys(held).filter((name) => isSealed(held[name]));
  for (const [name, value] of Object.entries(held)) {
    if (!holdsValue(value) || isSealed(value)) continue;
    const fields = new Set(
      [payload, nulled(forgotten)]
        .flatMap((beside) => fedBy({ shape, payload: beside, at: 0, field: name }) ?? [])
        .filter((field) => !undeclared.includes(field)),
    );
    const given = [...fields].flatMap((field) => byField.get(field) ?? []);
    if (given.length === 0) continue;
    const together = [...giving.keys(), name];
    const goes =
      given.length === fields.size &&
      reads([name]) &&
      reads(together) &&
      reads([...together, ...forgotten]);
    (goes ? giving : left).set(name, given);
  }
  return { giving, left };
};

const NOTHING_REDACTED: RedactedFeeds = { fields: [], guessed: false };

const upcastPlanOf = (
  { event, aggregates }: UpcastRewriteArgs,
  rewrite: UpcastRewrite,
  person: string,
): UpcastPlan => {
  const { runtime, marks, state } = rewrite;
  const places = eventPlaces(aggregates, event);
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
    opened: async (open, clear, keeping = []) => {
      const all = isRecord(held) ? await openedAll(held, open, person, places) : null;
      const stored = all?.fields ?? held;
      const shape = shaped(stored);
      const declared = declaredIn(runtime.schema, shape);
      const beside = keeping.filter(
        (field) =>
          isRecord(shape) &&
          isRecord(declared) &&
          !Object.hasOwn(declared, field) &&
          holdsValue(shape[field]),
      );
      const current = beside.length === 0 ? declared : declaredIn(runtime.schema, shape, beside);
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
      const unsealed = (field: string): boolean =>
        isRecord(current) && current[field] !== undefined && !isSealed(current[field]);
      const gone = feeds.fields.filter(unsealed);
      // A marked field is one the schema declares, so the upcasts carry no envelope there; one
      // that held one all the same is left as it is, not sealed again.
      const pending = [...marks.fields, ...beside].filter(
        (field) => isRecord(current) && sealable(current[field]) && !gone.includes(field),
      );
      // What each value is made of, which it follows: a redaction's feeds are gone, not followed.
      const older = olderShapeThrough(
        runtime.upcasts.slice(event.metadata.schemaVersion - 1),
        contextOf(event),
      );
      const payload = all?.fields ?? {};
      const feeding =
        all === null || pending.length === 0
          ? new Map<string, readonly string[]>()
          : fedFrom({ shape: older, payload, fields: [...all.from.keys()] });
      const clearHeld = (): ReturnType<typeof clearGiving> => {
        heldClear ??= clearGiving({
          shape: older,
          held: isRecord(held) ? held : {},
          payload,
          sealing: given,
          undeclared: isRecord(shape) ? undeclaredIn(runtime.schema, shape) : [],
        });
        return heldClear;
      };
      let heldClear: ReturnType<typeof clearGiving> | undefined;
      const given: readonly FieldToSeal[] = pending.map((field) => {
        const made = copiedFrom(
          isRecord(current) ? current[field] : undefined,
          feeding.get(field) ?? [],
          payload,
        );
        const [first] = made;
        const splits =
          first !== undefined &&
          made.length === 1 &&
          marks.fields.some((other) => other !== field && feeding.get(other)?.includes(first));
        const names = splits ? namesThrough({ shape: older, payload, stored: first, field }) : null;
        const sources = mergedSources(made.flatMap((one) => all?.sources.get(one) ?? []));
        return {
          field,
          category: beside.includes(field)
            ? (made
                .map((one) => (held as Record<string, unknown>)[one])
                .filter(isSealed)
                .map(categoryOf)[0] ?? DEFAULT_PERSONAL_CATEGORY)
            : fieldCategory(marks, field),
          from: [...new Set(made.map((one) => all?.from.get(one) as string))],
          sealedIn: made.flatMap((one) => sealedInOf(held, one)),
          ...(sources.length === 0 ? {} : { sources }),
          heldAs: made,
          ...(made.length === 0 && isRecord(stored)
            ? {
                namedAs: () => namesInTheClear({ shape: older, held: stored, current, field }),
                leftInClear: () =>
                  [...clearHeld().left.values()].flat().some((value) => value.field === field),
              }
            : {}),
          ...(names === null ? {} : { split: { names, written: event.timestamp } }),
        };
      });
      const unmade = given.filter(({ field, from }) => from.length === 0 && beside.includes(field));
      // One a redaction is to end is sealed whole: what else quotes any of it goes by what it held.
      const whole = isRecord(current)
        ? Object.fromEntries(
            Object.entries(current).filter(
              ([field]) => keeping.includes(field) && marks.fields.includes(field),
            ),
          )
        : {};
      // Of an event that names nobody yet, any value may be the person's: left for the redaction.
      const kept = clear === "left" && event.person === null;
      const sealing =
        clear === "left"
          ? given.filter(({ from }) => from.length > 0)
          : given.filter((one) => !unmade.includes(one));
      return {
        sealing,
        ...(feeds.guessed && gone.length > 0 ? { guessed: gone } : {}),
        splits: new Set(
          [...(all?.from.keys() ?? [])].filter(
            (name) => given.filter(({ heldAs }) => heldAs?.includes(name)).length > 1,
          ),
        ),
        inPlace: () => ({
          ...clearHeld(),
          seal: async (sealing) => {
            const written: Record<string, unknown> = { ...(held as Record<string, unknown>) };
            for (const [name, { category, key }] of sealing) {
              written[name] = await seal({
                key,
                place: places(name).place,
                person,
                category: key.category ?? category,
                value: written[name],
              });
            }
            return withHolder(event, written);
          },
        }),
        seal: async (keyOf) => {
          if (!isRecord(current)) return withHolder(event, current);
          const written = await sealFields(
            { ...prunedIn(runtime.schema, current), ...whole },
            sealing,
            places,
            person,
            keyOf,
          );
          if (!kept) for (const { field } of unmade) delete written[field];
          if (gone.length === 0) return withHolder(event, written);
          const disposable = await createDisposableKey();
          for (const field of gone) {
            written[field] = await seal({
              key: disposable,
              place: places(field).place,
              person,
              category: fieldCategory(marks, field),
              value: current[field],
              redacted: true,
            });
          }
          return withHolder(event, written);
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
 * appends, under the person it was sealed for, or else the one the current shape names. A key the
 * current schema does not declare is left out of it. `null` for any other event.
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
        : {
            bare: withHolder(
              event,
              isRecord(current)
                ? prunedIn(
                    runtime.schema,
                    declaredIn(runtime.schema, current) as Record<string, unknown>,
                  )
                : current,
            ),
            schemaVersion: runtime.schemaVersion,
          };
    }
  }
  return upcastPlanOf(args, rewrite, person);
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
  return rewrite === null ? null : upcastPlanOf(args, rewrite, person);
};

export interface PersonYetNamedFunction {
  (args: Pick<PlanEventResealArgs, "event" | "aggregates" | "processes">): string | null;
}

// Whom the walk would name in an event that names nobody, as one stored before its type marked
// anything; `null` where it would name nobody, or its upcasts cannot read it.
export const personYetNamed: PersonYetNamedFunction = ({ event, aggregates, processes }) => {
  try {
    const plan =
      planUpcastReseal({ event, aggregates }) ?? planEventReseal({ event, aggregates, processes });
    return plan === null || plan === "unsealable" || "bare" in plan ? null : plan.person;
  } catch {
    return null;
  }
};
