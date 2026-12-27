import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import type { ForgetLedgerEntry } from "../../adapter/storage/forget-ledger.ts";
import { PROCESSING_RESTRICTED } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { memory } from "../../memory/index.ts";
import type { PersonalDataAccess } from "../../modules/audit.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type {
  ForgetOptions,
  RestrictionBasis,
  RestrictOptions,
} from "../../modules/personal-data.ts";
import type { ReactionForgetFunction } from "../../modules/policy.ts";
import type { ProcessStateArgs } from "../../modules/process.ts";
import type { Registry } from "../../modules/registry.ts";
import { createTestApp } from "../../testing/index.ts";
import { stamped } from "../../testing/stamped.ts";
import { defineForgetLedger, type ForgetLedgerSource } from "./forget-ledger.ts";

const DAY = 86_400_000;

type Forgets = (forget: ReactionForgetFunction, personId: string) => unknown;

const command = (event: string, payload: object) => ({
  module: {
    payload: ({ z, notPersonal }: CommandPayloadArgs) =>
      z.object({ customerId: notPersonal(z.string()) }),
    handler: ({ events }: { events: Record<string, (payload: object) => unknown> }) => [
      events[event]?.(payload),
    ],
  },
});

// The closing and the request name nobody, so no restriction holds the reaction before its handler.
const registryOf = (forgets: Forgets, restricted?: RestrictionBasis) => {
  const basis = restricted === undefined ? {} : { restricted };
  const empty = { payload: ({ z }: EventPayloadArgs) => z.object({}), evolve: () => ({}) };
  return stamped({
    personalData: {
      laws: ["gdpr"],
      automatedDecisions: {},
      categories: {
        contact: {
          basis: "consent",
          retention: "3650d",
          purposes: ["Write to the person"],
          holds: ["identifiers"],
          sources: ["data-subject"],
        },
      },
    },
    aggregates: {
      customer: {
        state: { initialState: {} },
        events: {
          customerRegistered: {
            payload: ({ z, personal }: EventPayloadArgs) =>
              z.object({
                note: personal(z.string()),
                email: personal(z.string(), { category: "contact" as never }),
              }),
            evolve: () => ({}),
          },
          accountClosed: empty,
        },
        commands: {
          registerCustomer: command("customerRegistered", { note: "vip", email: "a@b.c" }),
          closeAccount: command("accountClosed", {}),
        },
        policies: {},
        processes: {
          erasure: {
            module: {
              config: () => ({ startedBy: ["customer.AccountClosed"], timeout: "30d" }),
              state: ({ z }: ProcessStateArgs) => z.object({}),
              ...basis,
            },
            handlers: {},
            deadlines: {
              timeout: {
                handler: async (args: { aggregateId: string; forget: ReactionForgetFunction }) => {
                  await forgets(args.forget, args.aggregateId);
                },
              },
            },
          },
        },
      },
      request: {
        state: { initialState: {} },
        events: { erasureRequested: empty },
        commands: {
          requestErasure: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({ requestId: notPersonal(z.string()) }),
              handler: ({ events }: { events: Record<string, (payload: object) => unknown> }) => [
                events.erasureRequested?.({}),
              ],
            },
          },
        },
        policies: {
          forgetOnErasureRequested: {
            module: {
              on: "ErasureRequested",
              ...basis,
              handler: async (args: { event: StoredEvent; forget: ReactionForgetFunction }) => {
                await forgets(args.forget, args.event.aggregateId.replace("for-", ""));
              },
            },
          },
        },
        processes: {},
      },
    },
    readModels: {},
  } as unknown as Registry);
};

const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

const whole: Forgets = (forget, personId) => forget(personId);

const setUp = async (
  forgets: Forgets,
  basis?: RestrictionBasis,
  { adapter = memory(), store }: { adapter?: Adapter; store?: ForgetLedgerSource } = {},
) => {
  const accesses: PersonalDataAccess[] = [];
  const { app, clock } = await createTestApp({
    registry: registryOf(forgets, basis),
    adapter,
    ...(store === undefined
      ? {}
      : { config: { runtime: { personalData: { forgetLedger: { store } } } } }),
    onPersonalDataAccess: ({ access }) => {
      accesses.push(access);
    },
  });
  stops.push(() => app.stop());
  const run = app.commands as unknown as Record<string, (payload: object) => Promise<unknown>>;
  await run.registerCustomer?.({ customerId: "c-1" });
  await app.runUntilIdle();
  return {
    app,
    run,
    accesses,
    pass: async (days: number) => {
      clock.set(new Date(clock.now().getTime() + days * DAY));
      await app.runUntilIdle();
    },
    timeOut: async () => {
      await run.closeAccount?.({ customerId: "c-1" });
      await app.runUntilIdle();
      return async () => {
        clock.set(new Date(clock.now().getTime() + 31 * DAY));
        await app.runUntilIdle();
      };
    },
    request: async () => {
      await run.requestErasure?.({ requestId: "for-c-1" });
      await app.runUntilIdle();
    },
    forgotten: async () =>
      (await app.events.read({ limit: 100 })).filter(({ type }) => type === "PersonalDataForgotten")
        .length,
    letters: async () =>
      (await app.deadLetters.list({ status: "failed" })).map(({ errorCode, person }) => [
        errorCode,
        person,
      ]),
  };
};

const restrictedAs = (options: object) => options as RestrictOptions;

describe("a forget of a policy or a process while the person is restricted", () => {
  it("waits at a process's timeout, restricted since it started, and forgets once the restriction is lifted", async () => {
    const { app, accesses, timeOut, forgotten, letters } = await setUp(whole);
    const due = await timeOut();
    await app.restrict("c-1", { ground: "legal-claims" });
    await due();
    expect(await forgotten()).toBe(0);
    expect(await letters()).toEqual([[PROCESSING_RESTRICTED, "c-1"]]);
    expect(accesses).toContainEqual(
      expect.objectContaining({ operation: "forget", outcome: "refused", detail: null }),
    );
    await app.unrestrict("c-1", { notice: "given" });
    await app.runUntilIdle();
    expect(await forgotten()).toBe(1);
    expect(await letters()).toEqual([]);
  });

  it("waits in a policy whose event names nobody", async () => {
    const { app, request, forgotten, letters } = await setUp(whole);
    await app.restrict("c-1", { ground: "legal-claims" });
    await request();
    expect(await forgotten()).toBe(0);
    expect(await letters()).toEqual([[PROCESSING_RESTRICTED, "c-1"]]);
    await app.unrestrict("c-1", { notice: "given" });
    await app.runUntilIdle();
    expect(await forgotten()).toBe(1);
  });

  it("goes ahead in a module that names a basis, but for erasure-exemption, and from the app", async () => {
    for (const [basis, times] of [
      ["legal-claims", 1],
      ["erasure-exemption", 0],
    ] as const) {
      const { app, request, forgotten } = await setUp(whole, basis);
      await app.restrict("c-1", { ground: "legal-claims" });
      await request();
      expect(await forgotten()).toBe(times);
      await app.forget("c-1");
      expect(await forgotten()).toBe(times + 1);
    }
  });

  it("waits for a restriction of what it forgets, and for no other", async () => {
    for (const [held, asked, waits] of [
      [["contact"], undefined, true],
      [["contact"], ["contact"], true],
      [["contact"], ["default"], false],
      [undefined, ["default"], true],
    ] as const) {
      const { app, request, forgotten } = await setUp((forget, personId) =>
        forget(
          personId,
          asked === undefined ? undefined : ({ categories: asked } as ForgetOptions),
        ),
      );
      await app.restrict(
        "c-1",
        restrictedAs({
          ground: "legal-claims",
          ...(held === undefined ? {} : { categories: held }),
        }),
      );
      await request();
      expect([held, asked, await forgotten()]).toEqual([held, asked, waits ? 0 : 1]);
    }
  });

  it("upholds an objection through the restriction that weighs it, and through no other", async () => {
    for (const [grounds, times] of [
      [["objection-pending"], 1],
      [["objection-pending", "legal-claims"], 0],
    ] as const) {
      const { app, request, forgotten } = await setUp((forget, personId) =>
        forget(personId, { categories: ["default"], objection: true }),
      );
      for (const ground of grounds) {
        await app.restrict("c-1", restrictedAs({ ground, categories: ["default"] }));
      }
      await request();
      expect(await forgotten()).toBe(times);
    }
  });

  it("waits though the handler neither awaits it nor lets its refusal through", async () => {
    for (const forgets of [
      (forget, personId) => {
        void forget(personId);
      },
      (forget, personId) => forget(personId).catch(() => undefined),
    ] satisfies Forgets[]) {
      const { app, request, forgotten, letters } = await setUp(forgets);
      await app.restrict("c-1", { ground: "legal-claims" });
      await request();
      expect(await forgotten()).toBe(0);
      expect(await letters()).toEqual([[PROCESSING_RESTRICTED, "c-1"]]);
    }
  });

  it("waits for a restriction made while the handler runs, after it called forget", async () => {
    let restrict: () => Promise<unknown> = async () => undefined;
    const { app, request, forgotten, letters } = await setUp(async (forget, personId) => {
      await forget(personId);
      await restrict();
    });
    restrict = () => app.restrict("c-1", { ground: "legal-claims" });
    await request();
    expect(await forgotten()).toBe(0);
    expect(await letters()).toEqual([[PROCESSING_RESTRICTED, "c-1"]]);
  });

  it("forgets nothing of a run that forgets twice when a restriction made meanwhile holds one of them", async () => {
    let restrict: () => Promise<unknown> = async () => undefined;
    const { store, entries } = ledgerThat(async () => undefined);
    const { app, request, forgotten, letters, pass } = await setUp(
      async (forget, personId) => {
        await forget(personId, { categories: ["contact"] } as ForgetOptions);
        await forget(personId, { categories: ["default"] } as ForgetOptions);
        await restrict();
      },
      undefined,
      { store },
    );
    restrict = () =>
      app.restrict("c-1", restrictedAs({ ground: "legal-claims", categories: ["default"] }));
    await request();
    expect(await letters()).toEqual([[PROCESSING_RESTRICTED, "c-1"]]);
    expect(entries.filter(({ waitsForLift }) => waitsForLift)).toEqual([]);
    await pass(2);
    expect(await forgotten()).toBe(0);
    restrict = async () => undefined;
    await app.unrestrict("c-1", { notice: "given" });
    await app.runUntilIdle();
    expect(await forgotten()).toBe(2);
  });

  it("forgets once nothing holds it, though an older letter of the person still waits for another restriction", async () => {
    const { app, run, forgotten, letters } = await setUp((forget, personId) => {
      const [id = "", category] = personId.split("_");
      return forget(id, { categories: [category] } as unknown as ForgetOptions);
    });
    for (const [ground, category] of [
      ["legal-claims", "contact"],
      ["accuracy-contested", "default"],
    ]) {
      await app.restrict("c-1", restrictedAs({ ground, categories: [category] }));
    }
    for (const category of ["default", "contact"]) {
      await run.requestErasure?.({ requestId: `for-c-1_${category}` });
      await app.runUntilIdle();
    }
    await app.unrestrict("c-1", { notice: "given", ground: "legal-claims" });
    await app.runUntilIdle();
    expect(await forgotten()).toBe(1);
    expect(await letters()).toEqual([[PROCESSING_RESTRICTED, "c-1"]]);
  });

  it("fails its run when who is restricted cannot be read, whatever the handler does with that", async () => {
    for (const forgets of [
      (forget, personId) => {
        void forget(personId);
      },
      (forget, personId) => forget(personId).catch(() => undefined),
    ] satisfies Forgets[]) {
      let failing = false;
      const inner = memory();
      const adapter: Adapter = {
        ...inner,
        createStorage: async () => {
          const storage = await inner.createStorage();
          return {
            ...storage,
            persons: {
              ...storage.persons,
              restrictions: async (personId) => {
                if (failing) {
                  failing = false;
                  throw new Error("connection reset");
                }
                return storage.persons.restrictions(personId);
              },
            },
          };
        },
      };
      let armed = true;
      const { app, request, forgotten, pass } = await setUp(
        (forget, personId) => {
          failing = armed;
          armed = false;
          return forgets(forget, personId);
        },
        undefined,
        { adapter },
      );
      await request();
      await pass(1);
      expect([await forgotten(), await app.deadLetters.count()]).toEqual([1, 0]);
    }
  });

  // A ledger that runs `taken` once, after it takes the intention of a forgetting and before the
  // commit that follows.
  const ledgerThat = (taken: () => Promise<unknown>) => {
    const inner = memory();
    const entries: ForgetLedgerEntry[] = [];
    let armed = true;
    const store = defineForgetLedger(async ({ tenant }) => {
      const ledger = await inner.createForgetLedger({ tenant });
      return {
        ...ledger,
        append: async (appended, options) => {
          await ledger.append(appended, options);
          entries.push(...appended);
          const intention = appended.some(
            ({ committed, restriction }) => committed === false && restriction === undefined,
          );
          if (!armed || !intention) return;
          armed = false;
          await taken();
        },
      };
    });
    return { store, entries };
  };

  it("waits for a restriction made once the ledger took its intention, which no reconciliation commits", async () => {
    let restrict: () => Promise<unknown> = async () => undefined;
    const { store, entries } = ledgerThat(() => restrict());
    const { app, request, forgotten, letters, pass } = await setUp(whole, undefined, { store });
    restrict = () => app.restrict("c-1", { ground: "legal-claims" });
    await request();
    expect(entries).toContainEqual(
      expect.objectContaining({ personId: "c-1", committed: false, waitsForLift: true }),
    );
    expect(await letters()).toEqual([[PROCESSING_RESTRICTED, "c-1"]]);
    await pass(2);
    expect(await forgotten()).toBe(0);
    await app.unrestrict("c-1", { notice: "given" });
    await app.runUntilIdle();
    await pass(2);
    expect(await forgotten()).toBe(1);
    expect(await letters()).toEqual([]);
  });

  it("records nothing that waits for a module that names a basis, nor for the app's own forget", async () => {
    for (const byApp of [true, false]) {
      const { store, entries } = ledgerThat(async () => undefined);
      const { app, request } = await setUp(whole, "legal-claims", { store });
      await (byApp ? app.forget("c-1") : request());
      expect(entries.filter(({ committed }) => committed === false)).toHaveLength(1);
      expect(entries.filter(({ waitsForLift }) => waitsForLift !== undefined)).toEqual([]);
    }
  });
});
