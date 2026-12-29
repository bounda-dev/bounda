import { afterEach, describe, expect, it } from "vitest";
import { createFixedClock } from "../../contracts/clock.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { type BoundaApp, createApp } from "../../kernel/app.ts";
import { createEphemeralKeys } from "../../kernel/personal-data/ephemeral-keys.ts";
import { memory } from "../../memory/index.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { ProcessStateArgs } from "../../modules/process.ts";
import type { Registry } from "../../modules/registry.ts";
import { stamped } from "../../testing/stamped.ts";
import type { Adapter } from "../adapter.ts";

export interface KeptProcessStateContractArgs {
  /**
   * A fresh, empty database, which more than one app opens.
   */
  readonly create: () => Promise<Adapter>;
}

export interface KeptProcessStateContractFunction {
  (args: KeptProcessStateContractArgs): void;
}

// What a step of the process does when the customer asks for something.
type How =
  // Returns nothing.
  | "nothing"
  // Counts, and leaves the rest as it was.
  | "count"
  // Composes a text of the first tax id.
  | "compose"
  // Copies the first tax id, or the last, to a field of another category.
  | "copyFirst"
  | "copyLast"
  // Throws.
  | "fail"
  // Sets a field of that category to a text of its own.
  | "fresh"
  // Sets a deadline, whose step leaves the rest as it was, or does one of the above.
  | "schedule"
  | "scheduleCompose"
  | "scheduleCopyFirst"
  // Dispatches a command that records the first tax id again.
  | "record";

// What a step is handed of the state, without what reads as no value.
type Handed = Partial<Record<"first" | "last" | "made" | "mail" | "both", string>>;

interface Step {
  readonly state: Handed & { readonly steps: number; readonly atDue: string | null };
  readonly event: {
    readonly aggregateId: string;
    readonly payload: Readonly<Record<string, string>>;
  };
  readonly after: (delay: string) => unknown;
  readonly commands: Readonly<Record<string, (payload: unknown) => Promise<unknown>>>;
}

interface Deploy {
  // Whether the process reads what a forgetting kept.
  readonly exempt: boolean;
  // Whether its state has the two tax ids in one field, which an upcast makes of the two.
  readonly joined: boolean;
  // Whether its state marks them in a category that keeps less, as no law asks for it.
  readonly moved: boolean;
  // Whether it handles what the customer asks for.
  readonly asked: boolean;
  // Whether it copies the address the customer mails to a field of the category of the tax ids.
  readonly copies: boolean;
  // How long after its start an instance times out, which no handler of it takes.
  readonly timeout: "36500d" | "30d";
}

const FIRST: Deploy = {
  exempt: true,
  joined: false,
  moved: false,
  asked: true,
  copies: false,
  timeout: "36500d",
};

const invoices = { category: "invoices" as never };
const contact = { category: "contact" as never };

const registryFor = (
  { exempt, joined, moved, asked: asks, copies, timeout }: Deploy,
  heard: (state: Step["state"]) => void,
): Registry => {
  const kept = {
    basis: "legal-obligation",
    retention: "6y",
    purposes: ["Serve"],
    holds: ["identifiers"],
    sources: ["data-subject"],
  };
  const appending = (event: string, field: string) => ({
    module: {
      payload: ({ z, notPersonal }: CommandPayloadArgs) =>
        z.object({ customerId: notPersonal(z.string()), [field]: notPersonal(z.string()) }),
      handler: ({
        command,
        events,
      }: {
        command: { payload: Readonly<Record<string, string>> };
        events: Record<string, (payload: unknown) => unknown>;
      }) => [events[event]?.({ [field]: command.payload[field] })],
    },
  });
  const made = ({ first }: Handed) => ({ made: `Tax id ${first}` });
  const copied = ({ first }: Handed) => ({ mail: first });
  const asked = async ({ state, event, after, commands }: Step): Promise<object | undefined> => {
    heard(state);
    switch (event.payload.how as How) {
      case "nothing":
        return undefined;
      case "count":
        return { steps: state.steps + 1 };
      case "compose":
        return made(state);
      case "copyFirst":
        return copied(state);
      case "copyLast":
        return { mail: state.last };
      case "fail":
        throw new Error("The step failed");
      case "fresh":
        return { mail: "fresh" };
      case "schedule":
        return { due: after("1h") };
      case "scheduleCompose":
        return { due: after("1h"), atDue: "compose" };
      case "scheduleCopyFirst":
        return { due: after("1h"), atDue: "copyFirst" };
      case "record":
        await commands.order?.({ customerId: event.aggregateId, taxId: state.first });
        return undefined;
    }
  };
  return stamped({
    personalData: {
      laws: ["gdpr"],
      automatedDecisions: {},
      categories: { invoices: kept, contact: { ...kept, basis: "consent", retention: "1y" } },
    },
    aggregates: {
      customer: {
        stateFingerprint: "kept-process-state-contract",
        state: { initialState: {} },
        events: {
          ordered: {
            payload: ({ z, personal }: EventPayloadArgs) =>
              z.object({ taxId: personal(z.string(), invoices) }),
            evolve: () => ({}),
          },
          asked: {
            payload: ({ z, notPersonal }: EventPayloadArgs) =>
              z.object({ how: notPersonal(z.string()) }),
            evolve: () => ({}),
          },
          mailed: {
            payload: ({ z, personal }: EventPayloadArgs) =>
              z.object({ mail: personal(z.string(), contact) }),
            evolve: () => ({}),
          },
        },
        commands: {
          order: appending("ordered", "taxId"),
          ask: appending("asked", "how"),
          mail: appending("mailed", "mail"),
        },
        policies: {},
        processes: {
          following: {
            module: {
              config: ({ events }: { events: Record<string, Record<string, string>> }) => ({
                startedBy: [events.customer?.Ordered],
                timeout,
              }),
              state: ({ z, personal, notPersonal, deadline }: ProcessStateArgs) => {
                const marked = (category: typeof invoices) =>
                  personal(z.string(), category).nullable().default(null);
                const taxIds = moved ? contact : invoices;
                return z.object({
                  ...(joined
                    ? { both: marked(invoices) }
                    : { first: marked(taxIds), last: marked(taxIds), made: marked(taxIds) }),
                  mail: marked(contact),
                  steps: notPersonal(z.number()).default(0),
                  atDue: notPersonal(z.string()).nullable().default(null),
                  due: deadline(),
                });
              },
              ...(exempt ? { restricted: "erasure-exemption" } : {}),
            },
            ...(joined
              ? {
                  stateUpcasts: {
                    upcasts: [
                      ({ first, last, made: _, ...rest }: Handed) => ({
                        ...rest,
                        both: first == null && last == null ? null : `${first} and ${last}`,
                      }),
                    ],
                  },
                }
              : {}),
            handlers: {
              customer: {
                ordered: {
                  handler: ({ state, event }: Step) => {
                    heard(state);
                    const { taxId } = event.payload;
                    return joined ? {} : { first: state.first ?? taxId, last: taxId };
                  },
                },
                ...(asks ? { asked: { handler: asked } } : {}),
                mailed: {
                  handler: ({ state, event }: Step) => ({
                    steps: state.steps + 1,
                    ...(copies ? { made: event.payload.mail } : {}),
                  }),
                },
              },
            },
            deadlines: {
              due: {
                handler: ({ state }: Step) => {
                  heard(state);
                  return {
                    due: null,
                    ...(state.atDue === "compose" ? made(state) : {}),
                    ...(state.atDue === "copyFirst" ? copied(state) : {}),
                  };
                },
              },
            },
          },
        },
      },
    },
    readModels: {},
  } as unknown as Registry);
};

const DAY_MS = 86_400_000;

const worldOf = async (storage: Adapter) => {
  const clock = createFixedClock(new Date("2026-03-01T00:00:00.000Z"));
  const { keyWrapper, tenantKeys } = createEphemeralKeys();
  const ledger = memory();
  let handed: Step["state"] | null = null;
  let deploys = 0;
  const deployed = (deploy: Deploy): Promise<BoundaApp<Registry>> => {
    deploys += 1;
    return createApp<Registry>({
      registry: registryFor(deploy, (state) => {
        handed = state;
      }),
      config: {
        storage,
        runtime: {
          personalData: { keyWrapper, tenantKeys, forgetLedger: { store: ledger } },
          processes: { retry: { strategy: "none" } },
        },
      },
      ids: createSequentialIdGenerator({ prefix: `kept-${deploys}` }),
      clock,
    });
  };
  const apps = [await deployed(FIRST)];
  const app = () => apps.at(-1) as BoundaApp<Registry>;
  const settled = async (): Promise<void> => {
    await app().runUntilIdle();
    clock.advance(1000);
  };
  const order = async (taxId: string): Promise<void> => {
    await app().commands.order?.({ customerId: "ana", taxId });
  };
  const mail = async (address: string): Promise<void> => {
    await app().commands.mail?.({ customerId: "ana", mail: address });
    await settled();
  };
  const ask = async (how: How): Promise<Handed> => {
    handed = null;
    await app().commands.ask?.({ customerId: "ana", how });
    await settled();
    return Object.fromEntries(
      Object.entries(handed ?? {}).filter(
        ([field, value]) => !["steps", "atDue", "due"].includes(field) && value !== null,
      ),
    );
  };
  return {
    unsettled: { order },
    order: async (taxId: string) => {
      await order(taxId);
      await settled();
    },
    mail,
    ask,
    forget: async (categories?: readonly string[]) => {
      await app().forget("ana", categories === undefined ? {} : ({ categories } as never));
      await settled();
    },
    pass: async (days: number) => {
      clock.advance(days * DAY_MS);
      await settled();
      await settled();
    },
    // Another deploy of the app, on the same database.
    deploy: async (deploy: Partial<Deploy>) => {
      apps.push(await deployed({ ...FIRST, ...deploy }));
      await settled();
    },
    accept: async () => {
      await app().acceptPersonalDataChanges();
      await settled();
    },
    exported: async () => JSON.stringify(await app().exportPersonalData("ana")),
    // The categories the person holds a key in force of.
    inForce: async () =>
      (await (await storage.createStorage()).personalKeys.list("ana"))
        .filter(({ retainedSince }) => retainedSince === null)
        .map(({ category }) => category)
        .sort(),
    letters: () => app().deadLetters.list(),
    retry: async () => {
      for (const { id } of await app().deadLetters.list()) await app().deadLetters.retry(id);
      await settled();
    },
    stop: async () => {
      for (const one of apps) await one.stop();
    },
  };
};

type World = Awaited<ReturnType<typeof worldOf>>;

interface Case {
  readonly name: string;
  readonly given: (world: World) => Promise<unknown>;
  // What the next step is handed on `erasure-exemption`, and on no basis.
  readonly exempt: Handed;
  readonly none: Handed;
  // The categories the person is left a key in force of.
  readonly inForce: readonly string[];
}

const keptThen =
  (...hows: readonly How[]) =>
  async ({ order, forget, ask }: World) => {
    await order("old");
    await forget();
    for (const how of hows) await ask(how);
  };

const backThen =
  (...hows: readonly How[]) =>
  async ({ order, forget, ask }: World) => {
    await order("old");
    await forget();
    await order("new");
    for (const how of hows) await ask(how);
  };

const OLD = { first: "old", last: "old" };
const BACK = { first: "old", last: "new" };

const CASES: readonly Case[] = [
  {
    name: "by a step that returns nothing, with no new key for a person who never came back",
    given: keptThen("nothing"),
    exempt: OLD,
    none: {},
    inForce: [],
  },
  {
    name: "by a step that changes something else",
    given: keptThen("count", "count"),
    exempt: OLD,
    none: {},
    inForce: [],
  },
  {
    name: "by a step at a deadline",
    given: async (world) => {
      await keptThen("schedule")(world);
      await world.pass(1);
    },
    exempt: OLD,
    none: {},
    inForce: [],
  },
  {
    name: "with what a step makes of it at a deadline",
    given: async (world) => {
      await keptThen("scheduleCompose")(world);
      await world.pass(1);
    },
    exempt: { ...OLD, made: "Tax id old" },
    none: {},
    inForce: [],
  },
  {
    name: "by a deadline that copies it to a category the forgetting destroyed, where it leaves none",
    given: async (world) => {
      await keptThen("scheduleCopyFirst")(world);
      await world.pass(1);
    },
    exempt: OLD,
    none: {},
    inForce: [],
  },
  {
    name: "by the step that handles what the person gave on their return, which is in force",
    given: backThen("count"),
    exempt: BACK,
    none: { last: "new" },
    inForce: ["invoices"],
  },
  {
    name: "given by an event from before the forgetting, handled after it",
    given: async ({ unsettled, forget, ask }) => {
      await unsettled.order("old");
      await forget();
      await ask("count");
    },
    exempt: OLD,
    none: {},
    inForce: [],
  },
  {
    name: "by a step whose event says the same of something that is nobody's",
    given: async ({ order, forget, ask }) => {
      await order("count");
      await forget();
      await ask("count");
    },
    exempt: { first: "count", last: "count" },
    none: {},
    inForce: [],
  },
  {
    name: "by a step whose event gives the same text of the person in another category",
    given: async ({ order, forget, mail }) => {
      await order("Spain");
      await forget();
      await mail("Spain");
    },
    exempt: { first: "Spain", last: "Spain" },
    none: {},
    inForce: ["contact"],
  },
  {
    name: "but for what the person gave again",
    given: async ({ order, forget, ask }) => {
      await order("old");
      await forget();
      await order("old");
      await ask("count");
    },
    exempt: OLD,
    none: OLD,
    inForce: ["invoices"],
  },
  {
    name: "with what a step makes of it",
    given: backThen("compose"),
    exempt: { ...BACK, made: "Tax id old" },
    none: { last: "new" },
    inForce: ["invoices"],
  },
  {
    name: "and copied by no step to a category the forgetting destroyed",
    given: keptThen("copyFirst"),
    exempt: OLD,
    none: {},
    inForce: [],
  },
  {
    name: "beside what a step copies of a value in force to another category",
    given: backThen("copyLast"),
    exempt: { ...BACK, mail: "new" },
    none: { last: "new", mail: "new" },
    inForce: ["contact", "invoices"],
  },
  {
    name: "and in what a step copies of it to a category nobody forgot",
    given: async ({ order, forget, ask }) => {
      await order("old");
      await forget(["invoices"]);
      await ask("copyFirst");
    },
    exempt: { ...OLD, mail: "old" },
    none: {},
    inForce: ["contact"],
  },
  {
    name: "beside what a step gives a field of another category",
    given: keptThen("fresh"),
    exempt: { ...OLD, mail: "fresh" },
    none: { mail: "fresh" },
    inForce: ["contact"],
  },
];

/**
 * What a process that reads what a forgetting kept does with it when it writes its state again.
 */
export const keptProcessStateContract: KeptProcessStateContractFunction = ({ create }) => {
  describe("kept process state contract", () => {
    const stops: (() => Promise<void>)[] = [];

    afterEach(async () => {
      for (const stop of stops.splice(0)) await stop();
    });

    const open = async (): Promise<World> => {
      const world = await worldOf(await create());
      stops.push(world.stop);
      return world;
    };

    describe("keeps what a forgetting kept of a state", () => {
      it.each(CASES)("$name", async ({ given, exempt, none, inForce }) => {
        const world = await open();
        await given(world);
        expect(await world.letters()).toEqual([]);
        expect(await world.inForce()).toEqual(inForce);
        expect(await world.ask("nothing")).toEqual(exempt);
        await world.deploy({ exempt: false });
        expect(await world.ask("nothing")).toEqual(none);
        expect(await world.letters()).toEqual([]);
      });

      it("through an upcast that makes one field of it and of one in force", async () => {
        const world = await open();
        await backThen("count")(world);
        await world.deploy({ joined: true });
        expect(await world.ask("count")).toEqual({ both: "old and new" });
        expect(await world.ask("count")).toEqual({ both: "old and new" });
        await world.deploy({ joined: true, exempt: false });
        expect(await world.ask("nothing")).toEqual({});
        expect(await world.letters()).toEqual([]);
      });
    });

    describe("leaves a value a step copied from another category", () => {
      const copied = async (): Promise<World> => {
        const world = await open();
        await world.deploy({ copies: true });
        await world.order("old");
        await world.mail("ana@x");
        expect(await world.ask("count")).toEqual({ ...OLD, made: "ana@x" });
        return world;
      };

      it.each([
        { forgotten: "that category", categories: ["contact"] },
        { forgotten: "the person, whose tax ids the law keeps", categories: undefined },
      ])("to nobody once they forget $forgotten", async ({ categories }) => {
        const world = await copied();
        await world.forget(categories);
        expect(await world.ask("count")).toEqual(OLD);
        expect(await world.exported()).not.toContain("ana@x");
        expect(await world.letters()).toEqual([]);
      });

      it("as it was, when nothing of it is forgotten", async () => {
        const world = await copied();
        await world.order("new");
        expect(await world.ask("nothing")).toEqual({ ...BACK, made: "ana@x" });
      });
    });

    it("keeps what a step writes back while its field waits to move to another category, and after", async () => {
      const world = await open();
      await backThen()(world);
      await world.deploy({ moved: true });
      expect(await world.ask("count")).toEqual(BACK);
      await world.accept();
      expect(await world.ask("count")).toEqual(BACK);
      await world.deploy({ moved: true, exempt: false });
      expect(await world.ask("nothing")).toEqual({ last: "new" });
      expect(await world.letters()).toEqual([]);
    });

    it.each([
      { move: "waits", accepted: false },
      { move: "is accepted", accepted: true },
    ])(
      "puts in force what the person gives again in the category its field leaves, once the move $move",
      async ({ accepted }) => {
        const world = await open();
        await backThen()(world);
        await world.deploy({ moved: true });
        if (accepted) await world.accept();
        await world.order("old");
        await world.order("newer");
        await world.deploy({ moved: true, exempt: false });
        expect(await world.ask("nothing")).toEqual({ first: "old", last: "newer" });
      },
    );

    it("keeps it through the events of a failed instance that no handler takes any more", async () => {
      const world = await open();
      await keptThen("fail", "count")(world);
      expect(await world.letters()).toHaveLength(1);
      await world.deploy({ asked: false });
      await world.retry();
      expect(await world.inForce()).toEqual([]);
      await world.deploy({});
      expect(await world.ask("nothing")).toEqual(OLD);
      await world.deploy({ exempt: false });
      expect(await world.ask("nothing")).toEqual({});
    });

    it("keeps it as the instance times out, which no handler takes", async () => {
      const world = await open();
      await world.deploy({ timeout: "30d" });
      await keptThen("count")(world);
      const before = await world.exported();
      await world.pass(31);
      expect((await world.exported()).length).toBeGreaterThan(before.length);
      expect(await world.inForce()).toEqual([]);
      expect(await world.letters()).toEqual([]);
    });

    it("leaves nothing of it once its retention ends, whatever wrote it since", async () => {
      const world = await open();
      await keptThen("count", "compose")(world);
      await world.pass(3 * 366);
      await world.forget();
      await world.ask("count");
      const before = await world.exported();
      for (const text of ['"old"', "Tax id old"]) expect(before).toContain(text);
      await world.pass(3 * 366);
      expect(await world.ask("count")).toEqual({});
      const left = await world.exported();
      for (const text of ['"old"', "Tax id old"]) expect(left).not.toContain(text);
    });

    // What a command records on a declared basis is given anew: the app's own act.
    it("puts in force what a command of the process records of it again", async () => {
      const world = await open();
      await keptThen("record")(world);
      expect(await world.inForce()).toEqual(["invoices"]);
      await world.deploy({ exempt: false });
      expect(await world.ask("nothing")).toMatchObject({ last: "old" });
    });
  });
};
