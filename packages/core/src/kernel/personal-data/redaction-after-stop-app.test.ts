import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import type { ForgetLedgerEntry } from "../../adapter/storage/forget-ledger.ts";
import type { RuntimeConfig } from "../../config/types.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import type { StoredDispatch } from "../../contracts/command.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import { createTestKeys } from "../../testing/index.ts";
import { stamped } from "../../testing/stamped.ts";
import { type BoundaApp, createApp } from "../app.ts";
import { DEFAULT_TENANT } from "./tenant-keys.ts";

const START = new Date("2026-06-01T00:00:00.000Z");

interface HandlerArgs {
  readonly state: object;
  readonly command: { readonly payload: Record<string, string> };
  readonly events: Record<string, (payload?: unknown) => unknown>;
}

const same = ({ state }: HandlerArgs) => state;

const registryOf = (customer: object) =>
  stamped({ aggregates: { customer }, readModels: {} } as unknown as Registry);

const emailGiven = {
  payload: ({ z, personal }: EventPayloadArgs) => z.object({ email: personal(z.string()) }),
  evolve: same,
};

const before = registryOf({
  state: { initialState: {} },
  events: { emailGiven },
  commands: {
    giveEmail: {
      module: {
        payload: ({ z, notPersonal }: CommandPayloadArgs) =>
          z.object({ customerId: notPersonal(z.string()), email: notPersonal(z.string()) }),
        handler: ({ command: { payload }, events }: HandlerArgs) => [
          events.emailGiven?.({ email: payload.email }),
        ],
      },
    },
  },
  policies: {},
  processes: {},
});

// The next release: the email normalised by an upcast, its name kept.
const after = registryOf({
  state: { initialState: {} },
  events: { emailGiven },
  upcasts: {
    emailGiven: {
      upcasts: [({ email }: { email: string | null }) => ({ email: email?.toLowerCase() ?? null })],
    },
  },
  commands: {},
  policies: {},
  processes: {},
});

const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

const start = async (
  adapter: Adapter,
  personalData: NonNullable<RuntimeConfig["personalData"]>,
  registry: Registry,
  at: Date,
  prefix: string,
) => {
  const clock = createFixedClock(at);
  const app = await createApp<Registry>({
    registry,
    config: {
      storage: adapter,
      runtime: { policies: { retry: { strategy: "none" } }, personalData },
    },
    ids: createSequentialIdGenerator({ prefix }),
    clock,
    logger: silentLogger,
  });
  stops.push(() => app.stop());
  return { app, clock };
};

const eventsOf = async (adapter: Adapter): Promise<readonly StoredEvent[]> =>
  (
    await (await adapter.createStorage()).eventStore.readAll({ afterPosition: 0, limit: 100 })
  ).filter((event) => event.aggregateType === "customer");

const dataOf = async (app: BoundaApp<Registry>) =>
  (await app.exportPersonalData("c-1")).events
    .filter(({ type }) => type !== "PersonalDataRedacted")
    .map(({ type, data }) => ({ type, data }));

const giveEmail = (app: BoundaApp<Registry>, customerId: string, email: string) =>
  (app.commands as Record<string, (payload: object) => Promise<StoredDispatch>>).giveEmail?.({
    customerId,
    email,
  });

describe("a release started once the one before it stopped", () => {
  // How long before the start the release before recorded the redaction: young, the start's
  // reconciliation leaves it; past the ledger's grace, it applies it before any walk.
  it.each([
    ["young at the start", 10_000],
    ["past the ledger's grace at the start", 2 * 60_000],
  ])(
    "applies a redaction the release before recorded just before it stopped, %s, before the walk writes its event past the version it names",
    async (_name, recordedBefore) => {
      const adapter = memory();
      const ledgerAdapter = memory();
      const personalData = {
        ...createTestKeys(),
        forgetLedger: { store: ledgerAdapter, keepFor: "30d" as const },
      };
      const previous = await start(adapter, personalData, before, START, "previous");
      await giveEmail(previous.app, "c-1", "Ann@Example.com");
      await previous.app.runUntilIdle();
      const [stored] = await eventsOf(adapter);
      // It records the redaction in the ledger, as `redact` does, and stops before its transaction
      // commits: a request cut by the deploy, or one whose transaction failed moments before.
      const nextStart = new Date(START.getTime() + 10 * 60_000);
      const ledger = await ledgerAdapter.createForgetLedger({ tenant: DEFAULT_TENANT });
      await ledger.append([
        {
          personId: "c-1",
          categories: null,
          eventId: "cut-short",
          forgottenAt: new Date(nextStart.getTime() - recordedBefore).toISOString(),
          reason: "requested",
          committed: false,
          redaction: {
            events: [
              {
                aggregateType: "customer",
                aggregateId: "c-1",
                type: "EmailGiven",
                id: stored?.id ?? "",
                fields: ["email"],
                schemaVersion: 1,
              },
            ],
          },
        } as ForgetLedgerEntry,
      ]);
      await previous.app.stop();

      const next = await start(adapter, personalData, after, nextStart, "next");
      await next.app.runUntilIdle();
      next.clock.advance(2 * 60_000);
      await next.app.runUntilIdle();
      next.clock.advance(6 * 60_000);
      await next.app.runUntilIdle();

      expect({
        data: await dataOf(next.app),
        forgetLedger: (await next.app.status()).forgetLedger,
      }).toMatchObject({
        data: [{ type: "EmailGiven", data: { email: null } }],
        forgetLedger: { waiting: 0, blocked: 0 },
      });
    },
  );
});
