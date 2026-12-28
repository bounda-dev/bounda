import { describe, expect, it } from "vitest";
import { memory } from "../../memory/index.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { ProcessStateArgs } from "../../modules/process.ts";
import type { Registry } from "../../modules/registry.ts";
import { createTestApp } from "../../testing/index.ts";
import { stamped } from "../../testing/stamped.ts";

interface Handled {
  readonly event: { readonly payload: { readonly email?: string } };
  readonly state: { readonly phone: string | null };
  readonly commands: Record<string, (payload: unknown) => Promise<unknown>>;
}

type Built = Record<string, (payload: unknown) => unknown>;

const said = {
  basis: "consent",
  retention: "30d",
  purposes: ["Serve the person"],
  holds: ["identifiers"],
  sources: ["data-subject"],
};

// The email of the event that starts the process and the phone of its state are of `category`,
// the note a handler copies either into of the default one.
const registryOf = (category: "contact" | "news"): Registry =>
  stamped({
    personalData: {
      laws: ["gdpr"],
      automatedDecisions: {},
      categories: { contact: said, news: said },
    },
    aggregates: {
      signup: {
        events: {
          started: {
            payload: ({ z, person, personal }: EventPayloadArgs) =>
              z.object({
                customerId: person(z.string()),
                email: personal(z.string(), { category: category as never }),
              }),
            evolve: () => ({}),
          },
          nudged: { evolve: () => ({}) },
          noted: {
            payload: ({ z, person, personal }: EventPayloadArgs) =>
              z.object({ customerId: person(z.string()), note: personal(z.string()) }),
            evolve: () => ({}),
          },
        },
        commands: {
          start: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({ signupId: notPersonal(z.string()) }),
              handler: ({ events }: { events: Built }) => [
                events.started?.({ customerId: "c-1", email: "ada@example.com" }),
              ],
            },
          },
          nudge: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({ signupId: notPersonal(z.string()) }),
              handler: ({ events }: { events: Built }) => [events.nudged?.(undefined)],
            },
          },
          note: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({ signupId: notPersonal(z.string()), note: notPersonal(z.string()) }),
              handler: ({
                command,
                events,
              }: {
                command: { payload: { note: string } };
                events: Built;
              }) => [events.noted?.({ customerId: "c-1", note: command.payload.note })],
            },
          },
        },
        policies: {},
        processes: {
          onboarding: {
            module: {
              config: ({ events }: { events: { signup: Record<"Started", string> } }) => ({
                startedBy: [events.signup.Started],
              }),
              state: ({ z, personal, person }: ProcessStateArgs) =>
                z.object({
                  customerId: person(z.string()).nullable().default(null),
                  phone: personal(z.string(), { category: category as never })
                    .nullable()
                    .default(null),
                }),
            },
            handlers: {
              signup: {
                started: {
                  handler: async ({ event, commands }: Handled) => {
                    await commands.note?.({ signupId: "s-1", note: event.payload.email });
                    return { customerId: "c-1", phone: "555 0100" };
                  },
                },
                nudged: {
                  handler: async ({ state, commands }: Handled) => {
                    await commands.note?.({ signupId: "s-1", note: state.phone });
                  },
                },
              },
            },
          },
        },
      },
    },
    readModels: {},
  } as unknown as Registry);

describe("a value of a moved field that a process's handler copies into a command", () => {
  it("is sealed as one that was in both categories, read in an event or in the state", async () => {
    const adapter = memory();
    const before = await createTestApp({ registry: registryOf("contact"), adapter });
    await before.app.commands.start?.({ signupId: "s-1" });
    await before.app.runUntilIdle();
    await before.app.commands.start?.({ signupId: "s-2" });
    await before.app.stop();

    const { app } = await createTestApp({ registry: registryOf("news"), adapter });
    await app.commands.nudge?.({ signupId: "s-1" });
    await app.runUntilIdle();

    const notes = (await app.events.read()).filter((event) => event.type === "Noted");
    const moved = { $personal: expect.objectContaining({ before: ["contact", "news"] }) };
    expect(notes.slice(1).map((event) => (event.payload as { note: unknown }).note)).toEqual([
      moved,
      moved,
    ]);
    await app.stop();
  });
});
