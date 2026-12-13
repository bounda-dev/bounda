import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import { memory } from "../../memory/index.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { RedactedFields } from "../../modules/redaction.ts";
import type { Registry } from "../../modules/registry.ts";
import { createTestApp } from "../../testing/index.ts";
import { stamped } from "../../testing/stamped.ts";

type Events = Record<string, (payload: unknown) => unknown>;

const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

// An aggregate whose id is the person its email belongs to.
const contactsAs = (name: string, state: object = {}) => ({
  [name]: {
    state: { initialState: {}, ...state },
    events: {
      emailAdded: {
        payload: ({ z, personal }: EventPayloadArgs) => z.object({ email: personal(z.string()) }),
        evolve: ({ state: current }: { state: object }) => current,
      },
    },
    commands: {
      addEmail: {
        module: {
          payload: ({ z, notPersonal }: CommandPayloadArgs) =>
            z.object({ contactId: notPersonal(z.string()), email: notPersonal(z.string()) }),
          handler: ({
            command,
            events,
          }: {
            command: { payload: { email: string } };
            events: Events;
          }) => [events.emailAdded?.({ email: command.payload.email })],
        },
      },
    },
    policies: {},
    processes: {},
  },
});

const earlier: Registry = stamped({
  aggregates: { ...contactsAs("contact", { aggregateId: "contactId" }) },
  readModels: {},
});

const start = async (registry: Registry, adapter: Adapter) => {
  const { app } = await createTestApp({ registry, adapter });
  stops.push(() => app.stop());
  return app;
};

const added = async (adapter: Adapter): Promise<void> => {
  const app = await start(earlier, adapter);
  const commands = app.commands as unknown as Record<
    string,
    (payload: unknown) => Promise<unknown>
  >;
  await commands.addEmail?.({ contactId: "ana", email: "ana@example.com" });
  await app.runUntilIdle();
  await stops.pop()?.();
};

const adapters: readonly [string, () => Adapter][] = [
  ["memory", () => memory()],
  ["SQLite (node:sqlite)", () => createNodeSqliteAdapter().adapter],
];

describe.each(adapters)(
  "an app whose code retired an aggregate that held personal data, on %s",
  (_name, adapterOf) => {
    const retired: Registry = stamped({
      retiredAggregates: { contact: { state: { retired: true }, literals: {} } },
      aggregates: { ...contactsAs("note") },
      readModels: {},
    });

    it("exports and redacts its events by the marks earlier code recorded", async () => {
      const adapter = adapterOf();
      await added(adapter);
      const app = await start(retired, adapter);
      const [exported] = (await app.exportPersonalData("ana")).events;
      expect(exported).toMatchObject({
        aggregateType: "contact",
        type: "EmailAdded",
        data: { email: "ana@example.com" },
      });
      const target: RedactedFields = {
        aggregateType: "contact",
        aggregateId: "ana",
        type: "EmailAdded",
        id: exported?.id ?? "",
        fields: ["email"],
      };
      await app.redact("ana", { events: [target] } as never);
      const [redacted] = (await app.exportPersonalData("ana")).events;
      expect(redacted).toMatchObject({ type: "EmailAdded", data: { email: null } });
    });
  },
);

describe.each(adapters)(
  "an app whose code renamed an aggregate that held personal data, on %s",
  (_name, adapterOf) => {
    const renamed: Registry = stamped({
      aggregates: { ...contactsAs("person", { aggregateId: "contactId", formerly: ["contact"] }) },
      readModels: {},
    });

    it("redacts an event a target names by the aggregate's former name", async () => {
      const adapter = adapterOf();
      await added(adapter);
      const app = await start(renamed, adapter);
      const [exported] = (await app.exportPersonalData("ana")).events;
      expect(exported).toMatchObject({
        aggregateType: "person",
        data: { email: "ana@example.com" },
      });
      await app.redact("ana", {
        events: [
          {
            aggregateType: "contact",
            aggregateId: "ana",
            type: "EmailAdded",
            id: exported?.id ?? "",
            fields: ["email"],
          },
        ],
      } as never);
      const [redacted] = (await app.exportPersonalData("ana")).events;
      expect(redacted).toMatchObject({ aggregateType: "person", data: { email: null } });
    });
  },
);
