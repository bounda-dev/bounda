import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { memory } from "../../memory/index.ts";
import type { PersonalDataForgottenPayload } from "../../modules/bounda-events.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import { stamped } from "../../testing/stamped.ts";
import { createApp } from "../app.ts";
import { ledgerFor } from "../test-support.ts";

const DAY = 86_400_000;
const START = new Date("2026-03-01T00:00:00.000Z");

// Whether a deploy sends invoices, or retired their event type with their category; one that still
// marks the amount in the retired category is refused.
type Deploy = "invoices" | "retired" | "marked";

const said = { purposes: ["Serve the person"], holds: ["identifiers"], sources: ["data-subject"] };

type Handler = (args: {
  readonly command: { readonly payload: Record<string, unknown> };
  readonly events: Record<string, (payload: unknown) => unknown>;
}) => unknown[];

const command = (field: string, handler: Handler) => ({
  module: {
    payload: ({ z, notPersonal }: CommandPayloadArgs) =>
      z.object({ customerId: notPersonal(z.string()), [field]: notPersonal(z.string()) }),
    handler,
  },
});

const registryOf = (deploy: Deploy): Registry =>
  stamped({
    personalData: {
      laws: ["gdpr"],
      automatedDecisions: {},
      categories: {
        contact: { basis: "consent", retention: "30d", ...said },
        invoices: {
          basis: "legal-obligation",
          retention: "60d",
          ...said,
          ...(deploy === "invoices" ? {} : { retired: true }),
        },
      },
    },
    aggregates: {
      customer: {
        state: { initialState: {} },
        events: {
          noteTaken: {
            payload: ({ z, personal }: EventPayloadArgs) =>
              z.object({ note: personal(z.string(), { category: "contact" as never }) }),
            evolve: () => ({}),
          },
          ...(deploy === "retired"
            ? {}
            : {
                invoiceSent: {
                  payload: ({ z, personal }: EventPayloadArgs) =>
                    z.object({ amount: personal(z.string(), { category: "invoices" as never }) }),
                  evolve: () => ({}),
                },
              }),
        },
        retired: deploy === "retired" ? { invoiceSent: { retired: true } } : {},
        commands: {
          takeNote: command("note", ({ command: { payload }, events }) => [
            events.noteTaken?.({ note: payload.note }),
          ]),
          ...(deploy === "retired"
            ? {}
            : {
                sendInvoice: command("amount", ({ command: { payload }, events }) => [
                  events.invoiceSent?.({ amount: payload.amount }),
                ]),
              }),
        },
        policies: {},
        processes: {},
      },
    },
    readModels: {},
  } as unknown as Registry);

const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

let starts = 0;

const started = async (adapter: Adapter, deploy: Deploy, clock = createFixedClock(START)) => {
  starts += 1;
  const app = await createApp({
    registry: registryOf(deploy),
    config: {
      storage: adapter,
      runtime: { personalData: { retention: "1y", forgetLedger: { store: ledgerFor(adapter) } } },
    },
    ids: createSequentialIdGenerator({ prefix: `app-${starts}` }),
    clock,
  });
  stops.push(() => app.stop());
  const send = async (type: string, payload: object): Promise<void> => {
    await (app.commands as unknown as Record<string, (payload: object) => Promise<unknown>>)[
      type
    ]?.(payload);
    await app.runUntilIdle();
  };
  const forgotten = async (): Promise<readonly PersonalDataForgottenPayload[]> =>
    (await app.events.read({ limit: 1000 }))
      .filter((event) => event.type === "PersonalDataForgotten")
      .map((event) => event.payload as PersonalDataForgottenPayload);
  return { app, clock, send, forgotten };
};

// An invoice sent while the category was in use.
const invoiced = async (adapter: Adapter) => {
  const older = await started(adapter, "invoices");
  await older.send("sendInvoice", { customerId: "c-1", amount: "120 EUR" });
  await older.app.stop();
};

const adapters: readonly [string, () => Adapter][] = [
  ["memory", () => memory()],
  ["SQLite (node:sqlite)", () => createNodeSqliteAdapter().adapter],
];

describe.each(adapters)("a retired category, on %s", (_name, adapterOf) => {
  it("keeps what was marked in it under its retention and exemptions, never forgotten at once, and tells the person it is retired", async () => {
    const adapter = adapterOf();
    const storage = await adapter.createStorage();
    await invoiced(adapter);

    const { app, clock, send, forgotten } = await started(adapter, "retired");
    await app.runUntilIdle();
    expect(await storage.personalKeys.get("c-1", "invoices")).not.toBeNull();
    const told = await app.exportPersonalData("c-1");
    expect(told.categories.invoices).toMatchObject({ retired: true, held: true });
    expect(told.categories.contact).toMatchObject({ retired: false, held: false });

    await send("takeNote", { customerId: "c-1", note: "call after five" });
    await app.forget("c-1");
    expect(await forgotten()).toEqual([
      expect.objectContaining({
        whole: true,
        categories: ["default", "contact"],
        retained: ["invoices"],
      }),
    ]);
    expect((await storage.personalKeys.list("c-1")).map(({ category }) => category)).toEqual([
      "invoices",
    ]);

    // Its retention ends what the legal obligation kept, as it ends that of a category in use.
    clock.set(new Date(clock.now().getTime() + 61 * DAY));
    await app.runUntilIdle();
    expect(await storage.personalKeys.list("c-1")).toEqual([]);
    expect((await forgotten()).at(-1)).toMatchObject({
      reason: "retention",
      expired: ["invoices"],
    });
  });

  it("forgets, restricts and lifts what was marked in it by its name", async () => {
    const adapter = adapterOf();
    const storage = await adapter.createStorage();
    await invoiced(adapter);

    const { app, forgotten } = await started(adapter, "retired");
    await app.restrict("c-1", { ground: "accuracy-contested", categories: ["invoices"] as never });
    expect((await app.exportPersonalData("c-1")).restrictions).toEqual([
      expect.objectContaining({ ground: "accuracy-contested", categories: ["invoices"] }),
    ]);
    await app.unrestrict("c-1", { notice: "given", categories: ["invoices"] as never });
    expect((await app.exportPersonalData("c-1")).restrictions).toEqual([]);

    // Kept, restricted, under the legal obligation its declaration still names.
    await app.forget("c-1", { categories: ["invoices"] as never });
    expect(await forgotten()).toEqual([
      expect.objectContaining({ whole: false, categories: [], retained: ["invoices"] }),
    ]);
    expect(await storage.personalKeys.list("c-1")).toEqual([
      expect.objectContaining({ category: "invoices", retainedSince: START.toISOString() }),
    ]);
  });

  it("refuses to start while a field is still marked in it, recording no marks", async () => {
    const adapter = adapterOf();
    await expect(started(adapter, "marked")).rejects.toThrow(
      new ConfigurationError(
        'Event customer.InvoiceSent, field "amount" is marked personal in the category "invoices", which bounda.personal-data.ts retired: mark it in a category in use',
      ),
    );
    expect(await (await adapter.createStorage()).eventStore.marksOf()).toEqual([]);
  });
});
