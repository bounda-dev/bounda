import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import type { StoredDeadLetter } from "../../adapter/storage/dead-letter-store.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { ProcessStateArgs } from "../../modules/process.ts";
import type { Registry } from "../../modules/registry.ts";
import type { UpcastContext } from "../../modules/upcast.ts";
import { createTestApp } from "../../testing/index.ts";
import { stamped } from "../../testing/stamped.ts";

interface Builders {
  readonly [name: string]: (payload?: unknown) => unknown;
}

interface FirstState {
  readonly customer: string | null;
  readonly email: string | null;
  readonly reminder: string | null;
}

const HOUR_MS = 60 * 60 * 1000;
const EMAIL = "ana@example.com";
const UNREAD = `cannot read the state of ${EMAIL}`;

// What a deployment declares of the state of the process `order.fulfilment`: in its first version
// `customer` and `email`, in its second `customerId` and `email`, which an upcast gives it, one
// that throws for `o-1`, quoting the email, unless `reads`; the id marked `person()` and the email
// `personal()`, the id alone, or neither.
interface Version {
  readonly state: 1 | 2;
  readonly marked: "both" | "person" | "none";
  readonly reads?: boolean;
}

const registryOf = ({ state, marked, reads = false }: Version): Registry =>
  stamped({
    aggregates: {
      order: {
        events: {
          orderPlaced: {
            payload: ({ z, notPersonal }: EventPayloadArgs) =>
              z.object({
                customerId: notPersonal(z.string()),
                email: notPersonal(z.string()),
              }),
            evolve: () => ({}),
          },
          orderPaid: { payload: ({ z }: EventPayloadArgs) => z.object({}), evolve: () => ({}) },
          orderArchived: { payload: ({ z }: EventPayloadArgs) => z.object({}), evolve: () => ({}) },
        },
        commands: {
          placeOrder: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({
                  orderId: notPersonal(z.string()),
                  customerId: notPersonal(z.string()),
                  email: notPersonal(z.string()),
                }),
              handler: ({
                command,
                events,
              }: {
                command: { payload: { customerId: string; email: string } };
                events: Builders;
              }) => [
                events.orderPlaced?.({
                  customerId: command.payload.customerId,
                  email: command.payload.email,
                }),
              ],
            },
          },
          payOrder: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({ orderId: notPersonal(z.string()) }),
              handler: ({ events }: { events: Builders }) => [events.orderPaid?.({})],
            },
          },
        },
        policies: {},
        processes: {
          fulfilment: {
            module: {
              config: ({
                events,
              }: {
                events: { order: Record<"OrderPlaced" | "OrderArchived", string> };
              }) => ({
                startedBy: [events.order.OrderPlaced],
                completedBy: [events.order.OrderArchived],
                timeout: "48h",
              }),
              state: ({ z, deadline, person, personal, notPersonal }: ProcessStateArgs) => {
                const id = (marked === "none" ? notPersonal : person)(z.string())
                  .nullable()
                  .default(null);
                const email = (marked === "both" ? personal : notPersonal)(z.string())
                  .nullable()
                  .default(null);
                return state === 1
                  ? z.object({ customer: id, email, reminder: deadline() })
                  : z.object({ customerId: id, email, reminder: deadline() });
              },
            },
            handlers: {
              order: {
                orderPlaced: {
                  handler: ({
                    event,
                    after,
                  }: {
                    event: { payload: { customerId: string; email: string } };
                    after: (delay: string) => string;
                  }) => ({
                    [state === 1 ? "customer" : "customerId"]: event.payload.customerId,
                    email: event.payload.email,
                    reminder: after("1h"),
                  }),
                },
                orderPaid: { handler: () => ({}) },
              },
            },
            deadlines: { reminder: { handler: () => ({ reminder: null }) } },
            ...(state === 1
              ? {}
              : {
                  stateUpcasts: {
                    upcasts: [
                      (previous: FirstState, { aggregateId }: UpcastContext) => {
                        if (!reads && aggregateId === "o-1") {
                          throw new Error(`cannot read the state of ${previous.email}`);
                        }
                        const { customer, ...rest } = previous;
                        return { ...rest, customerId: customer };
                      },
                    ],
                  },
                }),
          },
        },
        ports: {},
      },
    },
    readModels: {},
  } as unknown as Registry);

const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

const deploy = async (adapter: Adapter, version: Version, now?: Date) => {
  const deployed = await createTestApp({
    registry: registryOf(version),
    adapter,
    logger: silentLogger,
    ...(now === undefined ? {} : { now }),
    config: { runtime: { processes: { retry: { strategy: "none" } } } },
  });
  stops.push(() => deployed.app.stop());
  return deployed;
};

// `o-1` placed by c-1 under the first version of the state, marked `stored`, and the code that
// cannot read it, marked `now`, deployed after.
const unreadable = async (stored: Version["marked"], now: Version["marked"] = stored) => {
  const adapter = memory();
  const before = await deploy(adapter, { state: 1, marked: stored });
  await before.app.commands.placeOrder?.({ orderId: "o-1", customerId: "c-1", email: EMAIL });
  await before.app.runUntilIdle();
  await before.app.stop();
  const after = await deploy(adapter, { state: 2, marked: now }, later(before.clock.now()));
  return { adapter, ...after };
};

const later = (now: Date): Date => new Date(now.getTime() + 60 * 1000);

type Deployed = Awaited<ReturnType<typeof unreadable>>;

const steps = [
  [
    "an event",
    async ({ app }: Deployed) => {
      await app.commands.payOrder?.({ orderId: "o-1" });
      await app.runUntilIdle();
    },
  ],
  [
    "a deadline",
    async ({ app, clock }: Deployed) => {
      clock.advance(HOUR_MS);
      await app.runUntilIdle();
    },
  ],
] as const;

const lettersOf = async (adapter: Adapter): Promise<readonly StoredDeadLetter[]> =>
  (await adapter.createStorage()).deadLetterStore.list({ kind: "process" });

describe("the letter of a step on a process state its upcast cannot read", () => {
  describe.each(steps)("of %s", (_step, fail) => {
    it("on a state that marked a personal field and the person is sealed under the person it was stored naming, out of their export until code that reads it runs, and erased by their forgetting", async () => {
      const deployed = await unreadable("both");
      await fail(deployed);
      const { adapter, app, clock } = deployed;

      const [letter] = await lettersOf(adapter);
      expect(letter).toMatchObject({
        person: "c-1",
        errorMessage: { $personal: { person: "c-1" } },
      });
      expect(JSON.stringify(letter)).not.toContain(EMAIL);
      expect((await app.deadLetters.get(letter?.id ?? ""))?.errorMessage).toBe(UNREAD);
      // Nothing else reads the state in a shape not its own: their export refuses it.
      await expect(app.exportPersonalData("c-1")).rejects.toThrow(UNREAD);
      await app.stop();

      const fixed = await deploy(adapter, { state: 2, marked: "both", reads: true }, clock.now());
      expect(
        (await fixed.app.exportPersonalData("c-1", { includeWithheld: true })).deadLetters,
      ).toEqual([expect.objectContaining({ id: letter?.id, errorMessage: UNREAD })]);
      await fixed.app.forget("c-1");
      expect((await fixed.app.deadLetters.get(letter?.id ?? ""))?.errorMessage).toBeNull();
    });

    // The person holds no key, nothing of theirs having been sealed: the text is sealed for good,
    // as for a state it can read that names them and holds nothing personal.
    it("on a state that marked the person alone is sealed under that person, never in the clear", async () => {
      const deployed = await unreadable("person");
      await fail(deployed);

      const [letter] = await lettersOf(deployed.adapter);
      expect(letter).toMatchObject({
        person: "c-1",
        errorMessage: { $personal: { person: "c-1" } },
      });
      expect(JSON.stringify(letter)).not.toContain(EMAIL);
    });

    it("seals its text for good, never in the clear, under the instance, when the state was stored naming nobody and this code marks it personal", async () => {
      const deployed = await unreadable("none", "both");
      await fail(deployed);

      const [letter] = await lettersOf(deployed.adapter);
      expect(letter).toMatchObject({
        person: "o-1",
        errorMessage: { $personal: { person: "o-1" } },
      });
      expect(JSON.stringify(letter)).not.toContain(EMAIL);
      expect((await deployed.app.deadLetters.get(letter?.id ?? ""))?.errorMessage).toBeNull();
    });

    it("keeps its text in the clear when neither the state as stored nor this code marks anything personal", async () => {
      const deployed = await unreadable("none");
      await fail(deployed);

      expect(await lettersOf(deployed.adapter)).toMatchObject([
        { person: null, errorMessage: UNREAD },
      ]);
    });
  });
});
