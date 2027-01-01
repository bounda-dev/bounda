import { afterEach, describe, expect, it } from "vitest";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { ValidationError } from "../../contracts/errors.ts";
import type { NewEvent, StoredEvent } from "../../contracts/event.ts";
import { memory } from "../../memory/index.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import { createTestKeys } from "../../testing/create-test-app.ts";
import { stamped } from "../../testing/stamped.ts";
import { createApp } from "../app.ts";
import { CATEGORIES } from "../personal-data/moves.test-support.ts";

interface Address {
  readonly address: string | null;
}

interface StepArgs {
  readonly event: StoredEvent;
  readonly state?: Partial<Address>;
  readonly commands: Record<string, (payload: object, options?: object) => Promise<unknown>>;
}

type Step = (args: StepArgs) => Promise<Partial<Address> | undefined>;
type Events = Record<"ordered" | "moved" | "called" | "noted", (payload: object) => NewEvent>;

const addressed = ({ z, personal }: Pick<EventPayloadArgs, "z" | "personal">) =>
  personal(z.string(), { category: "contact" as never }).nullable();

const giving = (args: EventPayloadArgs) => args.z.object({ address: addressed(args) });

// Who handles the events: a process, whose state may hold the address, or a policy.
interface Reaction {
  readonly by: "process" | "policy";
  readonly holds?: boolean;
  readonly delay?: string;
}

const registryOf = (step: Step, { by, holds = true, delay }: Reaction): Registry =>
  stamped({
    personalData: { laws: ["gdpr"], automatedDecisions: {}, categories: CATEGORIES },
    aggregates: {
      customer: {
        state: { initialState: {} },
        events: {
          ordered: { payload: giving, evolve: () => ({}) },
          moved: { payload: giving, evolve: () => ({}) },
          called: { payload: ({ z }: EventPayloadArgs) => z.object({}), evolve: () => ({}) },
        },
        commands: {
          order: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({ customerId: notPersonal(z.string()) }),
              handler: ({ events }: { events: Events }) => [
                events.ordered({ address: "the address" }),
              ],
            },
          },
          move: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({ customerId: notPersonal(z.string()) }),
              handler: ({ events }: { events: Events }) => [events.moved({ address: null })],
            },
          },
          call: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({ customerId: notPersonal(z.string()) }),
              handler: ({ events }: { events: Events }) => [events.called({})],
            },
          },
        },
        policies:
          by === "process"
            ? {}
            : {
                tell: {
                  module: {
                    on: ["Ordered", "Moved"],
                    handler: step,
                    ...(delay === undefined ? {} : { delay }),
                  },
                },
              },
        processes:
          by === "policy"
            ? {}
            : {
                notes: {
                  module: {
                    config: ({ events }: { events: { customer: Record<string, string> } }) => ({
                      startedBy: [events.customer.Ordered],
                    }),
                    state: (args: EventPayloadArgs) =>
                      args.z.object(holds ? { address: addressed(args).default(null) } : {}),
                  },
                  handlers: {
                    customer: {
                      ordered: { handler: step },
                      moved: { handler: step },
                      called: { handler: step },
                    },
                  },
                },
              },
      },
      note: {
        state: { initialState: {} },
        events: {
          noted: {
            payload: (args: EventPayloadArgs) =>
              args.z.object({ of: args.person(args.z.string()), address: addressed(args) }),
            evolve: () => ({}),
          },
        },
        commands: {
          take: {
            module: {
              payload: (args: CommandPayloadArgs) =>
                args.z.object({
                  noteId: args.notPersonal(args.z.string()),
                  address: addressed(args),
                }),
              handler: ({ command, events }: { command: { payload: Address }; events: Events }) => [
                events.noted({ of: "c-1", address: command.payload.address }),
              ],
            },
          },
        },
        policies: {},
        processes: {},
      },
    },
    readModels: {},
  } as unknown as Registry);

const HOUR = 3_600_000;

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

describe.each([
  ["memory", () => memory()],
  ["SQLite", () => createNodeSqliteAdapter().adapter],
] as const)(
  "a reaction to an event whose person is forgotten as its handler runs, on %s",
  (_, adapterOf) => {
    // The address of the event and of the state at each run of the handler, one of which, the first
    // unless told, the forgetting goes beside, and whether an export gives the address once all is done.
    const stepped = async (
      step: Step,
      {
        forgotten = true,
        at = 1,
        sent = ["order"],
        until,
        redacts = false,
        ...reaction
      }: Partial<Reaction> & {
        readonly forgotten?: boolean;
        readonly at?: number;
        readonly sent?: readonly string[];
        readonly redacts?: boolean;
        readonly until?: "delivered" | "retried";
      } = {},
    ) => {
      const clock = createFixedClock(new Date());
      const settle = async (): Promise<void> => {
        await app.runUntilIdle();
        clock.advance(HOUR);
        await app.runUntilIdle();
      };
      // Every address the person's events and their process's state hold.
      const redacted = async (): Promise<void> => {
        const { events } = await app.exportPersonalData("c-1");
        await app.redact("c-1", {
          events: events
            .filter((event) => JSON.stringify(event).includes("the address"))
            .map(({ id, type, aggregateType, aggregateId }) => ({
              id,
              type,
              aggregateType,
              aggregateId,
              fields: ["address"],
            })),
        } as never);
      };
      const runs: (string | null)[][] = [];
      const handler: Step = async (args) => {
        const { address } = args.event.payload as Address;
        runs.push([address ?? null, args.state?.address ?? null]);
        if (forgotten && runs.length === at) await (redacts ? redacted() : app.forget("c-1"));
        return step(args);
      };
      const app = await createApp({
        registry: registryOf(handler, { by: "process", ...reaction }),
        clock,
        config: {
          storage: adapterOf(),
          runtime: { personalData: { ...createTestKeys(), forgetLedger: { store: memory() } } },
        },
      });
      cleanups.push(() => app.stop());
      const commands = app.commands as unknown as StepArgs["commands"];
      for (const command of sent) await commands[command]?.({ customerId: "c-1" });
      await settle();
      const errorsLeft = async () =>
        (await app.deadLetters.list())
          .filter(({ status }) => status !== "retried")
          .map(({ errorMessage }) => errorMessage);
      const errors = await errorsLeft();
      if (until === "delivered") return { runs, errors, exported: false };
      for (const { id } of await app.deadLetters.list()) await app.deadLetters.retry(id);
      if (until === "retried") return { runs, errors: await errorsLeft(), exported: false };
      await commands.move?.({ customerId: "c-1" });
      await settle();
      const letters = await app.deadLetters.list();
      expect(letters.filter(({ status }) => status !== "retried")).toEqual([]);
      const exported = JSON.stringify(await app.exportPersonalData("c-1"));
      return { runs, errors, exported: exported.includes("the address") };
    };

    const copies: Step = async ({ event, state }) => ({
      address: (event.payload as Address).address ?? state?.address ?? null,
    });
    const tells: Step = async ({ event, commands }) => {
      await commands.take?.({ noteId: event.id, address: (event.payload as Address).address });
      return undefined;
    };

    it("runs it again on what is left, and holds nothing of what it had copied", async () => {
      expect(await stepped(copies)).toMatchObject({
        runs: [
          ["the address", null],
          [null, null],
          [null, null],
        ],
        exported: false,
      });
    });

    it("stores nothing of what its command was given, whether its state holds any", async () => {
      for (const holds of [true, false]) {
        const { runs, exported } = await stepped(tells, { holds });
        expect(runs.slice(0, 2)).toEqual([
          ["the address", null],
          [null, null],
        ]);
        expect(exported).toBe(false);
      }
    });

    it("runs it once on each event when nobody is forgotten", async () => {
      expect(await stepped(copies, { forgotten: false })).toMatchObject({
        runs: [
          ["the address", null],
          [null, "the address"],
        ],
        exported: true,
      });
    });

    const LEFT = [
      ["the address", null],
      [null, null],
    ];

    it("runs a policy again on what is left, at once or after its delay, and stores nothing of what its command was given", async () => {
      for (const delay of [undefined, "1m"]) {
        const { runs, exported } = await stepped(tells, {
          by: "policy",
          ...(delay === undefined ? {} : { delay }),
        });
        expect(runs.slice(0, 2)).toEqual(LEFT);
        expect(exported).toBe(false);
      }
      expect((await stepped(tells, { by: "policy", forgotten: false })).exported).toBe(true);
    });

    it("schedules nothing of what a delayed command was given, by either", async () => {
      const later: Step = async ({ event, commands }) => {
        const { address } = event.payload as Address;
        await commands.take?.({ noteId: event.id, address }, { delay: "1m" });
        return undefined;
      };
      for (const by of ["policy", "process"] as const) {
        const { runs, exported } = await stepped(later, { by });
        expect(runs.slice(0, 2)).toEqual(LEFT);
        expect(exported).toBe(false);
      }
    });

    it("gives no handler, in a later event of the same batch, what a forgetting already took", async () => {
      for (const by of ["policy", "process"] as const) {
        const { runs } = await stepped(copies, { by, sent: ["order", "order"] });
        expect(runs.filter(([address]) => address !== null)).toEqual([["the address", null]]);
      }
    });

    it("gives no handler, and stores nothing of, what a redaction took from an event or a state read before", async () => {
      for (const by of ["policy", "process"] as const) {
        const { runs } = await stepped(copies, { by, redacts: true, sent: ["order", "order"] });
        expect(runs.filter(([address]) => address !== null)).toEqual([["the address", null]]);
        expect(runs.slice(1).filter(([, held]) => held !== null)).toEqual([]);
      }
      const { runs, exported } = await stepped(copies, { redacts: true, at: 2 });
      expect(runs).toEqual([
        ["the address", null],
        [null, "the address"],
        [null, null],
      ]);
      expect(exported).toBe(false);
    });

    it("leaves a dead letter that says why it failed when it failed on what is left", async () => {
      const needing: Step = async (args) => {
        const { address } = args.event.payload as Address;
        if (address === null) throw new ValidationError("no address", []);
        return tells(args);
      };
      for (const reaction of [
        { by: "policy" },
        { by: "policy", delay: "1m" },
        { by: "process" },
      ] as const) {
        const { errors } = await stepped(needing, { ...reaction, until: "delivered" });
        expect(errors).toContain("no address");
      }
    });

    it("leaves no dead letter that gives away what a step read, when it failed as it was drained", async () => {
      let run = 0;
      const quoting: Step = async (args) => {
        run += 1;
        if (run === 1) throw new ValidationError("not yet", []);
        if (run === 3) throw new ValidationError(`no van goes to ${args.state?.address}`, []);
        return copies(args);
      };
      const { runs, errors } = await stepped(quoting, {
        sent: ["order", "call"],
        at: 3,
        until: "retried",
      });
      expect(runs[2]).toEqual([null, "the address"]);
      expect(errors).toEqual([null]);
    });

    it("runs a policy's dead letter again on what is left when it is retried", async () => {
      let run = 0;
      const failing: Step = async (args) => {
        run += 1;
        if (run === 1) throw new ValidationError("not yet", []);
        return tells(args);
      };
      const { runs, exported } = await stepped(failing, { by: "policy", at: 2 });
      expect(runs.slice(0, 3)).toEqual([["the address", null], ...LEFT]);
      expect(exported).toBe(false);
    });
  },
);
