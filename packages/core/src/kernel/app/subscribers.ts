import type { ForgetLedger } from "../../adapter/storage/forget-ledger.ts";
import type { ErrorText, ResolvedConfig } from "../../config/types.ts";
import type { Clock } from "../../contracts/clock.ts";
import type { Logger } from "../../contracts/logger.ts";
import type { AggregateLoader } from "../aggregate/load-aggregate.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import type { DeliverArgs, Subscriber } from "../dispatch/delivery.ts";
import type { CreateDispatcherArgs } from "../dispatch/dispatcher.ts";
import type { AppStorage } from "../events/app-event-store.ts";
import { createLedgerOutbox } from "../personal-data/ledger-outbox.ts";
import { createRestrictedPersonsSubscriber } from "../personal-data/restricted-persons.ts";
import { createRetentionSubscriber } from "../personal-data/retention.ts";
import type { TestChoice } from "../ports/ports.ts";
import {
  type CreateProjectionSubscriberArgs,
  createProjectionSubscriber,
} from "../projection/runner.ts";
import type { ReadModelRuntime, ReadModelsRuntime } from "../read-model/build-read-models.ts";
import type { Serving } from "../read-model/serving.ts";
import { createSnapshotSubscriber, takesSnapshots } from "../snapshot/subscriber.ts";
import type { TracerFunction } from "../telemetry.ts";

export interface SubscribersOfArgs {
  readonly readModels: ReadModelsRuntime;
  readonly serving: Pick<Serving, "renew">;
  // The read models that keep the restricted persons of their database.
  readonly hosts: readonly Pick<ReadModelRuntime, "name" | "storage">[];
  // Whether a read model's database is not the stream's.
  readonly ownDatabase: (name: string) => boolean;
  readonly following: readonly Subscriber[];
  readonly aggregates: AggregatesRuntime;
  readonly storage: AppStorage;
  readonly sealing: CreateProjectionSubscriberArgs["sealing"];
  readonly loader: AggregateLoader;
  readonly recordsActivity: boolean;
  readonly ledger: ForgetLedger | null;
  readonly keepForMs: number | null;
  readonly test: Pick<TestChoice, "onSnapshotError"> | undefined;
  readonly config: ResolvedConfig;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly errorText: ErrorText;
  readonly tracer: TracerFunction;
}

export interface SubscribersOfFunction {
  (args: SubscribersOfArgs): CreateDispatcherArgs["subscribers"];
}

export const subscribersOf: SubscribersOfFunction = ({
  readModels,
  serving,
  hosts,
  ownDatabase,
  following,
  aggregates,
  storage,
  sealing,
  loader,
  recordsActivity,
  ledger,
  keepForMs,
  test,
  config,
  clock,
  logger,
  errorText,
  tracer: appTracer,
}) => {
  const subscribers = [
    ...Object.values(readModels.byName).map((readModel) => {
      const projection = createProjectionSubscriber({
        tracer: appTracer,
        readModel,
        sealing,
        logger,
        errorText,
        budget: { clock, maxMs: config.runtime.dispatcher.projectionBatchTimeMs },
        marked: ownDatabase(readModel.name),
        stream: storage.eventStore,
      });
      // Whatever delivers it, a read-your-writes catch-up of a web instance included.
      return {
        ...projection,
        deliver: async (args: DeliverArgs) => {
          await serving.renew();
          return projection.deliver(args);
        },
      };
    }),
    ...hosts.map((readModel) =>
      createRestrictedPersonsSubscriber({
        tracer: appTracer,
        readModel,
        logger,
        errorText,
        marked: ownDatabase(readModel.name),
      }),
    ),
    ...following,
    ...Object.values(aggregates.byName)
      .filter(takesSnapshots)
      .map((aggregate) =>
        createSnapshotSubscriber({
          aggregate,
          eventStore: storage.eventStore,
          snapshotStore: storage.snapshotStore,
          loader,
          logger,
          ...(test === undefined ? {} : { strict: { onError: test.onSnapshotError } }),
        }),
      ),
    ...(recordsActivity
      ? [createRetentionSubscriber({ persons: storage.persons, keys: storage.personalKeys })]
      : []),
    ...(ledger === null ? [] : [createLedgerOutbox({ ledger, keepForMs, clock })]),
  ];
  return subscribers;
};
