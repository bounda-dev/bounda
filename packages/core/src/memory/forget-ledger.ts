import type { Placement } from "../adapter/adapter-definition.ts";
import { codePointOrder } from "../adapter/sql/order.ts";
import {
  byForgetLedgerOrder,
  byLanding,
  type ForgetLedger,
  type ForgetLedgerMark,
  LANDED_PER_MS,
  type LandedForgetLedgerEntry,
} from "../adapter/storage/forget-ledger.ts";
import type { ForgetLedgerDefinition } from "../kernel/personal-data/forget-ledger.ts";
import { createMemoryTenantFence, type MemoryTenantFence } from "./tenant-fence.ts";

export interface MemoryForgetLedgers {
  ledgerOf(tenant: string): ForgetLedger;
  /**
   * Every tenant's entries, each with its tenant.
   */
  rows(): readonly Readonly<Record<string, unknown>>[];
}

// Highest first, each value's earliest time first, as a ledger hands its marks out.
const byMarkValue = (a: ForgetLedgerMark, b: ForgetLedgerMark): number =>
  b.value - a.value || codePointOrder(a.raisedAt, b.raisedAt);

export interface CreateMemoryForgetLedgersArgs {
  // In milliseconds.
  readonly now?: () => number;
}

export interface CreateMemoryForgetLedgersFunction {
  (args?: CreateMemoryForgetLedgersArgs): MemoryForgetLedgers;
}

/**
 * Every tenant's entries, by event id, kept as long as the adapter that holds them.
 */
export const createMemoryForgetLedgers: CreateMemoryForgetLedgersFunction = ({
  now = Date.now,
} = {}) => {
  const byTenant = new Map<string, Map<string, LandedForgetLedgerEntry>>();
  // Every value raised under each tenant's mark, highest first, each value's earliest time first.
  const marks = new Map<string, ForgetLedgerMark[]>();
  // The last landing each tenant's ledger gave, kept past a prune or a clear.
  const landings = new Map<string, number>();
  const fences = new Map<string, MemoryTenantFence>();
  return {
    rows: () =>
      [...byTenant.entries()].flatMap(([tenant, entries]) =>
        [...entries.values()].map((entry) => ({ tenant, ...entry })),
      ),
    ledgerOf: (tenant) => {
      const entries = byTenant.get(tenant) ?? new Map<string, LandedForgetLedgerEntry>();
      byTenant.set(tenant, entries);
      const fence = fences.get(tenant) ?? createMemoryTenantFence();
      fences.set(tenant, fence);
      return {
        append: (appended, { landedAfter = 0 } = {}) =>
          fence.write(async () => {
            const land = (): number => {
              const landed = Math.max(
                (landings.get(tenant) ?? 0) + 1,
                landedAfter + 1,
                now() * LANDED_PER_MS,
              );
              landings.set(tenant, landed);
              return landed;
            };
            for (const entry of appended) {
              const kept = entries.get(entry.eventId);
              if (kept === undefined) entries.set(entry.eventId, { ...entry, landed: land() });
              else if (entry.committed !== false && kept.committed === false) {
                const { committed: _, ...committed } = kept;
                entries.set(entry.eventId, {
                  ...committed,
                  ...(entry.restriction === undefined ? {} : { restriction: entry.restriction }),
                  ...(entry.outcome === undefined ? {} : { outcome: entry.outcome }),
                  landed: land(),
                });
              }
            }
          }),
        read: async ({ after, personId, limit }) =>
          [...entries.values()]
            .filter(
              (entry) =>
                (personId === undefined || entry.personId === personId) &&
                (after === undefined || byForgetLedgerOrder(entry, after) > 0),
            )
            .sort(byForgetLedgerOrder)
            .slice(0, limit)
            .map(({ landed: _, ...entry }) => entry),
        readLanded: async ({ after, limit }) =>
          [...entries.values()]
            .filter((entry) => after === undefined || byLanding(entry, after) > 0)
            .sort(byLanding)
            .slice(0, limit)
            .map((entry) => ({ ...entry })),
        prune: async ({ before }) => {
          let removed = 0;
          for (const [eventId, entry] of entries) {
            if (entry.forgottenAt >= before) continue;
            entries.delete(eventId);
            removed += 1;
          }
          return removed;
        },
        tenants: async () =>
          [...byTenant]
            .filter(([, held]) => held.size > 0)
            .map(([held]) => held)
            .sort(codePointOrder),
        readMark: async (name) =>
          (marks.get(`${tenant}\u0000${name}`) ?? []).map((mark) => ({ ...mark })),
        raiseMark: (name, raised) =>
          fence.write(async () => {
            const mark = `${tenant}\u0000${name}`;
            const held = marks.get(mark) ?? [];
            const same = held.find(
              ({ value, raisedAt }) => value === raised.value && raisedAt === raised.raisedAt,
            );
            if (same !== undefined) {
              if (same.ended === raised.ended && same.endedOwn === raised.endedOwn) return;
              const { value, raisedAt } = same;
              marks.set(
                mark,
                held.map((one) => (one === same ? { value, raisedAt } : one)),
              );
              return;
            }
            marks.set(mark, [...held, { ...raised }].sort(byMarkValue));
          }),
        pruneMarks: async (name, before) => {
          const mark = `${tenant}\u0000${name}`;
          const held = marks.get(mark) ?? [];
          const [highest] = held.filter(({ raisedAt }) => raisedAt < before);
          marks.set(
            mark,
            held.filter((kept) => kept === highest || kept.raisedAt >= before),
          );
        },
        clear: async () => {
          entries.clear();
          for (const mark of marks.keys()) {
            if (mark.startsWith(`${tenant}\u0000`)) marks.delete(mark);
          }
          return true;
        },
        fence: fence.store,
      };
    },
  };
};

export interface DefineMemoryForgetLedgerFunction {
  (ledgers: MemoryForgetLedgers, placement: Placement): ForgetLedgerDefinition;
}

// Every tenant's ledger in `ledgers`, kept where a database that outlives no process says it is:
// the ledger such an adapter brings, as no backup of it can come back.
export const defineMemoryForgetLedger: DefineMemoryForgetLedgerFunction = (ledgers, placement) => ({
  kind: "bounda-forget-ledger",
  create: async ({ tenant }) => ({ ...ledgers.ledgerOf(tenant), storeId: ledgers }),
  ...placement,
});
