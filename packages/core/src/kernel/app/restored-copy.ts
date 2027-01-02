import type { ForgetLedger, LandedForgetLedgerEntry } from "../../adapter/storage/forget-ledger.ts";
import { ledgerEntryAheadOf } from "../../adapter/storage/forget-ledger-fields.ts";
import type { Clock } from "../../contracts/clock.ts";
import { RestoreUnreconciledError } from "../../contracts/errors.ts";
import { appliedEntryOf } from "../personal-data/applied-record.ts";
import { FORGET_LEDGER_RESTORED } from "../personal-data/landing.ts";
import {
  type AppliedStorage,
  appliesNow,
  heldEntry,
  type ReconciliationRules,
} from "../personal-data/ledger-prune.ts";
import {
  FORGET_LEDGER_GRACE_MS,
  FORGET_LEDGER_PAGE,
  type ForgetLedgerReconciliationStatus,
  type FormerLedger,
  type FormerLedgersOpened,
  landedReadFrom,
} from "../personal-data/reconciliation.ts";
import { blockedIntentionOf } from "../personal-data/redaction-parts.ts";
import { waitingIntentionOf } from "../personal-data/redaction-waits.ts";
import { fromLedger } from "../personal-data/sources-to-read.ts";
import type { RestoreStand } from "../shared/restores.ts";

export interface CreateRestoredCopyArgs {
  readonly storage: AppliedStorage;
  readonly restores: RestoreStand;
  // The ledger in force, `null` for a configuration that names former stores alone.
  readonly ledger: FormerLedger | null;
  // `null` where it names none. Without one nor the other, nothing says whom a copy brought back.
  readonly formers: (() => Promise<FormerLedgersOpened>) | null;
  readonly rules: ReconciliationRules;
  readonly clock: Pick<Clock, "now">;
}

export interface RestoredCopy {
  // What the app asks before it hands out anything of a person, and after it read it: rejects while
  // the database is a copy restored whose reconciliation with the forget ledger no app has done.
  check(): Promise<void>;
  // What `status` says of it, where an app tells its own last reconciliation.
  standing(): Promise<Pick<ForgetLedgerReconciliationStatus, "reconciled" | "waiting" | "blocked">>;
}

export interface CreateRestoredCopyFunction {
  (args: CreateRestoredCopyArgs): RestoredCopy;
}

// What the next reconciliation would do of an entry: apply it, leave it for other code, or leave
// what it can never apply.
type Left = "lacking" | "waiting" | "blocked";

// Whether the database is a copy restored, for an app that only reads: it cannot reconcile, which
// writes, so it tells what a reconciliation would find.
export const createRestoredCopy: CreateRestoredCopyFunction = ({
  storage,
  restores,
  ledger,
  formers,
  rules,
  clock,
}) => {
  const { checkpointStore } = storage;
  // The redactions an app left, as the rows it keeps of each say.
  const leftByApp = async (): Promise<ReadonlyMap<string, Left>> =>
    new Map(
      (await checkpointStore.list()).flatMap(({ subscriber }): [string, Left][] => {
        const waiting = waitingIntentionOf(subscriber);
        if (waiting !== null) return [[waiting.eventId, "waiting"]];
        const blocked = blockedIntentionOf(subscriber);
        return blocked === null ? [] : [[blocked, "blocked"]];
      }),
    );
  // An intention still young is one an app may be committing now.
  const leftOf = async (
    listed: LandedForgetLedgerEntry,
    store: Pick<ForgetLedger, "read">,
    rows: ReadonlyMap<string, Left>,
  ): Promise<Left | null> => {
    const now = clock.now();
    const young = Date.parse(listed.forgottenAt) + FORGET_LEDGER_GRACE_MS > now.getTime();
    if (listed.committed === false && young) return null;
    const entry = appliedEntryOf(listed);
    if (await heldEntry(storage, entry, rules.addressOf)) return null;
    const left = rows.get(entry.eventId);
    if (left !== undefined) return left;
    const ahead =
      ledgerEntryAheadOf(entry) !== null ||
      (entry.categories ?? []).some((name) => rules.categories.ahead(name));
    if (ahead) return "waiting";
    return (await appliesNow(storage, entry, rules, now, store)) ? "lacking" : null;
  };
  async function* leftIn(
    { ledger: store, landing }: FormerLedger,
    rows: ReadonlyMap<string, Left>,
  ): AsyncGenerator<{ readonly eventId: string; readonly left: Left }> {
    const reads: Pick<ForgetLedger, "read"> = {
      read: (args) => fromLedger(() => store.read(args)),
    };
    const row = await fromLedger(() => landing.row());
    let after = landedReadFrom(row === null ? 0 : await checkpointStore.get(row));
    for (;;) {
      const page = await fromLedger(() =>
        store.readLanded({
          ...(after === undefined ? {} : { after }),
          limit: FORGET_LEDGER_PAGE,
        }),
      );
      for (const entry of page) {
        const left = await leftOf(entry, reads, rows);
        if (left !== null) yield { eventId: appliedEntryOf(entry).eventId, left };
      }
      const last = page[FORGET_LEDGER_PAGE - 1];
      if (last === undefined) return;
      after = { landed: last.landed, eventId: last.eventId };
    }
  }
  // Whether a restore is yet to be reconciled, as the database itself says.
  const restored = async (): Promise<boolean> =>
    (await checkpointStore.get(FORGET_LEDGER_RESTORED)) > 0 || !(await restores.stands());
  async function* leftInEvery(): AsyncGenerator<{ readonly eventId: string; readonly left: Left }> {
    const opened =
      formers === null
        ? []
        : await fromLedger(async () => {
            const { ledgers, failure } = await formers();
            if (failure !== null) throw failure.error;
            return ledgers;
          });
    const rows = await leftByApp();
    for (const each of ledger === null ? opened : [ledger, ...opened]) yield* leftIn(each, rows);
  }
  const refusal = () => new RestoreUnreconciledError(undefined, { reads: true });
  return {
    check: async () => {
      if (ledger === null && formers === null) return;
      if (await restored()) throw refusal();
      for await (const { left } of leftInEvery()) if (left === "lacking") throw refusal();
    },
    standing: async () => {
      if (await restored()) return { reconciled: false, waiting: null, blocked: null };
      const found: Record<Left, Set<string>> = {
        lacking: new Set(),
        waiting: new Set(),
        blocked: new Set(),
      };
      for await (const { eventId, left } of leftInEvery()) found[left].add(eventId);
      return {
        reconciled: found.lacking.size === 0,
        waiting: found.waiting.size,
        blocked: found.blocked.size,
      };
    },
  };
};
