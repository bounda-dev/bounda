import type { ReadModelStorage, Storage } from "../adapter/adapter.ts";
import { refusing } from "../adapter/refusing.ts";
import type { MemoryEventStore } from "./event-store.ts";
import { FENCED_WRITES } from "./tenant-fence.ts";

const WHAT = "The database";

export interface MemoryStorageToReadFunction {
  (storage: Storage): Storage;
}

export const memoryStorageToRead: MemoryStorageToReadFunction = (storage) => {
  const stores: Storage = {
    ...storage,
    eventStore: refusing(storage.eventStore as MemoryEventStore, FENCED_WRITES.eventStore, WHAT),
    inboxLedger: refusing(storage.inboxLedger, FENCED_WRITES.inboxLedger, WHAT),
    deadLetterStore: refusing(storage.deadLetterStore, FENCED_WRITES.deadLetterStore, WHAT),
    scheduler: refusing(storage.scheduler, FENCED_WRITES.scheduler, WHAT),
    idempotencyStore: refusing(storage.idempotencyStore, FENCED_WRITES.idempotencyStore, WHAT),
    personalKeys: refusing(storage.personalKeys, FENCED_WRITES.personalKeys, WHAT),
    persons: refusing(storage.persons, FENCED_WRITES.persons, WHAT),
    recipients: refusing(storage.recipients, FENCED_WRITES.recipients, WHAT),
    snapshotStore: refusing(storage.snapshotStore, FENCED_WRITES.snapshotStore, WHAT),
    subscriberFailures: refusing(
      storage.subscriberFailures,
      FENCED_WRITES.subscriberFailures,
      WHAT,
    ),
    acceptedDeclaration: refusing(
      storage.acceptedDeclaration,
      FENCED_WRITES.acceptedDeclaration,
      WHAT,
    ),
    indexKeys: refusing(storage.indexKeys, FENCED_WRITES.indexKeys, WHAT),
    checkpointStore: refusing(storage.checkpointStore, FENCED_WRITES.checkpointStore, WHAT),
    tenancy: refusing(storage.tenancy, ["bind", "forget"], WHAT),
    fence: refusing(storage.fence, ["set"], WHAT),
    forgotten: () => read,
  };
  const read: Storage = refusing(stores, ["transact"], WHAT);
  return read;
};

export interface MemoryReadModelToReadFunction {
  <Row extends object>(storage: ReadModelStorage<Row>): ReadModelStorage<Row>;
}

export const memoryReadModelToRead: MemoryReadModelToReadFunction = (storage) =>
  refusing(
    {
      ...storage,
      table: refusing(storage.table, FENCED_WRITES.table, WHAT),
      restricted: {
        ...storage.restricted,
        unrestricted: refusing(storage.restricted.unrestricted, FENCED_WRITES.table, WHAT),
        retained: refusing(storage.restricted.retained, FENCED_WRITES.table, WHAT),
      },
      checkpointStore: refusing(storage.checkpointStore, FENCED_WRITES.checkpointStore, WHAT),
      fence: refusing(storage.fence, ["set"], WHAT),
    },
    ["transact"],
    WHAT,
  );
