import type { EventPayloadArgs, FieldsArgs, Registry } from "@bounda-dev/core";

export const registry = {
  personalData: { laws: ["gdpr"], automatedDecisions: {}, categories: { contact: { basis: "consent", retention: "730d", purposes: ["Serve the person"], holds: ["identifiers"], sources: ["data-subject"] }, loyalty: { basis: "contract", retention: "2y", purposes: ["Reward the person"], holds: ["identifiers"], sources: ["data-subject"], retired: true } } },
  aggregates: {
    customer: {
      events: {
        customerRegistered: {
          payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
            z.object({
              email: personal(z.email(), { category: "contact" }),
              plan: notPersonal(z.string()),
              seats: z.int(),
            }),
          begin: () => ({}),
        },
      },
      commands: {},
      policies: {},
      processes: {},
      literals: {},
    },
  },
  readModels: {
    customers: {
      view: {
        fields: ({ f }: FieldsArgs) => ({
          customerId: f.string().primaryKey().person(),
          email: f.string().personal({ category: "contact" }),
        }),
      },
      projections: {},
      queries: {},
      literals: {},
    },
  },
} as unknown as Registry;
