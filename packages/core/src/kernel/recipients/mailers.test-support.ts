import type { Adapter } from "../../adapter/adapter.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { type Logger, silentLogger } from "../../contracts/logger.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import { stamped } from "../../testing/stamped.ts";
import { type BoundaApp, createApp } from "../app.ts";
import { readPart } from "../test-support.ts";

export const DAY = 86_400_000;
export const START = new Date("2026-03-01T00:00:00.000Z");

const RECIPIENTS: Readonly<Record<string, object | null>> = {
  brevo: { name: "Brevo", kind: "processor", country: "FR" },
  mailchimp: { name: "Mailchimp", kind: "processor", country: "DE" },
  "mailchimp-eu": {
    name: "Mailchimp",
    kind: "processor",
    country: "DE",
    formerly: ["mailchimp"],
  },
  memory: null,
};

interface Mailer {
  readonly provider: string;
  send(args: { readonly to: string | null }): Promise<void>;
}

interface Told {
  readonly type: string;
  readonly person: string;
  // The provider of the implementation the handler was handed.
  readonly through: string;
  readonly presumed: boolean;
  readonly persons?: readonly string[];
}

// What the world outside the app saw, over every start of it.
export const outside = () => ({
  told: [] as Told[],
  built: [] as string[],
  closed: [] as string[],
  // The providers whose `create` fails.
  down: new Set<string>(),
});

export type Outside = ReturnType<typeof outside>;

const recorder =
  (world: Outside) =>
  async ({
    event,
    presumed,
    mailer,
    persons,
  }: {
    event: { type: string; aggregateId: string };
    presumed: boolean;
    mailer: Mailer;
    persons?: () => AsyncIterable<string>;
  }) => {
    const { provider } = mailer;
    const listed: string[] = [];
    if (persons !== undefined) for await (const person of persons()) listed.push(person);
    world.told.push({
      type: event.type,
      person: event.aggregateId,
      through: provider,
      presumed,
      ...(persons === undefined ? {} : { persons: listed }),
    });
  };

// A customer whose address a command hands to a mailer with the implementations named, `null` for
// an app that has no mailer yet.
export const registryWith = (
  world: Outside,
  implementations: readonly string[] | null,
): Registry => {
  const told = recorder(world);
  const mailer = {
    mailer: Object.fromEntries(
      (implementations ?? []).map((provider) => [
        provider,
        {
          recipient: RECIPIENTS[provider],
          create: () => {
            if (world.down.has(provider)) throw new Error(`${provider} has no credentials`);
            world.built.push(provider);
            return {
              provider,
              send: async () => {},
              [Symbol.asyncDispose]: async () => void world.closed.push(provider),
            };
          },
        },
      ]),
    ),
  };
  return stamped({
    personalData: {
      laws: ["gdpr"],
      automatedDecisions: {},
      categories: {
        contact: {
          basis: "consent",
          retention: "730d",
          purposes: ["Serve the person"],
          holds: ["identifiers"],
          sources: ["data-subject"],
        },
      },
    },
    aggregates: {
      customer: {
        events: {
          customerRegistered: {
            payload: ({ z, personal }: EventPayloadArgs) =>
              z.object({ email: personal(z.email(), { category: "contact" }) }),
            evolve: ({ event }: { event: { payload: object } }) => ({ ...event.payload }),
          },
          customerWelcomed: {
            payload: ({ z }: EventPayloadArgs) => z.object({}),
            evolve: ({ state }: { state: object }) => state,
          },
        },
        ...(implementations === null
          ? {}
          : {
              ports: mailer,
              recipients: {
                mailer: {
                  sendsPersonalData: { categories: ["contact"] },
                  onPersonalDataForgotten: told,
                  onProcessingRestricted: told,
                  onProcessingRestrictionLiftAnnounced: told,
                  onProcessingRestrictionLifted: told,
                  onPersonalDataRedacted: told,
                  onTenantForgotten: told,
                },
              },
            }),
        commands: {
          registerCustomer: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({ customerId: notPersonal(z.string()) }),
              handler: ({
                command,
                events,
              }: {
                command: { payload: { customerId: string } };
                events: Record<string, (payload: object) => unknown>;
              }) => [
                events.customerRegistered?.({ email: `${command.payload.customerId}@example.com` }),
              ],
            },
          },
          welcomeCustomer: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({ customerId: notPersonal(z.string()) }),
              handler: async ({
                state,
                events,
                mailer: port,
              }: {
                state: { email: string | null };
                events: Record<string, (payload: object) => unknown>;
                mailer: Mailer;
              }) => {
                await port.send({ to: state.email });
                return [events.customerWelcomed?.({})];
              },
            },
          },
        },
        policies: {},
        processes: {},
      },
    },
    readModels: {},
  } as unknown as Registry);
};

let starts = 0;

const driven = (app: BoundaApp) => {
  const commands = app.commands as unknown as Record<string, (payload: object) => Promise<unknown>>;
  return {
    app,
    register: (customerId: string) => commands.registerCustomer?.({ customerId }),
    welcome: (customerId: string) => commands.welcomeCustomer?.({ customerId }),
    statuses: async () =>
      readPart((await app.status()).recipients).map(
        ({ implementation, declared, persons, catchingUp, failedNotices }) => ({
          implementation,
          chosen: declared?.chosen ?? null,
          persons,
          catchingUp,
          failedNotices,
        }),
      ),
  };
};

export interface StartArgs {
  readonly world: Outside;
  readonly adapter: Adapter;
  // The implementation chosen, `null` for an app with no mailer.
  readonly mailer: string | null;
  readonly implementations?: readonly string[];
  readonly clock?: ReturnType<typeof createFixedClock>;
  readonly logger?: Logger;
  // What `runtime.personalData` holds: the keys and the ledger a database shares with its copies.
  readonly personalData?: object;
}

export const start = async ({
  world,
  adapter,
  mailer,
  implementations = ["brevo", "mailchimp", "memory"],
  clock = createFixedClock(START),
  logger = silentLogger,
  personalData,
}: StartArgs) => {
  starts += 1;
  return driven(
    await createApp({
      registry: registryWith(world, mailer === null ? null : implementations),
      config: {
        storage: adapter,
        ports: mailer === null ? {} : { customer: { mailer } },
        ...(personalData === undefined ? {} : { runtime: { personalData } }),
      } as never,
      clock,
      ids: createSequentialIdGenerator({ prefix: `earlier-${starts}` }),
      logger,
    }),
  );
};
