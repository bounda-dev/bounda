import type { ObservableResult } from "@opentelemetry/api";
import type { Logger } from "../../contracts/logger.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import type { AppLag } from "../app.ts";
import type { Dispatcher, DispatcherStandings } from "../dispatch/dispatcher.ts";
import type { PersonalDataBackfill } from "../personal-data/backfill.ts";
import type { ForgetLedgerReconciliation } from "../personal-data/reconciliation.ts";
import type { ScheduledCommandWorker } from "../scheduler/worker.ts";
import { subscriberNamed } from "../snapshot/subscriber.ts";
import { ATTRIBUTES, METRICS, meter } from "../telemetry.ts";
import type { FenceWatch } from "../tenant-fences.ts";

export interface CreateLagArgs {
  readonly dispatcher: Pick<Dispatcher, "standings">;
  readonly worker: Pick<ScheduledCommandWorker, "waitingDeadlines">;
  readonly reconciliation: ForgetLedgerReconciliation | undefined;
  readonly backfill: PersonalDataBackfill | undefined;
  readonly fences: Pick<FenceWatch, "frozen">;
  // Of an app that only reads, which reconciles nothing and watches no fence: what the stores say.
  readonly standing: {
    readonly reconciled: () => Promise<boolean>;
    readonly frozen: () => Promise<boolean>;
  } | null;
  readonly logger: Logger;
  readonly aggregates: Pick<AggregatesRuntime, "byName">;
}

export interface Lag {
  getLag(): Promise<AppLag>;
  // What the dispatcher reads, each subscriber under the name it is handed out by.
  standings(): Promise<DispatcherStandings>;
  // What this instance knows of its own, beside what the dispatcher reads.
  known(): Pick<AppLag, "waitingDeadlines" | "forgetLedger">;
  unobserve(): void;
}

export interface CreateLagFunction {
  (args: CreateLagArgs): Lag;
}

export const createLag: CreateLagFunction = ({
  dispatcher,
  worker,
  reconciliation,
  backfill,
  fences,
  standing,
  logger,
  aggregates,
}) => {
  const standings = async (): Promise<DispatcherStandings> => {
    const current = await dispatcher.standings();
    return {
      ...current,
      subscribers: current.subscribers.map((each) => ({
        ...each,
        subscriber: subscriberNamed(aggregates, each.subscriber, "name"),
      })),
    };
  };
  const lag = meter().createObservableGauge(METRICS.lag, {
    description: "Events each subscriber is behind the head of the stream",
    unit: "{event}",
  });
  const observeLag = async (observer: ObservableResult): Promise<void> => {
    // A subscriber whose checkpoint cannot be read is logged and left out, not the others.
    const current = await standings();
    for (const subscriber of current.subscribers) {
      if ("unreadable" in subscriber) continue;
      observer.observe(subscriber.lag, { [ATTRIBUTES.subscriber]: subscriber.subscriber });
    }
  };
  lag.addCallback(observeLag);
  // What this instance knows of its own, beside what the dispatcher reads.
  const known = (): Pick<AppLag, "waitingDeadlines" | "forgetLedger"> => ({
    waitingDeadlines: worker.waitingDeadlines(),
    forgetLedger: reconciliation === undefined ? null : { reconciled: reconciliation.reconciled() },
  });
  const backfilled = async (): Promise<AppLag["personalDataBackfill"]> => {
    if (backfill === undefined) return null;
    try {
      return await backfill.status();
    } catch (error) {
      logger.error("the personal data backfill could not be read", { error });
      return { unreadable: true };
    }
  };
  const getLag = async (): Promise<AppLag> => {
    const [current, personalDataBackfill] = await Promise.all([standings(), backfilled()]);
    const lag = { ...current, ...known(), personalDataBackfill };
    if (standing === null) return { ...lag, frozen: fences.frozen() };
    const reconciled =
      lag.forgetLedger !== null && (await standing.reconciled().catch(() => false));
    return {
      ...lag,
      forgetLedger: lag.forgetLedger === null ? null : { reconciled },
      frozen: await standing.frozen(),
    };
  };
  return { getLag, standings, known, unobserve: () => lag.removeCallback(observeLag) };
};
