import type { Storage } from "../../adapter/adapter.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import type { StoredTypes } from "../aggregate/stored-types.ts";
import { type GuardedEventStore, withReadGuard } from "../aggregate/upcasting.ts";

export interface WithEventGuardArgs {
  readonly storage: Storage;
  readonly aggregates: AggregatesRuntime;
  readonly stored: StoredTypes;
}

export interface GuardedStorage extends Omit<Storage, "eventStore"> {
  readonly eventStore: GuardedEventStore;
}

export interface WithEventGuardFunction {
  (args: WithEventGuardArgs): GuardedStorage;
}

/**
 * The storage as written, whose event store, and the one of every transaction and of `forgotten()`,
 * reads events as stored but refuses every one newer code wrote, as `withReadGuard` does: for the
 * runtime's own work on the store, which writes events again in place or tells what they hold.
 */
export const withEventGuard: WithEventGuardFunction = ({ storage, aggregates, stored }) => ({
  ...storage,
  eventStore: withReadGuard({ eventStore: storage.eventStore, aggregates, stored }),
  forgotten: () => withEventGuard({ storage: storage.forgotten(), aggregates, stored }),
  transact: (work) =>
    storage.transact((transaction) =>
      work({
        ...transaction,
        eventStore: withReadGuard({ eventStore: transaction.eventStore, aggregates, stored }),
      }),
    ),
});
