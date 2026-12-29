import type {
  CommandPayloadArgs,
  HostRejection,
  OnHostRejectionArgs,
  Registry,
} from "@bounda-dev/core";

/**
 * What the host log recorded.
 */
export const rejections: HostRejection[] = [];

export const registry = {
  aggregates: {
    counter: {
      events: { incremented: { begin: () => ({ counted: true }) } },
      commands: {
        increment: {
          module: {
            payload: ({ z, notPersonal }: CommandPayloadArgs) =>
              z.object({ counterId: notPersonal(z.string()) }),
            handler: ({ events }: { events: { incremented: () => unknown } }) => [
              events.incremented(),
            ],
          },
        },
      },
      policies: {},
      processes: {},
      literals: {},
    },
  },
  readModels: {},
  audit: {
    onPersonalDataAccess: () => undefined,
    onHostRejection: ({ rejection }: OnHostRejectionArgs) => {
      rejections.push(rejection);
    },
  },
} as const satisfies Registry;
