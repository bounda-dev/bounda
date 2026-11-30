import type { CheckpointStore } from "../../adapter/storage/checkpoint-store.ts";
import type { ForgetLedger, ForgetLedgerMark } from "../../adapter/storage/forget-ledger.ts";
import type { Clock } from "../../contracts/clock.ts";

// The checkpoint row that keeps the highest landing the database has read of any ledger store:
// every write the app appends lands past it, so none lands below what the database read already,
// though the store is new or the writer's clock runs behind. It goes back with a restored copy.
export const FORGET_LEDGER_LANDED = "forget-ledger:landed";

// The mark that tells a ledger's store apart from every other: a random value raised the first
// time an app reads the store, and a higher one when a restore makes it read a store whose reads
// lag again from the first. The highest value raised is the store's.
export const FORGET_LEDGER_STORE_MARK = "forget-ledger:store";

export interface ScopedForgetLedgerFunction {
  (ledger: ForgetLedger, scope: string): ForgetLedger;
}

// The ledger whose store keeps its mark under a name of the configuration that opened it: a copy
// of the store named by another configuration, as one a ledger moved to with its entries, is a
// store apart from the one it was copied from, whose instances may write on. No scope leaves the
// ledger as it is.
export const scopedForgetLedger: ScopedForgetLedgerFunction = (ledger, scope) => {
  if (scope === "") return ledger;
  const named = (name: string): string =>
    name === FORGET_LEDGER_STORE_MARK ? `${FORGET_LEDGER_STORE_MARK}:${scope}` : name;
  const { readLanded, prune, pruneMarks, tenants, forTenant, close } = ledger;
  return {
    append: (entries, options) => ledger.append(entries, options),
    read: (args) => ledger.read(args),
    readMark: (name) => ledger.readMark(named(name)),
    raiseMark: (name, mark) => ledger.raiseMark(named(name), mark),
    clear: () => ledger.clear(),
    fence: ledger.fence,
    ...(ledger.visibilityDelayMs === undefined
      ? {}
      : { visibilityDelayMs: ledger.visibilityDelayMs }),
    ...(ledger.storeId === undefined ? {} : { storeId: ledger.storeId }),
    ...(readLanded === undefined ? {} : { readLanded: (args) => readLanded.call(ledger, args) }),
    ...(prune === undefined ? {} : { prune: (args) => prune.call(ledger, args) }),
    ...(pruneMarks === undefined
      ? {}
      : { pruneMarks: (name, before) => pruneMarks.call(ledger, named(name), before) }),
    ...(tenants === undefined ? {} : { tenants: () => tenants.call(ledger) }),
    ...(forTenant === undefined
      ? {}
      : {
          forTenant: async (tenant) =>
            scopedForgetLedger(await forTenant.call(ledger, tenant), scope),
        }),
    ...(close === undefined ? {} : { close: () => close.call(ledger) }),
  };
};

export interface StoreScopeOfFunction {
  (
    source: { readonly kind: string; readonly name?: string; readonly options?: unknown },
    ledger: Pick<ForgetLedger, "storeId">,
  ): string;
}

// FNV-1a, 64 bits, in base 36: what tells one configuration from another in a mark's name, kept
// in the store that configuration opens, never the text it hashes.
const hashOf = (text: string): string => {
  let hash = 0xcbf29ce484222325n;
  for (let index = 0; index < text.length; index += 1) {
    hash = ((hash ^ BigInt(text.charCodeAt(index))) * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(36);
};

// What names the store in the configuration that opened it: an adapter's kind and options, or the
// `storeId` a definition gives as text. None for a memory adapter, a store of its own whatever its
// options, nor for a definition that gives no text, which a copy of its store then shares.
export const storeScopeOf: StoreScopeOfFunction = (source, { storeId }) => {
  if (source.kind === "bounda-adapter") {
    if (source.name === "memory") return "";
    try {
      return hashOf(`${source.name}:${JSON.stringify(source.options)}`);
    } catch {
      return "";
    }
  }
  return typeof storeId === "string" ? hashOf(storeId) : "";
};

export interface LandedRowOfFunction {
  (store: number): string;
}

// The checkpoint row that keeps where the last write the database has read of the store `store`
// tells landed: a store the database never read, as one a ledger moved to, reads from the first,
// and a store that the instances of another configuration read never moves it.
export const landedRowOf: LandedRowOfFunction = (store) => `${FORGET_LEDGER_LANDED}@${store}`;

const storeOf = (raised: readonly ForgetLedgerMark[]): number | null =>
  raised.length === 0 ? null : Math.max(...raised.map(({ value }) => value));

export interface LandedRowInFunction {
  (ledger: Pick<ForgetLedger, "readMark">): Promise<string | null>;
}

// The row of the store the ledger keeps its entries in, `null` for one with no mark yet.
export const landedRowIn: LandedRowInFunction = async (ledger) => {
  const store = storeOf(await ledger.readMark(FORGET_LEDGER_STORE_MARK));
  return store === null ? null : landedRowOf(store);
};

export interface LandedCursorOfFunction {
  (
    ledger: Pick<ForgetLedger, "readMark">,
    checkpoints: Pick<CheckpointStore, "get"> | null,
  ): Promise<number>;
}

// Where the last write the database has read of the ledger's store landed, `0` for a store it
// never read or one that has no mark yet.
export const landedCursorOf: LandedCursorOfFunction = async (ledger, checkpoints) => {
  if (checkpoints === null) return 0;
  const row = await landedRowIn(ledger);
  return row === null ? 0 : checkpoints.get(row);
};

// A random value from 1 to `2 ** bits`: a new store's, of a forty-bit spread so two stores
// hardly ever draw the same, or a renewed one's step past it, of thirty-two, so a store is renewed
// a million times before its value runs past what a number holds exactly.
const randomStore = (bits: 32 | 40): number => {
  const [high = 0, low = 0] = crypto.getRandomValues(new Uint32Array(2));
  return (high % 2 ** (bits - 32)) * 2 ** 32 + low + 1;
};

export interface Landing {
  // The row of the ledger's store, its mark raised first if it has none; `null` when the store
  // has none and refuses one, as a frozen tenant's does: the database then reads it from the
  // first, and keeps nothing of where.
  row(): Promise<string | null>;
  // Raises a value above every one the store's mark holds, so the database reads it from the
  // first: what a restore found does on a ledger whose reads lag, where the copy may hold a
  // cursor past writes made after it was taken and before another copy was put back.
  renew(): Promise<void>;
  // The highest landing a reconciliation of this instance may move the store's row to now, on a
  // ledger whose reads lag: none for `visibilityDelayMs` after the instance started, as a write of
  // an instance before it may not show yet, and none past where a write of its own landed until
  // `visibilityDelayMs` after it settled. `Infinity` on any other ledger.
  cap(): number;
}

export interface LandingLedger {
  readonly ledger: ForgetLedger;
  readonly landing: Landing;
}

export interface LandingLedgerArgs {
  readonly ledger: ForgetLedger;
  readonly checkpoints: () => Pick<CheckpointStore, "get">;
  readonly clock: Clock;
  // Whether the store's mark may be raised: never once the tenant is known forgotten, whose
  // ledger keeps no mark.
  readonly raises?: () => boolean;
}

export interface LandingLedgerFunction {
  (args: LandingLedgerArgs): LandingLedger;
}

// The ledger whose appends land past the highest landing the database has read, and what tells
// where the database reads its store from.
export const landingLedger: LandingLedgerFunction = ({
  ledger,
  checkpoints,
  clock,
  raises = () => true,
}) => {
  const delayMs = ledger.visibilityDelayMs ?? 0;
  const startedAt = clock.now().getTime();
  // The highest value this instance raised, which a store whose reads lag may not show yet.
  let raised = 0;
  const raise = async (above: number): Promise<number> => {
    const value = above + randomStore(above === 0 ? 40 : 32);
    await ledger.raiseMark(FORGET_LEDGER_STORE_MARK, {
      value,
      raisedAt: clock.now().toISOString(),
    });
    raised = Math.max(raised, value);
    return value;
  };
  // The highest value raised that this instance knows of.
  const known = async (): Promise<number> =>
    Math.max(raised, storeOf(await ledger.readMark(FORGET_LEDGER_STORE_MARK)) ?? 0);
  // Where each append of this instance lands past at the least, from before it reads that until
  // `delayMs` after it settled, `null` while under way.
  // None on a ledger whose reads show every write at once.
  const appends =
    delayMs === 0 ? null : new Map<symbol, { floor: number; settledAt: number | null }>();
  const { readLanded, prune, pruneMarks, close } = ledger;
  return {
    ledger: {
      read: (args) => ledger.read(args),
      readMark: (name) => ledger.readMark(name),
      raiseMark: (name, mark) => ledger.raiseMark(name, mark),
      clear: () => ledger.clear(),
      fence: ledger.fence,
      ...(ledger.visibilityDelayMs === undefined
        ? {}
        : { visibilityDelayMs: ledger.visibilityDelayMs }),
      ...(ledger.storeId === undefined ? {} : { storeId: ledger.storeId }),
      ...(readLanded === undefined ? {} : { readLanded: (args) => readLanded.call(ledger, args) }),
      ...(prune === undefined ? {} : { prune: (args) => prune.call(ledger, args) }),
      ...(pruneMarks === undefined
        ? {}
        : { pruneMarks: (name, before) => pruneMarks.call(ledger, name, before) }),
      ...(close === undefined ? {} : { close: () => close.call(ledger) }),
      append: async (entries, options) => {
        const kept = { floor: Number.NEGATIVE_INFINITY, settledAt: null as number | null };
        const key = Symbol();
        appends?.set(key, kept);
        try {
          kept.floor = Math.max(
            options?.landedAfter ?? 0,
            await checkpoints().get(FORGET_LEDGER_LANDED),
          );
          await ledger.append(entries, { landedAfter: kept.floor });
        } finally {
          kept.settledAt = clock.now().getTime();
        }
      },
    },
    landing: {
      row: async () => {
        const value = await known();
        if (value > 0) return landedRowOf(value);
        if (!raises()) return null;
        return raise(0).then(landedRowOf, () => null);
      },
      renew: async () => {
        if (raises()) await raise(await known());
      },
      cap: () => {
        if (appends === null) return Number.POSITIVE_INFINITY;
        const now = clock.now().getTime();
        if (now < startedAt + delayMs) return Number.NEGATIVE_INFINITY;
        let cap = Number.POSITIVE_INFINITY;
        for (const [key, { floor, settledAt }] of appends) {
          if (settledAt !== null && settledAt + delayMs <= now) appends.delete(key);
          else cap = Math.min(cap, floor);
        }
        return cap;
      },
    },
  };
};
