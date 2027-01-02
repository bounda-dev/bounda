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
    readonly ledger: () => Promise<{ readonly reconciled: boolean }>;
    readonly frozen: () => Promise<string | null>;
  } | null;
  readonly logger: Logger;
  readonly aggregates: Pick<AggregatesRuntime, "byName">;
}

export interface Lag {
  getLag(): Promise<AppLag>;
  // What the dispatcher reads, each subscriber under the name it is handed out by.
  standings(): Promise<DispatcherStandings>;
  // What this instance knows of its own, beside what the dispatcher reads.
  known(): Promise<Pick<AppLag, "waitingDeadlines" | "forgetLedger">>;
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
  // A ledger that cannot be read is one not known to be reconciled with.
  const reconciled = async (own: ForgetLedgerReconciliation): Promise<boolean> =>
    standing === null
      ? own.reconciled()
      : standing.ledger().then(
          (ledger) => ledger.reconciled,
          () => false,
        );
  const known: Lag["known"] = async () => ({
    waitingDeadlines: worker.waitingDeadlines(),
    forgetLedger:
      reconciliation === undefined ? null : { reconciled: await reconciled(reconciliation) },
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
    const [current, own, personalDataBackfill] = await Promise.all([
      standings(),
      known(),
      backfilled(),
    ]);
    const frozen = standing === null ? fences.frozen() : (await standing.frozen()) !== null;
    return { ...current, ...own, personalDataBackfill, frozen };
  };
  return { getLag, standings, known, unobserve: () => lag.removeCallback(observeLag) };
};
