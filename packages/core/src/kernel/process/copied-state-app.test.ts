import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { memory } from "../../memory/index.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { ProcessStateArgs } from "../../modules/process.ts";
import type { Registry } from "../../modules/registry.ts";
import { stamped } from "../../testing/stamped.ts";
import { type BoundaApp, createApp } from "../app.ts";
import { createEphemeralKeys } from "../personal-data/ephemeral-keys.ts";
import { files } from "../personal-data/moves.test-support.ts";

// A process that bills each customer keeps in its state, in `invoices`, the address they gave in
// `contact`, or in `offers` where a deploy says so.

type Category = "invoices" | "contact" | "offers";

interface Deploy {
  // The category of the state's copy.
  readonly copy: Category;
  // The state's shape once its field was renamed.
  readonly renamed: boolean;
  // Whether the law keeps `contact` past a forgetting too.
  readonly contactKept: boolean;
  readonly exempt: boolean;
  // What happens while the step that takes the copy runs.
  readonly meanwhile: () => Promise<void>;
}

const FIRST: Deploy = {
  copy: "invoices",
  renamed: false,
  contactKept: false,
  exempt: true,
  meanwhile: async () => undefined,
};

const kept = {
  basis: "legal-obligation",
  retention: "6y",
  purposes: ["Serve"],
  holds: ["identifiers"],
  sources: ["data-subject"],
};
const given = { ...kept, basis: "consent", retention: "1y" };

interface Step {
  readonly state: Readonly<Record<string, unknown>>;
  readonly event: { readonly payload: Readonly<Record<string, string>> };
}

interface Handling {
  readonly command: { readonly payload: Readonly<Record<string, string>> };
  readonly events: Readonly<Record<string, (payload: unknown) => unknown>>;
}

interface Told {
  readonly aggregateType: string;
  readonly restricted: readonly string[];
}

const registryFor = (deploy: Deploy, handed: (state: Step["state"]) => void): Registry => {
  const to = deploy.renamed ? "payer" : "billTo";
  const appending = (event: string, field: string) => ({
    module: {
      payload: ({ z, notPersonal }: CommandPayloadArgs) =>
        z.object({ customerId: notPersonal(z.string()), [field]: notPersonal(z.string()) }),
      handler: ({ command, events }: Handling) => [
        events[event]?.({ [field]: command.payload[field] }),
      ],
    },
  });
  const marked = (field: string, category: Category) => ({
    payload: ({ z, personal }: EventPayloadArgs) =>
      z.object({ [field]: personal(z.string(), { category: category as never }) }),
    evolve: () => ({}),
  });
  return stamped({
    personalData: {
      laws: ["gdpr"],
      automatedDecisions: {},
      categories: {
        invoices: kept,
        contact: deploy.contactKept ? kept : given,
        offers: { ...given, retention: "2y" },
      },
    },
    aggregates: {
      customer: {
        stateFingerprint: "copied-state",
        state: { initialState: {} },
        events: {
          mailed: marked("mail", "contact"),
          billed: marked("address", "invoices"),
          visited: {
            payload: ({ z, notPersonal }: EventPayloadArgs) =>
              z.object({ how: notPersonal(z.string()) }),
            evolve: () => ({}),
          },
        },
        commands: {
          mail: appending("mailed", "mail"),
          bill: appending("billed", "address"),
          visit: appending("visited", "how"),
        },
        policies: {},
        processes: {
          billing: {
            module: {
              config: ({ events }: { events: Record<string, Record<string, string>> }) => ({
                startedBy: [events.customer?.Mailed],
                timeout: "36500d",
              }),
              state: ({ z, personal, notPersonal }: ProcessStateArgs) => {
                const text = (category: Category) =>
                  personal(z.string(), { category: category as never })
                    .nullable()
                    .default(null);
                return z.object({
                  [to]: text(deploy.copy),
                  note: text("invoices"),
                  steps: notPersonal(z.number()).default(0),
                });
              },
              ...(deploy.exempt ? { restricted: "erasure-exemption" } : {}),
            },
            ...(deploy.renamed
              ? {
                  stateUpcasts: {
                    upcasts: [({ billTo, ...rest }: Step["state"]) => ({ ...rest, payer: billTo })],
                  },
                }
              : {}),
            handlers: {
              customer: {
                mailed: {
                  handler: async ({ event }: Step) => {
                    await deploy.meanwhile();
                    return { [to]: event.payload.mail };
                  },
                },
                billed: { handler: ({ state }: Step) => ({ steps: Number(state.steps) + 1 }) },
                visited: {
                  handler: ({ state, event }: Step) => {
                    handed(state);
                    return {
                      steps: Number(state.steps) + 1,
                      ...(event.payload.how === "note" ? { note: `Bill ${state[to]} today` } : {}),
                    };
                  },
                },
              },
            },
            deadlines: {},
          },
        },
      },
    },
    readModels: {},
  } as unknown as Registry);
};

const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

const worldOf = () => {
  const { adapter, copy } = files();
  const clock = createFixedClock(new Date("2026-03-01T00:00:00.000Z"));
  const { keyWrapper, tenantKeys } = createEphemeralKeys();
  const ledger = memory();
  let deploys = 0;
  const deploy = async (changed: Partial<Deploy> = {}, storage: Adapter = adapter) => {
    deploys += 1;
    let state: Step["state"] = {};
    const app: BoundaApp<Registry> = await createApp<Registry>({
      registry: registryFor({ ...FIRST, ...changed }, (one) => {
        state = one;
      }),
      config: {
        storage,
        runtime: {
          personalData: { keyWrapper, tenantKeys, forgetLedger: { store: ledger } },
          processes: { handlerTimeout: "1h", retry: { strategy: "none" } },
        },
      },
      ids: createSequentialIdGenerator({ prefix: `copied-${deploys}` }),
      clock,
    });
    stops.push(() => app.stop());
    const settled = async () => {
      await app.runUntilIdle();
      clock.advance(60_000);
      await app.runUntilIdle();
      expect((await app.deadLetters.list()).filter(({ status }) => status === "failed")).toEqual(
        [],
      );
    };
    const run = async (command: string, payload: object = {}) => {
      await app.commands[command]?.({ customerId: "ana", ...payload } as never);
      await settled();
    };
    await settled();
    return {
      app,
      settled,
      mail: (mail: string) => run("mail", { mail }),
      bill: (address: string) => run("bill", { address }),
      // What the next step is handed of the texts it keeps.
      visit: async (how: "nothing" | "note" = "nothing") => {
        await run("visit", { how });
        const { steps: _, ...texts } = state;
        return Object.values(texts).filter((text) => text !== null);
      },
      forget: async (categories?: readonly Category[]) => {
        await app.forget("ana", (categories === undefined ? {} : { categories }) as never);
        await settled();
      },
      exports: async (text: string) =>
        JSON.stringify(await app.exportPersonalData("ana")).includes(text),
    };
  };
  return { adapter, clock, copy, deploy };
};

const ADDRESS = "ana@example.com";
const NOTE = `Bill ${ADDRESS} today`;

describe("a value a process copies into a field of another category", () => {
  it.each([
    { forgotten: "its own category", categories: ["contact"] as const },
    { forgotten: "the whole person", categories: undefined },
  ])("goes with $forgotten, however many steps wrote it again", async ({ categories }) => {
    const { deploy } = worldOf();
    const world = await deploy();
    await world.mail(ADDRESS);
    expect(await world.visit("note")).toEqual([ADDRESS]);
    expect(await world.visit()).toEqual([ADDRESS, NOTE]);
    await world.forget(categories);
    expect(await world.visit()).toEqual([]);
    expect(await world.exports(ADDRESS)).toBe(false);
  });

  it("goes with the category of the field too", async () => {
    const { deploy } = worldOf();
    const world = await deploy({ copy: "offers" });
    await world.mail(ADDRESS);
    await world.forget(["offers"]);
    expect(await world.visit()).toEqual([]);
    // The event still gives it.
    expect(await world.exports(ADDRESS)).toBe(true);
  });

  it("stays when the person gives it in the category of the field", async () => {
    const { deploy } = worldOf();
    const world = await deploy();
    await world.mail(ADDRESS);
    await world.bill(ADDRESS);
    await world.forget(["contact"]);
    expect(await world.visit()).toEqual([ADDRESS]);
  });

  it("is kept with its own category, and read on a basis alone", async () => {
    const { deploy } = worldOf();
    const world = await deploy({ copy: "offers", contactKept: true });
    await world.mail(ADDRESS);
    await world.forget(["contact"]);
    expect(await world.visit()).toEqual([ADDRESS]);
    expect(await world.visit()).toEqual([ADDRESS]);
    const none = await deploy({ copy: "offers", contactKept: true, exempt: false });
    expect(await none.visit()).toEqual([]);
  });

  it("is told restricted by the exports while its own category is kept", async () => {
    const { deploy } = worldOf();
    const world = await deploy({ copy: "offers", contactKept: true });
    await world.mail(ADDRESS);
    const told = (events: readonly Told[]) => [
      ...new Set(
        events
          .filter(({ aggregateType }) => aggregateType.startsWith("process:"))
          .flatMap(({ restricted }) => restricted),
      ),
    ];
    const person = async () => told((await world.app.exportPersonalData("ana")).events);
    expect(await person()).toEqual([]);
    await world.forget(["contact"]);
    expect(await person()).toEqual(["billTo"]);
    await world.app.freezeTenant("default");
    const events: Told[] = [];
    for await (const part of await world.app.exportTenant("default")) {
      if (part.kind === "event") events.push(part.event);
    }
    expect(told(events)).toEqual(["billTo"]);
  });

  it("goes in a copy of the database restored", async () => {
    const { copy, deploy } = worldOf();
    const world = await deploy();
    await world.mail(ADDRESS);
    await world.visit("note");
    const backup = copy();
    await world.forget(["contact"]);
    await world.app.stop();
    const restored = await deploy({}, backup);
    expect(await restored.visit()).toEqual([]);
    expect(await restored.exports(ADDRESS)).toBe(false);
  });

  it("goes with its own category after the field moves to a third one", async () => {
    const { deploy } = worldOf();
    const world = await deploy({ copy: "offers" });
    await world.mail(ADDRESS);
    await world.app.stop();
    const moved = await deploy({ copy: "invoices" });
    await moved.app.acceptPersonalDataChanges();
    await moved.settled();
    expect(await moved.visit()).toEqual([ADDRESS]);
    await moved.forget(["offers"]);
    expect(await moved.visit()).toEqual([ADDRESS]);
    await moved.forget(["contact"]);
    expect(await moved.visit()).toEqual([]);
    expect(await moved.exports(ADDRESS)).toBe(false);
  });

  it("goes after its field moves with no step since", async () => {
    const { deploy } = worldOf();
    const world = await deploy({ copy: "offers" });
    await world.mail(ADDRESS);
    await world.app.stop();
    const moved = await deploy({ copy: "invoices" });
    await moved.app.acceptPersonalDataChanges();
    await moved.settled();
    await moved.forget(["contact"]);
    expect(await moved.visit()).toEqual([]);
  });

  it.each(["before", "after"])(
    "goes when the state is upcast %s a step writes it",
    async (when) => {
      const { deploy } = worldOf();
      const world = await deploy();
      await world.mail(ADDRESS);
      await world.app.stop();
      const renamed = await deploy({ renamed: true });
      if (when === "after") expect(await renamed.visit()).toEqual([ADDRESS]);
      await renamed.forget(["contact"]);
      expect(await renamed.visit()).toEqual([]);
      expect(await renamed.exports(ADDRESS)).toBe(false);
    },
  );

  it("is still read, and goes, once a reseal replaced every key", async () => {
    const { deploy } = worldOf();
    const world = await deploy();
    await world.mail(ADDRESS);
    await world.app.rotateTenantKey({ reseal: true });
    await world.settled();
    expect(await world.visit()).toEqual([ADDRESS]);
    await world.settled();
    expect(await world.visit()).toEqual([ADDRESS]);
    await world.forget(["contact"]);
    expect(await world.visit()).toEqual([]);
  });

  it.each(["delivered", "retried", "parked"])(
    "is taken though a reseal destroys the keys of its event while the step runs, %s",
    async (how) => {
      const { adapter, clock, deploy } = worldOf();
      const other = await deploy();
      const reseal = async () => {
        await other.app.rotateTenantKey({ reseal: true });
        for (let pass = 0; pass < 30; pass += 1) {
          clock.advance(60_000);
          await other.app.runUntilIdle();
        }
        const { personalKeys } = await adapter.createStorage();
        expect(await personalKeys.countSuperseded()).toBe(0);
      };
      // What each run of the step does before it takes the copy.
      const runs =
        {
          delivered: [reseal],
          retried: ["fails" as const, reseal],
          parked: ["fails" as const, "takes" as const, reseal],
        }[how] ?? [];
      let ran = 0;
      const world = await deploy({
        meanwhile: async () => {
          const run = runs[ran];
          ran += 1;
          if (run === "fails") throw new Error("not now");
          if (typeof run === "function") await run();
        },
      });
      const mail = async (address: string) => {
        await world.app.commands.mail?.({ customerId: "ana", mail: address } as never);
        await world.app.runUntilIdle();
      };
      await mail(how === "parked" ? "old@example.com" : ADDRESS);
      if (how === "parked") await mail(ADDRESS);
      const [letter] = await world.app.deadLetters.list();
      expect(letter === undefined).toBe(how === "delivered");
      if (letter !== undefined) await world.app.deadLetters.retry(letter.id);
      expect(ran).toBeGreaterThan(runs.length);
      expect(await world.visit()).toEqual([ADDRESS]);
      await world.forget(["contact"]);
      expect(await world.visit()).toEqual([]);
    },
  );

  it("is not taken once its own category is forgotten while the step runs", async () => {
    const { deploy } = worldOf();
    const other = await deploy();
    let ran = 0;
    const world = await deploy({
      meanwhile: async () => {
        ran += 1;
        if (ran === 1) await other.app.forget("ana", { categories: ["contact"] } as never);
      },
    });
    await world.mail(ADDRESS);
    expect(await world.visit()).toEqual([]);
    expect(await world.exports(ADDRESS)).toBe(false);
  });

  it("is corrected as any other value", async () => {
    const { adapter, deploy } = worldOf();
    const world = await deploy();
    await world.mail(ADDRESS);
    const { eventStore } = await adapter.createStorage();
    const events = (await eventStore.readAll({ afterPosition: 0, limit: 100 }))
      .filter(
        ({ aggregateType, person }) => aggregateType.startsWith("process:") && person === "ana",
      )
      .map(({ id, aggregateType, aggregateId, type }) => ({
        id,
        aggregateType,
        aggregateId,
        type,
        fields: ["billTo"],
      }));
    await world.app.redact("ana", { events } as never);
    await world.settled();
    expect(await world.visit()).toEqual([]);
  });
});
