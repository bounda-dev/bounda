import type { Storage, StorageTransaction } from "../../adapter/adapter.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import type { StoredTypes } from "../aggregate/stored-types.ts";
import { type GuardedEventStore, withUpcasting } from "../aggregate/upcasting.ts";
import { sealedSnapshots } from "../personal-data/at-rest.ts";
import type { DatabaseSealer } from "../personal-data/blind-index.ts";
import type { PersonalCategories } from "../personal-data/categories.ts";
import { withPersonalData } from "../personal-data/event-store.ts";
import { fieldMovesTold } from "../personal-data/field-moves-told.ts";
import { refusingRedacted } from "../personal-data/redacted-states.ts";
import type { PersonalKeys, PersonalKeyWrapping } from "../personal-data/wrapped-keys.ts";
import type { ProcessesRuntime } from "../process/build-processes.ts";

export interface AppStorageArgs {
  readonly storage: Storage;
  readonly aggregates: AggregatesRuntime;
  readonly processes: Pick<ProcessesRuntime, "byName">;
  readonly categories: PersonalCategories;
  /**
   * The kinds of event the store's catalogue held when the app started.
   */
  readonly stored: StoredTypes;
  readonly wrapping: PersonalKeyWrapping;
  /**
   * Whether the app's ports tell recipients, whose disclosures need each read's fence.
   */
  readonly fenced?: boolean;
  /**
   * What snapshots, and remembered answers that name nobody, are sealed under at rest; `null`, or
   * absent, in an app without keys, whose snapshots hold nothing personal.
   */
  readonly atRest?: DatabaseSealer | null;
}

export interface AppStorageTransaction
  extends Omit<StorageTransaction, "personalKeys" | "eventStore"> {
  readonly personalKeys: PersonalKeys;
  readonly eventStore: GuardedEventStore;
}

export interface AppStorage extends Omit<Storage, "personalKeys" | "transact" | "eventStore"> {
  readonly personalKeys: PersonalKeys;
  readonly eventStore: GuardedEventStore;
  /**
   * What remembered answers that name nobody are sealed under, `null` in an app without keys.
   */
  readonly atRest: DatabaseSealer | null;
  transact<T>(work: (transaction: AppStorageTransaction) => Promise<T>): Promise<T>;
}

export interface AppStorageFunction {
  (args: AppStorageArgs): AppStorage;
}

/**
 * The storage as the kernel uses it: its personal keys, and those of every transaction, also come
 * out ready to seal and open with; its event store, and the one of every transaction, seal and open
 * personal fields and upcast what they read, refusing what newer code wrote, so handlers only ever
 * see current, readable payloads; its snapshots, and those of every transaction, are sealed at
 * rest. The adapter's own `eventStore` stays as written, for the global stream.
 */
export const appStorage: AppStorageFunction = ({
  storage,
  aggregates,
  processes,
  categories,
  stored,
  wrapping,
  fenced = false,
  atRest = null,
}) => {
  const personalKeys = wrapping.over(storage.personalKeys);
  const refusing = refusingRedacted(storage);
  const sealed = <Stores extends Pick<Storage, "snapshotStore">>(
    stores: Stores,
  ): Pick<Storage, "snapshotStore"> => ({
    snapshotStore:
      atRest === null
        ? stores.snapshotStore
        : sealedSnapshots(stores.snapshotStore, atRest, aggregates),
  });
  return {
    ...storage,
    ...sealed(refusing),
    personalKeys,
    atRest,
    eventStore: withUpcasting({
      eventStore: withPersonalData({
        eventStore: refusing.eventStore,
        aggregates,
        processes,
        keys: personalKeys,
        moves: fieldMovesTold({ acceptedDeclaration: storage.acceptedDeclaration, categories }),
        fenced,
      }),
      aggregates,
      stored,
      processes,
    }),
    // A key removed is dropped again once the removal commits: a read made before the commit, as
    // a projection's, may have unwrapped it again meanwhile.
    transact: async (work) => {
      const removed: string[] = [];
      const result = await storage.transact((transaction) => {
        removed.length = 0;
        const over = wrapping.over(transaction.personalKeys);
        const { eventStore, snapshotStore } = transaction;
        const refusing = refusingRedacted({ eventStore, snapshotStore });
        const keys = {
          ...over,
          remove: (person: string, fingerprint: string) => {
            removed.push(person);
            return over.remove(person, fingerprint);
          },
        };
        return work({
          ...transaction,
          ...sealed(refusing),
          personalKeys: keys,
          eventStore: withUpcasting({
            eventStore: withPersonalData({
              eventStore: refusing.eventStore,
              aggregates,
              processes,
              keys,
              moves: fieldMovesTold({
                acceptedDeclaration: transaction.acceptedDeclaration,
                categories,
              }),
            }),
            aggregates,
            stored,
            processes,
          }),
        });
      });
      for (const person of removed) wrapping.drop(person);
      return result;
    },
  };
};
