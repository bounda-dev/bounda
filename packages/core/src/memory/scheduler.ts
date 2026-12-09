import { v4 as randomUUID } from "uuid";
import { byExecuteAt } from "../adapter/sql/scheduling.ts";
import { pageByKey } from "../adapter/storage/person-page.ts";
import { namesPerson } from "../adapter/storage/personal-key-store.ts";
import type {
  ClaimedCommand,
  ScheduledClaim,
  ScheduledCommand,
  Scheduler,
} from "../adapter/storage/scheduler.ts";
import { ScheduledClaimLostError } from "../contracts/errors.ts";
import { createStoreEntries, type WithEntries } from "./entries.ts";
import { jsonCopy, toJson } from "./json-copy.ts";

export interface CreateKeptSchedulerFunction {
  (): WithEntries<Scheduler, string>;
}

interface Entry extends ScheduledCommand {
  readonly revision: number;
  readonly claimedAt: string | null;
  readonly claimId: string | null;
  readonly lastError?: string;
}

const toScheduled = ({
  dedupeKey,
  command,
  executeAt,
  scheduledAt,
  schemaVersion,
  context,
  attempts,
  persons,
}: Entry): ScheduledCommand => ({
  dedupeKey,
  command: {
    type: command.type,
    aggregateId: command.aggregateId,
    payload: jsonCopy(command.payload),
  },
  executeAt,
  ...(scheduledAt === undefined ? {} : { scheduledAt }),
  schemaVersion,
  context: jsonCopy(context),
  attempts,
  ...(persons === undefined ? {} : { persons: jsonCopy(persons) }),
});

const sameCommand = (a: ScheduledCommand, b: ScheduledCommand): boolean =>
  JSON.stringify(a.command) === JSON.stringify(b.command) &&
  a.schemaVersion === b.schemaVersion &&
  JSON.stringify(a.context) === JSON.stringify(b.context) &&
  JSON.stringify(a.persons ?? []) === JSON.stringify(b.persons ?? []);

export const createKeptScheduler: CreateKeptSchedulerFunction = () => {
  const entries = new Map<string, Entry>();

  const heldBy = (claim: ScheduledClaim): Entry => {
    const entry = entries.get(claim.dedupeKey);
    if (entry?.claimId !== claim.claimId) throw new ScheduledClaimLostError(claim.dedupeKey);
    return entry;
  };

  const release = (entry: Entry): void => {
    entries.set(entry.dedupeKey, { ...entry, claimedAt: null, claimId: null });
  };

  const store: Scheduler = {
    schedule: async ({
      dedupeKey,
      command,
      executeAt,
      scheduledAt,
      schemaVersion = 1,
      context,
      keepTimingOfSameCommand,
      persons = [],
    }) => {
      const scheduled: ScheduledCommand = {
        dedupeKey,
        command: {
          type: command.type,
          aggregateId: command.aggregateId,
          payload: jsonCopy(command.payload),
        },
        executeAt: executeAt.toISOString(),
        scheduledAt: scheduledAt.toISOString(),
        schemaVersion,
        context: jsonCopy(context),
        attempts: 0,
        ...(persons.length === 0 ? {} : { persons: jsonCopy(persons) }),
      };
      const existing = entries.get(dedupeKey);
      if (
        existing !== undefined &&
        sameCommand(existing, scheduled) &&
        (keepTimingOfSameCommand === true || existing.executeAt === scheduled.executeAt)
      ) {
        return;
      }
      entries.set(dedupeKey, {
        ...scheduled,
        revision: existing === undefined ? 0 : existing.revision + 1,
        claimedAt: existing?.claimedAt ?? null,
        claimId: existing?.claimId ?? null,
      });
    },
    cancel: async (dedupeKey) => {
      entries.delete(dedupeKey);
    },
    claimDue: async ({ now, limit, leaseMs }) => {
      const nowMs = now.getTime();
      const due = [...entries.values()]
        .filter((entry) => new Date(entry.executeAt).getTime() <= nowMs)
        .filter(
          (entry) =>
            entry.claimedAt === null || nowMs - new Date(entry.claimedAt).getTime() > leaseMs,
        )
        .sort(byExecuteAt)
        .slice(0, limit);
      return due.map((entry): ClaimedCommand => {
        const claimId = randomUUID();
        const claimed: Entry = {
          ...entry,
          claimedAt: now.toISOString(),
          claimId,
          attempts: entry.claimedAt === null ? entry.attempts : entry.attempts + 1,
        };
        entries.set(entry.dedupeKey, claimed);
        return { ...toScheduled(claimed), revision: claimed.revision, claimId };
      });
    },
    nextDueAt: async ({ leaseMs }) => {
      const times = [...entries.values()].map((entry) =>
        entry.claimedAt === null
          ? new Date(entry.executeAt).getTime()
          : new Date(entry.claimedAt).getTime() + leaseMs + 1,
      );
      return times.length === 0 ? null : new Date(Math.min(...times));
    },
    complete: async (claim) => {
      const entry = heldBy(claim);
      if (entry.revision === claim.revision) entries.delete(claim.dedupeKey);
      else release(entry);
    },
    fail: async ({ claim, error, retryAt }) => {
      const entry = heldBy(claim);
      if (entry.revision !== claim.revision) {
        release(entry);
        return;
      }
      if (retryAt === undefined) {
        entries.delete(claim.dedupeKey);
        return;
      }
      entries.set(claim.dedupeKey, {
        ...entry,
        executeAt: retryAt.toISOString(),
        attempts: entry.attempts + 1,
        claimedAt: null,
        claimId: null,
        lastError: error,
      });
    },
    defer: async ({ claim, executeAt }) => {
      const entry = heldBy(claim);
      release(
        entry.revision === claim.revision
          ? { ...entry, executeAt: executeAt.toISOString() }
          : entry,
      );
    },
    renew: async ({ claim, now }) => {
      entries.set(claim.dedupeKey, { ...heldBy(claim), claimedAt: now.toISOString() });
    },
    reseal: async ({ dedupeKey, from, payload, persons, schemaVersion }) => {
      const entry = entries.get(dedupeKey);
      if (entry === undefined || toJson(entry.command.payload) !== toJson(from)) return;
      if (schemaVersion !== undefined && entry.schemaVersion !== schemaVersion.from) return;
      const { persons: _persons, ...rest } = entry;
      entries.set(dedupeKey, {
        ...rest,
        command: { ...entry.command, payload: jsonCopy(payload) },
        ...(schemaVersion === undefined ? {} : { schemaVersion: schemaVersion.to }),
        ...(persons.length === 0 ? {} : { persons: jsonCopy(persons) }),
      });
    },
    list: async ({ limit, offset = 0 } = {}) =>
      [...entries.values()]
        .sort(byExecuteAt)
        .slice(offset, limit === undefined ? undefined : offset + limit)
        .map(toScheduled),
    get: async (dedupeKey) => {
      const entry = entries.get(dedupeKey);
      return entry === undefined ? null : toScheduled(entry);
    },
    listByPerson: async ({ person, ...page }) =>
      pageByKey(
        [...entries.values()].filter((entry) => namesPerson(entry, person)),
        ({ dedupeKey }) => dedupeKey,
        page,
      ).map(toScheduled),
    scan: async (page) =>
      pageByKey([...entries.values()], ({ dedupeKey }) => dedupeKey, page).map(toScheduled),
    forget: async (person, keep) => {
      const named = [...entries.values()]
        .filter((entry) => namesPerson(entry, person, keep))
        .sort(byExecuteAt);
      for (const { dedupeKey } of named) entries.delete(dedupeKey);
      return named.map(toScheduled);
    },
  };
  return { store, entries: createStoreEntries(entries, (dedupeKey: string) => dedupeKey) };
};
