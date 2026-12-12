import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { SchemaAheadError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { type Logger, silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { ProcessStateArgs } from "../../modules/process.ts";
import type { Registry } from "../../modules/registry.ts";
import type { UpcastContext } from "../../modules/upcast.ts";
import { expectForgotten } from "../../testing/expect-forgotten.ts";
import { stamped } from "../../testing/stamped.ts";
import { createApp } from "../app.ts";
import { ledgerFor } from "../test-support.ts";
import { BACKFILL_FOLLOW_INTERVAL_MS } from "./backfill.ts";

const START = new Date("2026-05-01T00:00:00.000Z");
const MINUTE_MS = 60_000;
const UNREAD = "the upcast cannot read c-1";

type Builders = Record<string, (payload?: unknown) => unknown>;

// Where the upcast that cannot read c-1 is: on `ContactAdded`, which it brings from `mail` to
// `email`, or on the state of the process `welcome`, which it brings from `contact` to `contactId`.
type Form = "event" | "state";

// The code of a deploy: `first` marks nothing and has no upcast; the others mark the notes, and the
// contact or the welcome's state, as the form says, behind an upcast that throws on c-1 what it
// throws (`throws`), a `SchemaAheadError`, as when it meets what newer code wrote (`newer`), or
// reads it (`fixed`).
type Code = "first" | "throws" | "newer" | "fixed";

// What each `readContact` saw of the contact's state.
const seen: unknown[] = [];

const readOrThrow = (code: Code, { aggregateId }: UpcastContext): void => {
  if (aggregateId !== "c-1") return;
  if (code === "throws") throw new Error(UNREAD);
  if (code === "newer") {
    throw new SchemaAheadError({
      eventId: "unknown",
      aggregateType: "contact",
      aggregateId,
      type: "ContactAdded",
      position: 0,
      schemaVersion: 3,
      known: 2,
    });
  }
};

interface FirstContact {
  readonly contactId: string;
  readonly mail: string;
}

interface FirstWelcome {
  readonly contact: string | null;
  readonly greeting: string | null;
}

const registryOf = (code: Code, form: Form): Registry => {
  const marked = code !== "first";
  const contact = marked && form === "event";
  const welcome = marked && form === "state";
  return stamped({
    aggregates: {
      contact: {
        state: { initialState: { note: null } },
        events: {
          contactAdded: {
            payload: ({ z, person, personal, notPersonal }: EventPayloadArgs) =>
              contact
                ? z.object({ contactId: person(z.string()), email: personal(z.string()) })
                : z.object({ contactId: notPersonal(z.string()), mail: notPersonal(z.string()) }),
            evolve: ({ state }: { state: object }) => state,
          },
          contactNoted: {
            payload: ({ z, person, personal, notPersonal }: EventPayloadArgs) =>
              z.object({
                contactId: marked ? person(z.string()) : notPersonal(z.string()),
                note: marked ? personal(z.string()) : notPersonal(z.string()),
              }),
            evolve: ({ event }: { event: { payload: { note: unknown } } }) => ({
              note: event.payload.note,
            }),
          },
        },
        ...(contact
          ? {
              upcasts: {
                contactAdded: {
                  upcasts: [
                    (payload: FirstContact, context: UpcastContext) => {
                      readOrThrow(code, context);
                      return { contactId: payload.contactId, email: payload.mail };
                    },
                  ],
                },
              },
            }
          : {}),
        commands: {
          addContact: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({ contactId: notPersonal(z.string()), email: notPersonal(z.string()) }),
              handler: ({
                command,
                events,
              }: {
                command: { aggregateId: string; payload: { email: string } };
                events: Builders;
              }) => [
                contact
                  ? events.contactAdded?.({
                      contactId: command.aggregateId,
                      email: command.payload.email,
                    })
                  : events.contactAdded?.({
                      contactId: command.aggregateId,
                      mail: command.payload.email,
                    }),
              ],
            },
          },
          noteContact: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({ contactId: notPersonal(z.string()), note: notPersonal(z.string()) }),
              handler: ({
                command,
                events,
              }: {
                command: { aggregateId: string; payload: { note: string } };
                events: Builders;
              }) => [
                events.contactNoted?.({
                  contactId: command.aggregateId,
                  note: command.payload.note,
                }),
              ],
            },
          },
          readContact: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({ contactId: notPersonal(z.string()) }),
              handler: ({ state }: { state: { note: unknown } }) => {
                seen.push(state.note);
                return [];
              },
            },
          },
        },
        policies: {},
        processes: {
          welcome: {
            module: {
              config: ({ events }: { events: { contact: { ContactAdded: string } } }) => ({
                startedBy: [events.contact.ContactAdded],
                completedBy: [],
                timeout: "48h",
              }),
              state: ({ z, person, personal, notPersonal }: ProcessStateArgs) =>
                welcome
                  ? z.object({
                      contactId: person(z.string()).nullable().default(null),
                      greeting: personal(z.string()).nullable().default(null),
                    })
                  : z.object({
                      contact: notPersonal(z.string()).nullable().default(null),
                      greeting: notPersonal(z.string()).nullable().default(null),
                    }),
            },
            handlers: {
              contact: {
                contactAdded: {
                  handler: ({ event }: { event: { aggregateId: string } }) => ({
                    [welcome ? "contactId" : "contact"]: event.aggregateId,
                    greeting: `welcome ${event.aggregateId}`,
                  }),
                },
              },
            },
            ...(welcome
              ? {
                  stateUpcasts: {
                    upcasts: [
                      (previous: FirstWelcome, context: UpcastContext) => {
                        readOrThrow(code, context);
                        const { contact: contactId, ...rest } = previous;
                        return { ...rest, contactId };
                      },
                    ],
                  },
                }
              : {}),
          },
        },
      },
    },
    readModels: {},
  } as unknown as Registry);
};

const recording = () => {
  const logs: [string, string, unknown][] = [];
  const logger: Logger = {
    ...silentLogger,
    warn: (message, fields) => logs.push(["warn", message, fields]),
    error: (message, fields) => logs.push(["error", message, fields]),
  };
  return { logs, logger };
};

const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  seen.length = 0;
  for (const stop of stops.splice(0)) await stop();
});

let starts = 0;

interface DeployArgs {
  readonly adapter: Adapter;
  readonly code: Code;
  readonly form: Form;
  readonly now: Date;
  readonly batchSize?: number;
  readonly logger?: Logger;
}

const deploy = async ({
  adapter,
  code,
  form,
  now,
  batchSize,
  logger = silentLogger,
}: DeployArgs) => {
  starts += 1;
  const clock = createFixedClock(now);
  const app = await createApp({
    registry: registryOf(code, form),
    config: {
      storage: adapter,
      runtime: {
        ...(batchSize === undefined ? {} : { dispatcher: { batchSize } }),
        processes: { retry: { strategy: "none" } },
        personalData: { forgetLedger: { store: ledgerFor(adapter) } },
      },
    },
    ids: createSequentialIdGenerator({ prefix: `app-${starts}` }),
    clock,
    logger,
  });
  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    await app.stop();
  };
  stops.push(stop);
  const commands = app.commands as unknown as Record<
    string,
    (payload: unknown) => Promise<unknown>
  >;
  // Passes of the backfill, each once it rested at the head.
  const passes = async (count = 3): Promise<void> => {
    for (let pass = 0; pass < count; pass += 1) {
      clock.advance(BACKFILL_FOLLOW_INTERVAL_MS);
      await app.runUntilIdle();
    }
  };
  return { app, clock, commands, stop, passes };
};

const raw = async (adapter: Adapter): Promise<readonly StoredEvent[]> =>
  (await adapter.createStorage()).eventStore.readAll({ afterPosition: 0, limit: 100 });

// The events the upcast cannot read: c-1's `ContactAdded`, or each of the welcome of c-1, the
// last of which holds its greeting.
const stuckOf = (events: readonly StoredEvent[], form: Form): readonly StoredEvent[] =>
  events.filter((event) =>
    form === "event"
      ? event.type === "ContactAdded" && event.aggregateId === "c-1"
      : event.aggregateType === "process:contact.welcome" && event.aggregateId === "c-1",
  );

// What only the shape of now marks of c-1, held in the clear until that shape is written.
const unmarkedOf = (form: Form): string => (form === "event" ? "uno@example.com" : "welcome c-1");

// Everything written by the code that marks nothing: c-0's early note, c-1's and c-2's contacts,
// the welcome of each, and c-2's late note, in that order.
const written = async (adapter: Adapter, form: Form) => {
  const first = await deploy({ adapter, code: "first", form, now: START });
  await first.commands.noteContact?.({ contactId: "c-0", note: "early-note" });
  await first.commands.addContact?.({ contactId: "c-1", email: "uno@example.com" });
  await first.commands.addContact?.({ contactId: "c-2", email: "dos@example.com" });
  await first.app.runUntilIdle();
  await first.commands.noteContact?.({ contactId: "c-2", note: "late-note" });
  await first.app.runUntilIdle();
  await first.stop();
  return new Date(first.clock.now().getTime() + MINUTE_MS);
};

const adapters: readonly [string, () => Adapter][] = [
  ["memory", () => memory()],
  ["SQLite (node:sqlite)", () => createNodeSqliteAdapter().adapter],
];

const forms: readonly Form[] = ["event", "state"];
const batches: readonly (number | undefined)[] = [undefined, 1];

describe.each(adapters)(
  "the backfill past what an upcast cannot read on %s",
  (_name, adapterOf) => {
    describe.each(forms)("in an %s", (form) => {
      it.each(batches)(
        "seals the rest of the store, leaving that one as stored and noted, in batches of %s",
        async (batchSize) => {
          const adapter = adapterOf();
          const now = await written(adapter, form);
          const { logs, logger } = recording();
          const after = await deploy({
            adapter,
            code: "throws",
            form,
            now,
            logger,
            ...(batchSize === undefined ? {} : { batchSize }),
          });
          await after.passes();

          const events = await raw(adapter);
          const text = JSON.stringify(events);
          expect(text).not.toContain("early-note");
          expect(text).not.toContain("late-note");
          const stuck = stuckOf(events, form);
          expect(stuck.map(({ metadata }) => metadata.schemaVersion)).toEqual(stuck.map(() => 1));
          expect(text).toContain(unmarkedOf(form));
          expect((await after.app.getLag()).personalDataBackfill).toEqual({
            position: events.at(-1)?.position,
            caughtUp: false,
          });
          for (const { id } of stuck) {
            expect(logs.filter(([, , fields]) => JSON.stringify(fields).includes(id))).toEqual([
              [
                "warn",
                "an event stored in an older shape stays as stored, its upcasts throwing; what only its current shape marks stays in the clear until code that reads it runs",
                expect.objectContaining({ eventId: id, errorName: "Error" }),
              ],
            ]);
          }
          expect(logs.filter(([level]) => level === "error")).toEqual([]);

          await after.app.forget("c-2");
          await expectForgotten(adapter, "c-2", { values: ["late-note"] });
          await after.commands.readContact?.({ contactId: "c-2" });
          expect(seen).toEqual([null]);
        },
      );

      it("comes back to that one once code that reads it runs, and is caught up", async () => {
        const adapter = adapterOf();
        const now = await written(adapter, form);
        const after = await deploy({ adapter, code: "throws", form, now });
        await after.passes();
        const head = (await raw(adapter)).at(-1)?.position;
        expect((await after.app.getLag()).personalDataBackfill).toEqual({
          position: head,
          caughtUp: false,
        });
        await after.stop();

        const fixed = await deploy({
          adapter,
          code: "fixed",
          form,
          now: new Date(after.clock.now().getTime() + MINUTE_MS),
        });
        await fixed.passes();
        const events = await raw(adapter);
        expect(JSON.stringify(events)).not.toContain(unmarkedOf(form));
        const carrier = stuckOf(events, form).at(-1);
        expect(carrier?.metadata.schemaVersion).toBe(2);
        expect(carrier?.person).toBe("c-1");
        expect((await fixed.app.exportPersonalData("c-1")).events).not.toEqual([]);
        expect((await fixed.app.getLag()).personalDataBackfill).toEqual({
          position: head,
          caughtUp: true,
        });
      });

      it("seals that one for good once code that reads it runs, its person forgotten meanwhile", async () => {
        const adapter = adapterOf();
        const now = await written(adapter, form);
        const after = await deploy({ adapter, code: "throws", form, now });
        await after.passes();
        expect(JSON.stringify(await raw(adapter))).not.toContain("late-note");
        await after.app.forget("c-1");
        await after.stop();

        const fixed = await deploy({
          adapter,
          code: "fixed",
          form,
          now: new Date(after.clock.now().getTime() + MINUTE_MS),
        });
        await fixed.passes();
        expect(stuckOf(await raw(adapter), form).at(-1)?.metadata.schemaVersion).toBe(2);
        await expectForgotten(adapter, "c-1", { values: [unmarkedOf(form)] });
        expect(await fixed.app.getLag()).toMatchObject({
          personalDataBackfill: { caughtUp: true },
        });
      });

      it.each(batches)(
        "stops before that one when what its upcast throws met newer code, in batches of %s",
        async (batchSize) => {
          const adapter = adapterOf();
          const now = await written(adapter, form);
          const { logs, logger } = recording();
          const after = await deploy({
            adapter,
            code: "newer",
            form,
            now,
            logger,
            ...(batchSize === undefined ? {} : { batchSize }),
          });
          await after.passes();

          const events = await raw(adapter);
          const [stuck] = stuckOf(events, form);
          const text = JSON.stringify(events);
          expect(text).not.toContain("early-note");
          expect(text).toContain(unmarkedOf(form));
          // Walked no further than it, one at a time.
          if (batchSize === 1) expect(text).toContain("late-note");
          expect(stuck?.metadata.schemaVersion).toBe(1);
          expect((await after.app.getLag()).personalDataBackfill).toEqual({
            position: (stuck?.position ?? 0) - 1,
            caughtUp: false,
          });
          expect(logs).toContainEqual([
            "warn",
            "personal data backfill waits at an event newer code wrote",
            expect.anything(),
          ]);
        },
      );
    });
  },
);
