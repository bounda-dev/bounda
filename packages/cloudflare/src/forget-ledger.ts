import {
  ConfigurationError,
  forgetLedgerExpiryLogOf,
  type Logger,
  type Registry,
} from "@bounda-dev/core";
import {
  byForgetLedgerOrder,
  byLanding,
  type ForgetLedger,
  type ForgetLedgerEntry,
  type ForgetLedgerMark,
  type ForgetLedgerPosition,
  fenceError,
  forgottenReasonOf,
  LANDED_PER_MS,
  type LandedForgetLedgerEntry,
  type LedgerDisclosure,
  type LedgerReached,
  type LedgerRedaction,
  type LedgerRestriction,
  ledgerAppliedAgainOf,
  ledgerDisclosureOf,
  nextFence,
  runtimeText,
  type TenantFence,
} from "@bounda-dev/core/adapter";
import { defineForgetLedger, type ForgetLedgerDefinition } from "@bounda-dev/core/config";
import { type KvPlacementOptions, keptInKv, kvPlacementOf, kvStoreId } from "./kv-placement.ts";
import { workersLogger } from "./logger.ts";
import { inWorkerRuntime, LEDGER_IN_OBJECT } from "./worker-runtime.ts";

/**
 * How long Workers KV may take to show a written key in `list`.
 */
export const KV_LIST_DELAY_MS = 60_000;

// The latest time a `Date` holds, in milliseconds: keys hold what is left of it, so the newest
// entry lists first. Any time from 1970 on leaves sixteen digits, which sort as numbers do.
const LATEST_MS = 8_640_000_000_000_000;
const LIST_LIMIT = 1_000;
// What follows an entry's time in its key: the committed copy and the intention have keys of their
// own, so no write of one ever lands over the other.
const COMMITTED = ":";
const INTENDED = "~";
const KEY = /^(\d+)([:~])(.*)$/s;
// Apart from the entries' keys, each entry again under where it landed, counting down too, so the
// latest write lists first; its metadata and value are the entry's, so a read needs no other key.
// Under the ledger's root, where its expiry lists it, beside every object's entries: no tenant's
// name, as `encodeURIComponent` writes it, starts with `%l`.
const LANDED_KEY = /^(\d+)([:~])(.*)$/s;
// Below the thousand operations a Worker's invocation may make, with its lists.
export const KV_CLEAR_BATCH = 500;
export const MARKS_PREFIX = "bounda/forget-ledger-marks/";
// A key for each forgotten tenant's ledger its clear emptied, `<prefix>` after it: what a put still
// under way when the object was reset lands under after it is removed by
// `sweepForgottenKvForgetLedger`. Its metadata says when that last looked, `CLEARED_SWEEP`.
export const CLEARED_PREFIX = "bounda/forget-ledger-cleared/";
// How long after a clear its ledger is first looked at again, doubling each time nothing landed,
// up to a day.
export const CLEARED_SWEEP_FIRST_MS = 60 * 60_000;
export const CLEARED_SWEEP_MAX_MS = 24 * 60 * 60_000;
// A mark keeps a key for each value and time raised, the value counting down from the largest a
// value may be, so the highest lists first, and for each value the earliest time: a raise writes its
// own key and never one another raise wrote. Any value a generation, a count or a time reaches
// leaves sixteen digits, which sort as numbers do; a key written before marks kept the time has
// none, and reads as raised at the epoch.
const MARK_KEY = /^(\d+)(?:\/(\d+))?$/;
// The values a prune removes at most, within what one invocation may do.
const MARK_PRUNE = 500;
const FENCES_PREFIX = "bounda/forget-ledger-fences/";
// The soonest KV lets a key expire, in seconds from now.
const KV_MIN_TTL_S = 60;
// The most KV takes as a key's metadata, in bytes of its JSON.
const KV_METADATA_BYTES = 1_024;

// `categories` is left out for a forgetting of the person as a whole, as every entry written
// before categories was.
interface EntryMetadata {
  readonly personId: string;
  readonly forgottenAt: string;
  readonly categories?: readonly string[];
  // Absent from a key written before entries kept them.
  readonly reason?: string;
  readonly fingerprints?: readonly string[];
  // The categories and the fingerprints are the key's value instead, as JSON: they did not fit.
  readonly inValue?: true;
  // Only on an intention a ledger wrote under the committed copy's key, before intentions had keys
  // of their own.
  readonly committed?: false;
  readonly reached?: LedgerReached;
  readonly appliedAgain?: ForgetLedgerPosition;
  // When the object put the key, in milliseconds times `LANDED_PER_MS`; absent from a key written
  // before entries kept it.
  readonly landed?: number;
}

// What the value of an entry `inValue` holds: always where the entry records a change of
// restrictions or a redaction, whose payload can outgrow the metadata.
interface SpilledEntry {
  readonly categories: readonly string[] | null;
  readonly fingerprints?: readonly string[];
  readonly restriction?: LedgerRestriction;
  readonly redaction?: LedgerRedaction;
  readonly disclosure?: LedgerDisclosure;
}

interface StoredEntry {
  readonly metadata: EntryMetadata;
  readonly value: string;
}

const timeKey = (forgottenAt: string): string => String(LATEST_MS - Date.parse(forgottenAt));

// As many digits for any landing up to the largest safe integer, which sort as numbers do.
const landingKey = (landed: number): string =>
  String(Number.MAX_SAFE_INTEGER - landed).padStart(16, "0");

const sizeOf = (metadata: EntryMetadata): number =>
  new TextEncoder().encode(JSON.stringify(metadata)).length;

// A list reads the metadata alone, so an entry is kept there, but for the categories and keys of
// a person with too many to fit, which a read then fetches from the key's value.
const storedOf = (
  {
    personId,
    forgottenAt,
    categories,
    reason,
    fingerprints,
    restriction,
    redaction,
    disclosure,
    reached,
    appliedAgain,
  }: ForgetLedgerEntry,
  landed: number,
): StoredEntry => {
  const stood = {
    ...(reached === undefined ? {} : { reached }),
    ...(appliedAgain === undefined
      ? {}
      : {
          appliedAgain: { eventId: appliedAgain.eventId, forgottenAt: appliedAgain.forgottenAt },
        }),
    landed,
  };
  const full: EntryMetadata = {
    personId,
    forgottenAt,
    ...(categories === null ? {} : { categories }),
    reason,
    ...(fingerprints === undefined ? {} : { fingerprints }),
    ...stood,
  };
  if (
    restriction === undefined &&
    redaction === undefined &&
    disclosure === undefined &&
    sizeOf(full) <= KV_METADATA_BYTES
  ) {
    return { metadata: full, value: "" };
  }
  const spilled: SpilledEntry = {
    categories,
    ...(fingerprints === undefined ? {} : { fingerprints }),
    ...(restriction === undefined ? {} : { restriction }),
    ...(redaction === undefined ? {} : { redaction }),
    ...(disclosure === undefined ? {} : { disclosure }),
  };
  return {
    metadata: { personId, forgottenAt, reason, inValue: true, ...stood },
    value: JSON.stringify(spilled),
  };
};

const isTextList = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

// What a value holds of its entry, `null` when it is gone or holds something else: the entry is
// then left out, rather than read as a forgetting of the person as a whole.
const spilledIn = (value: string | null): SpilledEntry | null => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value ?? "null");
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const categories: unknown = Reflect.get(parsed, "categories");
  const fingerprints: unknown = Reflect.get(parsed, "fingerprints");
  const restriction: unknown = Reflect.get(parsed, "restriction");
  const redaction: unknown = Reflect.get(parsed, "redaction");
  const disclosure: unknown = Reflect.get(parsed, "disclosure");
  if (categories !== null && !isTextList(categories)) return null;
  if (restriction !== undefined && !isRestriction(restriction)) return null;
  if (redaction !== undefined && !isRedaction(redaction)) return null;
  const read = disclosure === undefined ? undefined : ledgerDisclosureOf(disclosure);
  if (read === null) return null;
  return {
    categories,
    ...(isTextList(fingerprints) ? { fingerprints } : {}),
    ...(restriction === undefined ? {} : { restriction }),
    ...(redaction === undefined ? {} : { redaction }),
    ...(read === undefined ? {} : { disclosure: read }),
  };
};

const isRedaction = (value: unknown): value is LedgerRedaction =>
  typeof value === "object" && value !== null && Array.isArray(Reflect.get(value, "events"));

const isRestriction = (value: unknown): value is LedgerRestriction =>
  typeof value === "object" &&
  value !== null &&
  typeof Reflect.get(value, "type") === "string" &&
  typeof Reflect.get(value, "payload") === "object" &&
  Reflect.get(value, "payload") !== null;

/**
 * Where every object's entries live, each under its own name.
 */
export const KV_FORGET_LEDGER_ROOT = "bounda/forget-ledger/";

// When an entry kept `keepForMs` expires, in seconds as KV takes it; `null` once it is past.
const expirationOf = (forgottenAt: string, keepForMs: number, now: number): number | null => {
  const expiresAt = Date.parse(forgottenAt) + keepForMs;
  if (!(expiresAt > now)) return null;
  return Math.max(Math.ceil(expiresAt / 1000), Math.floor(now / 1000) + KV_MIN_TTL_S);
};

const entryOf = (
  metadata: EntryMetadata,
  eventId: string,
  {
    categories,
    fingerprints,
    restriction,
    redaction,
    disclosure,
  }: Partial<SpilledEntry> = metadata,
): ForgetLedgerEntry | null => {
  // One whose application cannot be read is left out, rather than read as the entry it applied.
  const appliedAgain =
    metadata.appliedAgain === undefined ? undefined : ledgerAppliedAgainOf(metadata.appliedAgain);
  if (appliedAgain === null) return null;
  const entry: ForgetLedgerEntry = {
    personId: metadata.personId,
    categories: isTextList(categories) ? [...categories] : null,
    eventId,
    forgottenAt: metadata.forgottenAt,
    reason: forgottenReasonOf(metadata.reason),
  };
  return {
    ...entry,
    ...(isTextList(fingerprints) ? { fingerprints: [...fingerprints] } : {}),
    ...(restriction === undefined ? {} : { restriction }),
    ...(redaction === undefined ? {} : { redaction }),
    ...(disclosure === undefined ? {} : { disclosure }),
    ...(metadata.committed === false ? { committed: false as const } : {}),
    ...(isReached(metadata.reached) ? { reached: metadata.reached } : {}),
    ...(appliedAgain === undefined ? {} : { appliedAgain }),
  };
};

const isReached = (value: unknown): value is LedgerReached =>
  typeof value === "object" &&
  value !== null &&
  typeof Reflect.get(value, "position") === "number" &&
  typeof Reflect.get(value, "generation") === "number";

interface ListedEntry {
  readonly name: string;
  readonly metadata: EntryMetadata;
  readonly forgottenAt: string;
  readonly eventId: string;
}

export interface CreateKvForgetLedgerArgs {
  readonly namespace: KVNamespace;
  /**
   * Put in front of every key: what keeps one tenant's entries apart.
   */
  readonly prefix: string;
  /**
   * Expire each entry this long after its `forgottenAt`, which KV does by itself; kept until `clear`
   * when omitted.
   */
  readonly keepForMs?: number | undefined;
  /**
   * The ledger's `storeId`, the same for every tenant whose entries the namespace holds.
   */
  readonly storeId?: string;
}

export interface CreateKvForgetLedgerFunction {
  (args: CreateKvForgetLedgerArgs): ForgetLedger;
}

/**
 * One key per entry, `<prefix><time>:<eventId>`, with the person and the time in its metadata, and
 * `<prefix><time>~<eventId>` for an intention until its committed copy lands: KV does not show a
 * key written in another location at once, so no write looks at what the other wrote.
 * KV lists keys in order and starts nowhere but at the first, so the time is kept counting down:
 * the newest entries list first, and a read stops listing at the first entry it does not need.
 * That leaves the oldest entries last, out of reach of a prune, so with `keepForMs` each key
 * expires on its own instead, and an entry already past it is not written.
 */
// Where the copy of each entry under where it landed is kept, for a ledger keeping its own under
// `prefix`.
export const landedPrefixOf = (prefix: string): string =>
  `${KV_FORGET_LEDGER_ROOT}%landed/${prefix}`;

export const createKvForgetLedger: CreateKvForgetLedgerFunction = ({
  namespace,
  prefix,
  keepForMs,
  storeId,
}) => {
  // Apart from the entries' keys, so no list of entries meets one.
  const markKey = (name: string): string => `${MARKS_PREFIX}${prefix}${name}`;
  const landedPrefix = landedPrefixOf(prefix);
  const markValueKey = (name: string, value: number): string =>
    `${markKey(name)}/${Number.MAX_SAFE_INTEGER - value}`;
  const markValueKeyAt = (name: string, { value, raisedAt }: ForgetLedgerMark): string =>
    `${markValueKey(name, value)}/${String(Date.parse(raisedAt)).padStart(16, "0")}`;
  const markOf = (name: string, key: string): ForgetLedgerMark | null => {
    const parsed = MARK_KEY.exec(key.slice(markKey(name).length + 1));
    if (parsed === null) return null;
    const [, value = "", raisedAt = "0"] = parsed;
    return {
      value: Number.MAX_SAFE_INTEGER - Number(value),
      raisedAt: new Date(Number(raisedAt)).toISOString(),
    };
  };
  // Every value raised, in the order KV lists them: the highest first.
  const marksOf = async (
    name: string,
  ): Promise<readonly (readonly [string, ForgetLedgerMark])[]> => {
    const listed: (readonly [string, ForgetLedgerMark])[] = [];
    for (let cursor: string | undefined; ; ) {
      const page = await namespace.list({
        prefix: `${markKey(name)}/`,
        limit: LIST_LIMIT,
        ...(cursor === undefined ? {} : { cursor }),
      });
      for (const { name: key } of page.keys) {
        const mark = markOf(name, key);
        if (mark !== null) listed.push([key, mark]);
      }
      if (page.list_complete) break;
      cursor = page.cursor;
    }
    return listed;
  };
  const committedKey = ({ forgottenAt, eventId }: ForgetLedgerEntry): string =>
    `${prefix}${timeKey(forgottenAt)}${COMMITTED}${eventId}`;
  const intentionKey = ({ forgottenAt, eventId }: ForgetLedgerEntry): string =>
    `${prefix}${timeKey(forgottenAt)}${INTENDED}${eventId}`;
  // KV cannot check a key in the same step as it writes another: the tenant's own object, the one
  // writer of its ledger, checks the fence it set itself as well as the one KV holds, and waits for
  // its writes under way before a fence it sets is in force, so they land before it.
  const fenceKey = `${FENCES_PREFIX}${prefix}`;
  let own: TenantFence | null = null;
  let running = 0;
  let drained: (() => void)[] = [];
  // When each append under way put its keys: a read hands out no entry put after the earliest,
  // since the reconciliation reads past the latest landing it was handed, and an append given up
  // for the ledger's timeout may still land. Kept in memory alone: nothing outside a storage a
  // restore takes back records a put but the put, so what is under way when the object is reset is
  // a write the ledger did not take in time.
  const underWay = new Map<number, number>();
  const storedFence = async (): Promise<TenantFence> => {
    const stored = await namespace.get(fenceKey);
    return stored === null ? { state: "open" } : (JSON.parse(stored) as TenantFence);
  };
  const currentFence = async (): Promise<TenantFence> => {
    const stored = await storedFence();
    if (own === null || stored.state === "forgotten") return stored;
    return own;
  };
  const behindFence = async (write: () => Promise<void>): Promise<void> => {
    const fences = [own, await storedFence()].filter(
      (fence): fence is Exclude<TenantFence, { state: "open" }> =>
        fence !== null && fence.state !== "open",
    );
    // A forgetting wins over a freeze, whichever of the two says it.
    const refusing = fences.find(({ state }) => state === "forgotten") ?? fences[0];
    if (refusing !== undefined) throw fenceError(refusing);
    running += 1;
    try {
      await write();
    } finally {
      running -= 1;
      if (running === 0) {
        const waiting = drained;
        drained = [];
        for (const resume of waiting) resume();
      }
    }
  };
  return {
    visibilityDelayMs: KV_LIST_DELAY_MS,
    ...(storeId === undefined ? {} : { storeId }),
    append: (entries, { landedAfter = 0 } = {}) =>
      behindFence(async () => {
        const now = Date.now();
        const landed = Math.max(now * LANDED_PER_MS, landedAfter + 1);
        underWay.set(landed, (underWay.get(landed) ?? 0) + 1);
        const put = async (key: string, entry: ForgetLedgerEntry): Promise<void> => {
          const { metadata, value } = storedOf(entry, landed);
          const landedKey = `${landedPrefix}${landingKey(landed)}${key.slice(prefix.length).replace(/^\d+/, "")}`;
          if (keepForMs === undefined) {
            await Promise.all([
              namespace.put(key, value, { metadata }),
              namespace.put(landedKey, value, { metadata }),
            ]);
            return;
          }
          const expiration = expirationOf(entry.forgottenAt, keepForMs, now);
          if (expiration === null) return;
          await Promise.all([
            namespace.put(key, value, { metadata, expiration }),
            namespace.put(landedKey, value, { metadata, expiration }),
          ]);
        };
        // An intention never writes the committed key, so it never lands over a committed copy,
        // whatever KV shows of it where it is written. The committed copy removes the intention
        // once it landed; one written again after that reads as committed all the same.
        try {
          await Promise.all(
            entries.map(async (entry) => {
              if (entry.committed === false) return put(intentionKey(entry), entry);
              await put(committedKey(entry), entry);
              await namespace.delete(intentionKey(entry));
            }),
          );
        } finally {
          const left = (underWay.get(landed) ?? 1) - 1;
          if (left === 0) underWay.delete(landed);
          else underWay.set(landed, left);
        }
      }),
    read: async ({ after, limit }) => {
      const oldest = after === undefined ? null : timeKey(after.forgottenAt);
      const found = new Map<string, ListedEntry>();
      // Intentions whose committed copy lists too: a put given up for the ledger's timeout that
      // landed after the copy removed its key.
      const orphans: string[] = [];
      let cursor: string | undefined;
      for (;;) {
        const page = await namespace.list<EntryMetadata>({
          prefix,
          limit: LIST_LIMIT,
          ...(cursor === undefined ? {} : { cursor }),
        });
        let past = false;
        for (const { name, metadata } of page.keys) {
          const parsed = KEY.exec(name.slice(prefix.length));
          if (parsed === null) continue;
          const [, time = "", separator, eventId = ""] = parsed;
          if (oldest !== null && time > oldest) {
            past = true;
            break;
          }
          if (!metadata) continue;
          const listed: ListedEntry = {
            name,
            metadata: separator === INTENDED ? { ...metadata, committed: false } : metadata,
            forgottenAt: metadata.forgottenAt,
            eventId,
          };
          // `:` sorts before `~`: the committed copy lists before the intention of the same entry,
          // and wins over it.
          const kept = found.get(eventId);
          if (kept === undefined) found.set(eventId, listed);
          // A committed copy lists first, at most once: what follows of the entry is an intention.
          else if (kept.metadata.committed !== false) orphans.push(name);
        }
        if (past || page.list_complete) break;
        cursor = page.cursor;
      }
      // Removed behind the fence, as any write: a fence that refuses leaves them, read as before.
      if (orphans.length > 0) {
        await behindFence(async () => {
          await Promise.all(orphans.slice(0, KV_CLEAR_BATCH).map((name) => namespace.delete(name)));
        }).catch(() => undefined);
      }
      const candidates = [...found.values()]
        .filter((entry) => after === undefined || byForgetLedgerOrder(entry, after) > 0)
        .sort(byForgetLedgerOrder);
      // Only the values of the entries handed out, a page's worth at once; one whose value is
      // gone is left out and the next takes its place, so a short page means the ledger ends.
      const entries: ForgetLedgerEntry[] = [];
      for (let start = 0; entries.length < limit && start < candidates.length; ) {
        const batch = candidates.slice(start, start + limit - entries.length);
        start += batch.length;
        const values = await Promise.all(
          batch.map(async ({ name, metadata, eventId }) => {
            if (metadata.inValue !== true) return entryOf(metadata, eventId);
            const spilled = spilledIn(await namespace.get(name));
            return spilled === null ? null : entryOf(metadata, eventId, spilled);
          }),
        );
        for (const entry of values) if (entry !== null) entries.push(entry);
      }
      return entries;
    },
    // Lists from the latest landing down to `after`, since KV lists from the first key alone. Of an
    // entry's landings, its latest committed copy's stands, else its latest intention's: the
    // others, a copy appended again or an intention it superseded, are left out and removed behind
    // the fence, as a read removes an intention whose copy landed.
    readLanded: async ({ after, limit }) => {
      const oldest = after === undefined ? null : landingKey(after.landed);
      const standing = new Map<string, { readonly entry: ListedEntry; readonly landed: number }>();
      const stale: string[] = [];
      for (let cursor: string | undefined; ; ) {
        const page = await namespace.list<EntryMetadata>({
          prefix: landedPrefix,
          limit: LIST_LIMIT,
          ...(cursor === undefined ? {} : { cursor }),
        });
        let past = false;
        for (const { name, metadata } of page.keys) {
          const parsed = LANDED_KEY.exec(name.slice(landedPrefix.length));
          if (parsed === null) continue;
          const [, landing = "", separator, eventId = ""] = parsed;
          if (oldest !== null && landing > oldest) {
            past = true;
            break;
          }
          if (!metadata || typeof metadata.landed !== "number") continue;
          const intended = separator === INTENDED;
          // Listed latest first: a landing that stands already was put after this one.
          const kept = standing.get(eventId);
          if (kept !== undefined && (intended || kept.entry.metadata.committed !== false)) {
            stale.push(name);
            continue;
          }
          if (kept !== undefined) stale.push(kept.entry.name);
          standing.set(eventId, {
            landed: metadata.landed,
            entry: {
              name,
              metadata: intended ? { ...metadata, committed: false } : metadata,
              forgottenAt: metadata.forgottenAt,
              eventId,
            },
          });
        }
        if (past || page.list_complete) break;
        cursor = page.cursor;
      }
      if (stale.length > 0) {
        await behindFence(async () => {
          await Promise.all(stale.slice(0, KV_CLEAR_BATCH).map((name) => namespace.delete(name)));
        }).catch(() => undefined);
      }
      const listed = [...standing.values()];
      const horizon = Math.min(...underWay.keys(), Number.POSITIVE_INFINITY);
      const candidates = listed
        .filter(
          ({ entry, landed }) =>
            landed < horizon &&
            (after === undefined || byLanding({ landed, eventId: entry.eventId }, after) > 0),
        )
        .sort((a, b) =>
          byLanding(
            { landed: a.landed, eventId: a.entry.eventId },
            { landed: b.landed, eventId: b.entry.eventId },
          ),
        );
      const entries: LandedForgetLedgerEntry[] = [];
      for (let start = 0; entries.length < limit && start < candidates.length; ) {
        const batch = candidates.slice(start, start + limit - entries.length);
        start += batch.length;
        const values = await Promise.all(
          batch.map(async ({ entry: { name, metadata, eventId }, landed }) => {
            const spilled =
              metadata.inValue === true ? spilledIn(await namespace.get(name)) : undefined;
            if (spilled === null) return null;
            const entry = entryOf(metadata, eventId, spilled);
            return entry === null ? null : { ...entry, landed };
          }),
        );
        for (const entry of values) if (entry !== null) entries.push(entry);
      }
      return entries;
    },
    readMark: async (name) => (await marksOf(name)).map(([, mark]) => mark),
    // KV has no compare: each raise writes a key of its own, so of two instances raising at once,
    // from whatever reading, neither lands over the other and the mark never goes down.
    raiseMark: (name, mark) => behindFence(() => namespace.put(markValueKeyAt(name, mark), "")),
    // Of the values raised before, the highest lists first, if this location shows it: it stays.
    pruneMarks: async (name, before) => {
      const pruned = (await marksOf(name))
        .filter(([, { raisedAt }]) => raisedAt < before)
        .slice(1, MARK_PRUNE + 1);
      await Promise.all(pruned.map(([key]) => namespace.delete(key)));
    },
    // Listed whole before the first delete, so no page is listed past keys a delete moved. KV
    // deletes one key a call, so each clear deletes at most `KV_CLEAR_BATCH`, within the
    // operations one invocation may make and the ledger's timeout.
    clear: async () => {
      const names: string[] = [];
      for (const listed of [prefix, landedPrefix, markKey("")]) {
        for (let cursor: string | undefined; ; ) {
          const page = await namespace.list({
            prefix: listed,
            limit: LIST_LIMIT,
            ...(cursor === undefined ? {} : { cursor }),
          });
          names.push(...page.keys.map(({ name }) => name));
          if (page.list_complete) break;
          cursor = page.cursor;
        }
      }
      await Promise.all(names.slice(0, KV_CLEAR_BATCH).map((name) => namespace.delete(name)));
      if (names.length > KV_CLEAR_BATCH) return false;
      // A forgotten tenant's, whose fence KV holds: a put of an object reset with it under way may
      // land after, which the sweep removes from then on.
      if ((await storedFence()).state === "forgotten") {
        const metadata: ClearedSweep = { sweptAt: Date.now(), every: CLEARED_SWEEP_FIRST_MS };
        await namespace.put(`${CLEARED_PREFIX}${prefix}`, "", { metadata });
      }
      return true;
    },
    fence: {
      read: currentFence,
      set: async (asked) => {
        const next = nextFence(await currentFence(), asked);
        // Written even when this object already held it: what KV holds may say otherwise.
        if (next.state === "open") await namespace.delete(fenceKey);
        else await namespace.put(fenceKey, JSON.stringify(next));
        own = next;
        if (running > 0) await new Promise<void>((resume) => drained.push(resume));
        return next;
      },
    },
  };
};

export type KvForgetLedgerOptions = KvPlacementOptions & {
  /**
   * The name of the KV namespace's binding in `wrangler.jsonc`.
   */
  readonly binding: string;
};

export interface KvForgetLedgerFunction {
  (options: KvForgetLedgerOptions): ForgetLedgerDefinition;
}

// The metadata of a cleared ledger's key: when the sweep last looked, and how long it waits until
// it looks again.
export interface ClearedSweep {
  readonly sweptAt: number;
  readonly every: number;
}

// The binding each `kvForgetLedger` names, by the definition it returns.
const bindings = new WeakMap<object, string>();

export interface KvForgetLedgerBindingOfFunction {
  (value: unknown): string | null;
}

// The binding of a ledger `kvForgetLedger` defined, `null` for any other.
export const kvForgetLedgerBindingOf: KvForgetLedgerBindingOfFunction = (value) =>
  typeof value === "object" && value !== null ? (bindings.get(value) ?? null) : null;

export const isKvNamespace = (value: unknown): value is KVNamespace =>
  typeof value === "object" &&
  value !== null &&
  typeof Reflect.get(value, "put") === "function" &&
  typeof Reflect.get(value, "list") === "function";

/**
 * A forget ledger in a Workers KV namespace, for `runtime.personalData.forgetLedger.store` of an app on
 * Cloudflare: outside the Durable Object, so restoring the object's storage to an earlier time
 * leaves it whole. Every object keeps its entries under its tenant: its name, or the id itself for
 * one reached through an id without a name. KV lists a new key within about a minute, so an object
 * that starts, or finds a restore, reads the ledger once more after `KV_LIST_DELAY_MS`: a
 * forgetting made in the last minute before a restore is applied by then, and `app.restored()`
 * called within that minute of a start, where it would count nothing, resolves only after it. A read
 * hands out no entry put after a write of the object's own still under way; one still under way when
 * the object is reset, as a restore of its storage resets it, may land after the next object has
 * read past it, and is then never read: an app that is not strict loses to a restore what KV did not take
 * within the ledger's `timeout`, a strict one nothing. A binding missing from
 * the object's `env` fails its start with `ConfigurationError`, and so does opening it outside a
 * Worker. KV holds its keys to no
 * jurisdiction, so an app whose `cloudflare()` names one refuses it with `ConfigurationError`,
 * unless it declares where it may keep them under a `safeguard`: use `durableObjectForgetLedger`
 * there otherwise.
 */
export const kvForgetLedger: KvForgetLedgerFunction = ({ binding, ...placement }) => {
  const definition = keptInKv(
    defineForgetLedger(
      ({ env, tenant, keepForMs }) => {
        if (!inWorkerRuntime()) {
          throw runtimeText(
            new ConfigurationError(
              `runtime.personalData.forgetLedger.store names the KV binding ${binding}, which only a Worker holds, and this runs outside one: ${LEDGER_IN_OBJECT}; bounda forget-ledger expire reaches the namespace through wrangler`,
            ),
          );
        }
        const namespace: unknown = Reflect.get(env, binding);
        if (!isKvNamespace(namespace)) {
          throw runtimeText(
            new ConfigurationError(
              `runtime.personalData.forgetLedger.store names the KV binding ${binding}, which the Worker's env does not hold: add it under kv_namespaces in wrangler.jsonc`,
            ),
          );
        }
        return createKvForgetLedger({
          namespace,
          prefix: `${KV_FORGET_LEDGER_ROOT}${encodeURIComponent(tenant)}/`,
          keepForMs,
          storeId: kvStoreId("forget-ledger", binding, KV_FORGET_LEDGER_ROOT),
        });
      },
      kvPlacementOf(placement, "runtime.personalData.forgetLedger.store"),
    ),
  );
  bindings.set(definition, binding);
  return definition;
};

/**
 * A key of the ledger's namespace as KV lists it.
 */
export interface KvLedgerKey {
  readonly name: string;
  /**
   * When KV expires it, in seconds since 1970; absent for a key kept for good.
   */
  readonly expiration?: number | undefined;
  readonly metadata?: unknown;
}

/**
 * A key written again, as it was, to expire at `expiration`.
 */
export interface KvLedgerPut {
  readonly key: string;
  /**
   * `null` for a key whose value holds the entry's categories and keys: it is written again with
   * the value it has, which the caller reads first, and left alone when that is gone.
   */
  readonly value: string | null;
  readonly expiration: number;
  readonly metadata: unknown;
}

export interface KvForgetLedgerExpiry {
  readonly expire: readonly KvLedgerPut[];
  /**
   * The keys already older than `keepFor`, which KV would not take an expiration for.
   */
  readonly remove: readonly string[];
}

export interface PlanKvForgetLedgerExpiryArgs {
  readonly keys: readonly KvLedgerKey[];
  readonly keepForMs: number;
  readonly now: number;
}

export interface PlanKvForgetLedgerExpiryFunction {
  (args: PlanKvForgetLedgerExpiryArgs): KvForgetLedgerExpiry;
}

/**
 * What gives every entry the expiration `keepFor` sets, for keys written before `keepFor` was set,
 * or while it was longer: a key that expires no later is left alone, and a key that is not an
 * entry of the ledger is never touched.
 */
export const planKvForgetLedgerExpiry: PlanKvForgetLedgerExpiryFunction = ({
  keys,
  keepForMs,
  now,
}) => {
  const expire: KvLedgerPut[] = [];
  const remove: string[] = [];
  for (const { name, expiration: current, metadata } of keys) {
    const forgottenAt: unknown =
      typeof metadata === "object" && metadata !== null
        ? Reflect.get(metadata, "forgottenAt")
        : undefined;
    if (typeof forgottenAt !== "string" || Number.isNaN(Date.parse(forgottenAt))) continue;
    const expiration = expirationOf(forgottenAt, keepForMs, now);
    if (expiration === null) remove.push(name);
    else if (current === undefined || current > expiration) {
      const inValue = Reflect.get(metadata as object, "inValue") === true;
      expire.push({ key: name, value: inValue ? null : "", expiration, metadata });
    }
  }
  return { expire, remove };
};

/**
 * What an expiry gives one tenant's entries, as the access log records it.
 */
export interface KvTenantExpiry {
  readonly tenant: string;
  /**
   * How many entries are given an expiration, the first to go at `expiresFrom` and the last at
   * `expiresUntil`, and how many are removed at once, already past `keepFor`.
   */
  readonly entries: number;
  readonly expiresFrom: string | null;
  readonly expiresUntil: string | null;
  readonly removed: number;
}

export interface KvExpiryByTenantFunction {
  (expiry: KvForgetLedgerExpiry): readonly KvTenantExpiry[];
}

// The tenant whose entry a key is, `null` for a key whose tenant does not decode: one no ledger
// wrote, and the copy of an entry under where it landed, `%landed`, which counts once with the
// entry and decodes to no tenant.
const entryTenantOf = (key: string): string | null => {
  // A split gives one part at least.
  const encoded = key.slice(KV_FORGET_LEDGER_ROOT.length).split("/")[0] as string;
  try {
    return decodeURIComponent(encoded);
  } catch {
    return null;
  }
};

/**
 * What an expiry gives each tenant's entries, by tenant in code-unit order, an entry counted once
 * though it has a second key under where it landed.
 */
export const kvExpiryByTenant: KvExpiryByTenantFunction = ({ expire, remove }) => {
  const tenants = new Map<
    string,
    { entries: number; from: number; until: number; removed: number }
  >();
  const of = (tenant: string) => {
    const found = tenants.get(tenant) ?? {
      entries: 0,
      from: Number.POSITIVE_INFINITY,
      until: Number.NEGATIVE_INFINITY,
      removed: 0,
    };
    tenants.set(tenant, found);
    return found;
  };
  // Counted one by one: a namespace may hold more expirations than a call takes arguments.
  for (const { key, expiration } of expire) {
    const tenant = entryTenantOf(key);
    if (tenant === null) continue;
    const counted = of(tenant);
    counted.entries += 1;
    counted.from = Math.min(counted.from, expiration * 1000);
    counted.until = Math.max(counted.until, expiration * 1000);
  }
  for (const key of remove) {
    const tenant = entryTenantOf(key);
    if (tenant !== null) of(tenant).removed += 1;
  }
  // In code-unit order, as `sort` orders strings by default.
  return [...tenants.keys()].sort().map((tenant) => {
    const { entries, from, until, removed } = tenants.get(tenant) as ReturnType<typeof of>;
    return {
      tenant,
      entries,
      expiresFrom: entries === 0 ? null : new Date(from).toISOString(),
      expiresUntil: entries === 0 ? null : new Date(until).toISOString(),
      removed,
    };
  });
};

export interface ExpireKvForgetLedgerArgs {
  readonly namespace: KVNamespace;
  readonly keepForMs: number;
  /**
   * Defaults to now.
   */
  readonly now?: number;
  /**
   * The app's registry, whose `app/audit.ts` receives a record of what the expiry gives each
   * tenant's entries.
   */
  readonly registry: Registry;
  /**
   * The Worker's `env`, as `onPersonalDataAccess` receives it.
   */
  readonly env: object;
  /**
   * Where the records go without `app/audit.ts`, and a record its hook fails to take. Defaults to
   * Workers Logs.
   */
  readonly logger?: Logger;
  /**
   * Who runs it, named in each record, as `as` names who acts.
   */
  readonly actor?: string | undefined;
}

export interface ExpireKvForgetLedgerFunction {
  (args: ExpireKvForgetLedgerArgs): Promise<KvForgetLedgerExpiry>;
}

/**
 * Gives every object's entries in the namespace the expiration `keepFor` sets, as
 * `planKvForgetLedgerExpiry` decides, from a Worker, as `bounda forget-ledger expire` does from a
 * terminal. Resolves to what it changed. Run it once after setting or shortening `keepFor`: the
 * entries written from then on expire on their own. Records in the access log what it gives each
 * tenant's entries, as `expireForgetLedger`: `failed` when a write rejected, with what it was
 * giving them. Rejects with what the hook throws, once every record is tried, and throws
 * `ConfigurationError` when the registry's `app/audit.ts` does not export `onPersonalDataAccess`.
 */
export const expireKvForgetLedger: ExpireKvForgetLedgerFunction = async ({
  namespace,
  keepForMs,
  now = Date.now(),
  registry,
  env,
  logger = workersLogger,
  actor,
}) => {
  const record = forgetLedgerExpiryLogOf({ registry, logger });
  const keys: KvLedgerKey[] = [];
  for (let cursor: string | undefined; ; ) {
    const page = await namespace.list({
      prefix: KV_FORGET_LEDGER_ROOT,
      limit: LIST_LIMIT,
      ...(cursor === undefined ? {} : { cursor }),
    });
    keys.push(...page.keys);
    if (page.list_complete) break;
    cursor = page.cursor;
  }
  const expiry = planKvForgetLedgerExpiry({ keys, keepForMs, now });
  const recordEach = async (outcome: "ok" | "failed", error: unknown): Promise<void> => {
    const unrecorded: unknown[] = [];
    for (const { tenant, ...detail } of kvExpiryByTenant(expiry)) {
      await record({ env, tenant, actor, outcome, error, detail }).catch((failure: unknown) => {
        unrecorded.push(failure);
      });
    }
    if (unrecorded.length > 0) throw unrecorded[0];
  };
  try {
    await Promise.all([
      ...expiry.expire.map(async ({ key, value, expiration, metadata }) => {
        const kept = value ?? (await namespace.get(key));
        if (kept !== null) await namespace.put(key, kept, { expiration, metadata });
      }),
      ...expiry.remove.map((key) => namespace.delete(key)),
    ]);
  } catch (error) {
    // The write's error, not a record's, which the access log logged already.
    await recordEach("failed", error).catch(() => undefined);
    throw error;
  }
  await recordEach("ok", undefined);
  return expiry;
};
