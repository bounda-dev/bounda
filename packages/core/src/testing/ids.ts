import type { Adapter, Storage } from "../adapter/adapter.ts";
import type { IdGenerator } from "../contracts/ids.ts";

export interface TestIds extends IdGenerator {
  // Moves the sequence past every id the store holds, before the app hands out one.
  continueAfter(storage: Storage): Promise<void>;
}

const PAGE = 500;

// Every `id-<n>` held as a whole string value, at any depth.
const TEST_ID = /"id-(\d+)"/g;

const highestIn = (records: readonly unknown[]): number => {
  let highest = 0;
  for (const match of JSON.stringify(records).matchAll(TEST_ID)) {
    highest = Math.max(highest, Number(match[1]));
  }
  return highest;
};

const highestOffset = async (
  read: (page: { readonly limit: number; readonly offset: number }) => Promise<readonly unknown[]>,
): Promise<number> => {
  let highest = 0;
  for (let offset = 0; ; offset += PAGE) {
    const records = await read({ limit: PAGE, offset });
    highest = Math.max(highest, highestIn(records));
    if (records.length < PAGE) return highest;
  }
};

const highestEvent = async (storage: Storage): Promise<number> => {
  let highest = 0;
  for (let after = 0; ; ) {
    const events = await storage.eventStore.readAll({ afterPosition: after, limit: PAGE });
    highest = Math.max(highest, highestIn(events));
    const last = events.at(-1);
    if (last === undefined || events.length < PAGE) return highest;
    after = last.position;
  }
};

// What the store holds that an app of the test wrote: its events, whose metadata and runtime
// payloads carry the ids of commands, processes and redactions, and the scheduled commands and
// dead letters that no event names. A store the test made fail is left for the app to meet where
// the test means it to.
const highestStored = async (storage: Storage): Promise<number> => {
  const unread = () => 0;
  return Math.max(
    await highestEvent(storage).catch(unread),
    await highestOffset((page) => storage.scheduler.list(page)).catch(unread),
    await highestOffset((page) => storage.deadLetterStore.list(page)).catch(unread),
  );
};

const createTestIds = (): TestIds => {
  let counter = 0;
  return {
    next: () => {
      counter += 1;
      return `id-${counter}`;
    },
    continueAfter: async (storage) => {
      counter = Math.max(counter, await highestStored(storage));
    },
  };
};

const testIds = new WeakMap<Adapter, TestIds>();

export interface TestIdsOfFunction {
  (adapter: Adapter): TestIds;
}

// One sequence for every test app over an adapter, as apps side by side never read what the other
// is about to write; a store reopened through another adapter is read for where it stands.
export const testIdsOf: TestIdsOfFunction = (adapter) => {
  const known = testIds.get(adapter);
  if (known !== undefined) return known;
  const created = createTestIds();
  testIds.set(adapter, created);
  return created;
};
