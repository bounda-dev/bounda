import type { CheckpointStore } from "../../adapter/storage/checkpoint-store.ts";
import type { ForgetLedger, ForgetLedgerMark } from "../../adapter/storage/forget-ledger.ts";
import type { Clock } from "../../contracts/clock.ts";
import { strongForgetLedger } from "./strong-ledger.ts";

// The checkpoint row that keeps the highest landing the database has read of any ledger store:
// every write the app appends lands past it, so none lands below what the database read already,
// though the store is new or the writer's clock runs behind. It goes back with a restored copy.
export const FORGET_LEDGER_LANDED = "forget-ledger:landed";

// The mark that tells a ledger's store apart from every other: a random value raised the first
// time an app reads the store. The highest value raised is the store's.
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
    ...(ledger.storeId === undefined ? {} : { storeId: ledger.storeId }),
    readLanded: (args) => readLanded.call(ledger, args),
    ...(prune === undefined ? {} : { prune: (args) => prune.call(ledger, args) }),
    ...(pruneMarks === undefined
      ? {}
      : { pruneMarks: (name, before) => pruneMarks.call(ledger, named(name), before) }),
    ...(tenants === undefined ? {} : { tenants: () => tenants.call(ledger) }),
    ...(forTenant === undefined
      ? {}
      : {
          forTenant: async (tenant) => {
            const given = await forTenant.call(ledger, tenant);
            try {
              strongForgetLedger(given);
            } catch (error) {
              await given.close?.().catch(() => undefined);
              throw error;
            }
            return scopedForgetLedger(given, scope);
          },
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

// The checkpoint row that says, above `0`, that a restore found waits for the ledger to be read
// whole: the start after an app stopped before it did reconciles as after a restore, young entries
// included, as no instance learns of that restore again.
export const FORGET_LEDGER_RESTORED = "forget-ledger:restored";

// Moves the row past every restore kept before, so a reconciliation that had begun takes only
// those it read of. Resolves to where it left it.
export const keepRestoreFound = async (
  checkpoints: Pick<CheckpointStore, "get" | "compareAndSet">,
  clock: Pick<Clock, "now">,
): Promise<number> => {
  for (;;) {
    const kept = await checkpoints.get(FORGET_LEDGER_RESTORED);
    // By the clock, so a value taken is never kept again.
    const next = Math.max(kept + 1, clock.now().getTime());
    if (await checkpoints.compareAndSet(FORGET_LEDGER_RESTORED, kept, next)) return next;
  }
};

// Where the last write the database has read of the ledger's store landed, `0` for a store it
// never read, one that has no mark yet, or while a restore found waits for it to be read whole.
export const landedCursorOf: LandedCursorOfFunction = async (ledger, checkpoints) => {
  if (checkpoints === null) return 0;
  if ((await checkpoints.get(FORGET_LEDGER_RESTORED)) > 0) return 0;
  const row = await landedRowIn(ledger);
  return row === null ? 0 : checkpoints.get(row);
};

// A random value from 1 to `2 ** 40`, a spread so two stores hardly ever draw the same.
const randomStore = (): number => {
  const [high = 0, low = 0] = crypto.getRandomValues(new Uint32Array(2));
  return (high % 2 ** 8) * 2 ** 32 + low + 1;
};

export interface Landing {
  // The row of the ledger's store, its mark raised first if it has none; `null` when the store
  // has none and refuses one, as a frozen tenant's does: the database then reads it from the
  // first, and keeps nothing of where.
  row(): Promise<string | null>;
}

export interface LandingOfArgs {
  readonly ledger: Pick<ForgetLedger, "readMark" | "raiseMark">;
  readonly clock: Pick<Clock, "now">;
  // Whether the store's mark may be raised: never once the tenant is known forgotten, whose
  // ledger keeps no mark.
  readonly raises: () => boolean;
}

export interface LandingOfFunction {
  (args: LandingOfArgs): Landing;
}

// What tells where the database reads the ledger's store from.
export const landingOf: LandingOfFunction = ({ ledger, clock, raises }) => ({
  row: async () => {
    const store = storeOf(await ledger.readMark(FORGET_LEDGER_STORE_MARK));
    if (store !== null) return landedRowOf(store);
    if (!raises()) return null;
    const value = randomStore();
    return ledger
      .raiseMark(FORGET_LEDGER_STORE_MARK, { value, raisedAt: clock.now().toISOString() })
      .then(
        () => landedRowOf(value),
        () => null,
      );
  },
});

export interface LandingLedger {
  readonly ledger: ForgetLedger;
  readonly landing: Landing;
}

export interface LandingLedgerArgs {
  readonly ledger: ForgetLedger;
  readonly checkpoints: () => Pick<CheckpointStore, "get">;
  readonly clock: Pick<Clock, "now">;
  readonly raises?: LandingOfArgs["raises"];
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
  const { readLanded, prune, pruneMarks, close } = ledger;
  return {
    ledger: {
      read: (args) => ledger.read(args),
      readMark: (name) => ledger.readMark(name),
      raiseMark: (name, mark) => ledger.raiseMark(name, mark),
      clear: () => ledger.clear(),
      fence: ledger.fence,
      ...(ledger.storeId === undefined ? {} : { storeId: ledger.storeId }),
      readLanded: (args) => readLanded.call(ledger, args),
      ...(prune === undefined ? {} : { prune: (args) => prune.call(ledger, args) }),
      ...(pruneMarks === undefined
        ? {}
        : { pruneMarks: (name, before) => pruneMarks.call(ledger, name, before) }),
      ...(close === undefined ? {} : { close: () => close.call(ledger) }),
      append: async (entries, options) => {
        const floor = Math.max(
          options?.landedAfter ?? 0,
          await checkpoints().get(FORGET_LEDGER_LANDED),
        );
        await ledger.append(entries, { landedAfter: floor });
      },
    },
    landing: landingOf({ ledger, clock, raises }),
  };
};
