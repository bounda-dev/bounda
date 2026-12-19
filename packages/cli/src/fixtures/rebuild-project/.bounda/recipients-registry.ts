import type { CommandPayloadArgs, EventPayloadArgs, Registry } from "@bounda-dev/core";

interface Mailer {
  send(args: { readonly to: string | null }): Promise<void>;
}

const told = () => undefined;

// A subscriber whose email a policy hands a mailer, a recipient out of the EEA: a disclosure.
export const registry = {
  aggregates: {
    subscriber: {
      events: {
        subscribed: {
          payload: ({ z, personal }: EventPayloadArgs) =>
            z.object({ email: personal(z.string(), { category: "contact" as never }) }),
          begin: () => ({}),
        },
      },
      commands: {
        subscribe: {
          module: {
            payload: ({ z, notPersonal }: CommandPayloadArgs) => z.object({ subscriberId: notPersonal(z.string()), email: notPersonal(z.string()) }),
            handler: ({
              command,
              events,
            }: {
              command: { payload: { email: string } };
              events: { subscribed: (payload: { email: string }) => unknown };
            }) => [events.subscribed({ email: command.payload.email })],
          },
        },
      },
      policies: {
        welcomeOnSubscribed: {
          module: {
            handler: async ({
              event,
              mailer,
            }: {
              event: { payload: { email: string | null } };
              mailer: Mailer;
            }) => {
              await mailer.send({ to: event.payload.email });
            },
          },
        },
      },
      processes: {},
      literals: {},
      ports: {
        mailer: {
          mailchimp: {
            default: { send: async () => undefined },
            recipient: {
              name: "Mailchimp",
              kind: "processor",
              country: "US",
              safeguard: "standard-contractual-clauses",
            },
          },
        },
      },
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
    },
  },
  readModels: {},
  personalData: {
    laws: ["gdpr"],
    automatedDecisions: {},
    categories: { contact: { basis: "consent", retention: "730d", purposes: ["Welcome the person"], holds: ["identifiers"], sources: ["data-subject"] } },
  },
} as unknown as Registry;
