import { systemClock } from "../contracts/clock.ts";
import { uuidV7IdGenerator } from "../contracts/ids.ts";
import { silentLogger } from "../contracts/logger.ts";
import type { Registry } from "../modules/registry.ts";
import type { AppRegistry } from "../register/index.ts";
import { assembleApp, type BoundaApp, type BoundaClient, type CreateAppArgs } from "./app.ts";
import type { DeadLetters } from "./dead-letters/dead-letters.ts";
import type { SubscriberFailures } from "./dispatch/subscriber-failures.ts";

/**
 * What an app shows of itself to whoever only looks: its status, its dead letters, its events and
 * what it holds of a person. It has no command, no query and nothing that writes.
 */
export interface AppReader<R extends Registry = AppRegistry>
  extends Pick<
      BoundaClient<R>,
      | "status"
      | "getLag"
      | "events"
      | "exportPersonalData"
      | "streamPersonalData"
      | "recipientsOf"
      | "getLaws"
      | "personalDataChanges"
      | "previewPersonalDataChanges"
      | "exportTenant"
    >,
    Pick<
      BoundaApp<R>,
      "config" | "tenant" | "stop" | "captureReproduction" | "captureStoredSamples"
    > {
  readonly deadLetters: Pick<DeadLetters, "list" | "get" | "count">;
  readonly subscriberFailures: Pick<SubscriberFailures, "list">;
  /**
   * The same reader, whose reads the access log records as `actor`'s.
   */
  as(
    actor: string,
  ): Omit<
    AppReader<R>,
    "config" | "tenant" | "stop" | "captureReproduction" | "captureStoredSamples"
  >;
}

export type CreateAppReaderArgs<R extends Registry> = Omit<CreateAppArgs<R>, "witness">;

export interface CreateAppReaderFunction {
  <R extends Registry>(args: CreateAppReaderArgs<R>): Promise<AppReader<R>>;
}

/**
 * Opens the app's stores only to be read, for what looks at an app and does not run it: an
 * operator's tool, a dashboard, a check of code not deployed yet against the data it will meet.
 * It takes what `createApp` takes and starts nothing: what a start writes is left for the app to
 * write, so looking with newer code never keeps the deployed app from starting.
 *
 * Rejects as `createApp` does for code that does not read what the stores hold, and with
 * `ConfigurationError` when they hold no tables of Bounda, or older ones than this version reads.
 * On a copy restored that the app has not started on yet, what would hand out personal data
 * rejects with `RestoreUnreconciledError`. Call `stop()` when done.
 */
export const createAppReader: CreateAppReaderFunction = async <R extends Registry>({
  registry,
  config,
  logger = silentLogger,
  ids = uuidV7IdGenerator,
  clock = systemClock,
  env = {},
  tenant,
  project,
}: CreateAppReaderArgs<R>): Promise<AppReader<R>> => {
  const app = await assembleApp<R>({
    registry,
    config,
    logger,
    ids,
    clock,
    env,
    tenant,
    project,
    readOnly: true,
  });
  const readsOf = (client: BoundaClient<R> & { readonly deadLetters: DeadLetters }) => ({
    status: client.status,
    getLag: client.getLag,
    events: client.events,
    exportPersonalData: client.exportPersonalData,
    streamPersonalData: client.streamPersonalData,
    recipientsOf: client.recipientsOf,
    getLaws: client.getLaws,
    personalDataChanges: client.personalDataChanges,
    previewPersonalDataChanges: client.previewPersonalDataChanges,
    exportTenant: client.exportTenant,
    deadLetters: {
      list: client.deadLetters.list,
      get: client.deadLetters.get,
      count: client.deadLetters.count,
    },
    subscriberFailures: { list: client.subscriberFailures.list },
  });
  const readerOf = (client: BoundaClient<R> & { readonly deadLetters: DeadLetters }) => ({
    ...readsOf(client),
    as: (actor: string): ReturnType<AppReader<R>["as"]> =>
      readerOf(client.as(actor) as typeof client),
  });
  return {
    ...readerOf(app),
    config: app.config,
    tenant: app.tenant,
    stop: app.stop,
    captureReproduction: app.captureReproduction,
    captureStoredSamples: app.captureStoredSamples,
  } as AppReader<R>;
};
