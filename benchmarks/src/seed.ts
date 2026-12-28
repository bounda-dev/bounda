import { randomUUID } from "node:crypto";
import { type BoundaApp, createApp, systemClock, withEncryptedFiles } from "@bounda-dev/core";
import { isAdapter, type Storage } from "@bounda-dev/core/adapter";
import type { Config } from "@bounda-dev/core/config";
import { registry } from "../.bounda/registry.ts";
import { type PlannedEvent, planHistory } from "./dataset.ts";

export interface SeedArgs {
  readonly config: Config;
  readonly env: Readonly<Record<string, string>>;
  readonly events: number;
}

export interface SeedFunction {
  (args: SeedArgs): Promise<void>;
}

const START = Date.UTC(2025, 0, 1);
const YEAR_MS = 365 * 24 * 60 * 60 * 1000;

// Events written before the next ones are drawn: a stretch of the stream holds first the orders
// placed in it and then everything else.
const STRETCH = 100;

type Placed = Extract<PlannedEvent, { readonly type: "OrderPlaced" }>;
type Other = Exclude<PlannedEvent, Placed>;

const place = async (app: BoundaApp<typeof registry>, orders: readonly Placed[]): Promise<void> => {
  await Promise.all(
    orders.map(({ aggregateId, payload }) =>
      app.commands.placeOrder({ orderId: aggregateId, ...payload }),
    ),
  );
};

// Streams' events in one transaction, as the app would store each of them.
const append = (
  storage: Storage,
  events: readonly Other[],
  versions: Map<string, number>,
  timestamp: string,
): Promise<void> =>
  storage.transact(async ({ eventStore }) => {
    for (const { aggregateType, aggregateId, type, payload } of events) {
      const known = versions.get(aggregateId) ?? 0;
      versions.set(aggregateId, known + 1);
      const caused = randomUUID();
      await eventStore.append({
        aggregateType,
        aggregateId,
        expectedVersion: known,
        events: [
          {
            id: randomUUID(),
            aggregateType,
            aggregateId,
            version: known + 1,
            type,
            payload,
            timestamp,
            metadata: {
              correlationId: caused,
              causationId: caused,
              commandId: caused,
              depth: 0,
              schemaVersion: 1,
              system: false,
            },
            person: null,
          },
        ],
      });
    }
  });

// Writes the history. The app places the orders, since only it can seal the address in them; the
// rest hold nothing to seal and go to its store many at a time, where a command each would take
// over an hour for a million. The clock covers one year from the first event to the last.
export const seed: SeedFunction = async ({ config, env, events }) => {
  let written = 0;
  const now = (): Date => new Date(START + Math.floor((written / events) * YEAR_MS));
  const app = await createApp({ registry, config, env, clock: { ...systemClock, now } });
  try {
    await withEncryptedFiles({
      config,
      registry,
      env,
      work: async ({ storage: adapter }) => {
        if (!isAdapter(adapter)) throw new Error("The configuration's storage is no adapter");
        const storage = await adapter.createStorage();
        const versions = new Map<string, number>();
        const write = async (stretch: readonly PlannedEvent[]): Promise<void> => {
          const placed = stretch.filter((event) => event.type === "OrderPlaced");
          await place(app, placed);
          for (const { aggregateId } of placed) versions.set(aggregateId, 1);
          const others = stretch.filter((event) => event.type !== "OrderPlaced");
          await append(storage, others, versions, now().toISOString());
          written += stretch.length;
        };
        try {
          let stretch: PlannedEvent[] = [];
          for (const event of planHistory(events)) {
            stretch.push(event);
            if (stretch.length < STRETCH) continue;
            await write(stretch);
            stretch = [];
          }
          if (stretch.length > 0) await write(stretch);
        } finally {
          await storage.close();
        }
      },
    });
  } finally {
    await app.stop();
  }
};
