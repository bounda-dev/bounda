import type { LedgerRestriction } from "../../adapter/storage/forget-ledger.ts";
import type { NamedRestriction, StoredRestriction } from "../../adapter/storage/person-store.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import {
  PROCESSING_RESTRICTED_EVENT,
  PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT,
  PROCESSING_RESTRICTION_LIFTED_EVENT,
} from "../../modules/bounda-events.ts";
import type { RestrictionGround } from "../../modules/personal-data.ts";

// A lift an announcement still stands for, of one ground and one category of those it announced,
// `null` for the ground as a whole.
export interface AnnouncedLift {
  // The id of the event that announced it.
  readonly announcement: string;
  readonly ground: RestrictionGround;
  readonly category: string | null;
  readonly liftsAt: string;
  // The rows it named there that are still held: what it lifts once due.
  readonly lifts: readonly NamedRestriction[];
}

export interface RestrictionsAfter {
  readonly rows: readonly StoredRestriction[];
  readonly announced: readonly AnnouncedLift[];
}

type Change = Pick<StoredEvent, "id" | "type" | "timestamp" | "payload">;

export interface RestrictionsAfterFunction {
  (events: readonly Change[]): RestrictionsAfter;
}

export interface LiftsAnnouncedFunction {
  (events: readonly Change[], rows: readonly NamedRestriction[]): readonly AnnouncedLift[];
}

export interface NamesFunction {
  (rows: readonly NamedRestriction[]): (row: NamedRestriction) => boolean;
}

const nameOf = ({ by, ground, category }: NamedRestriction): string =>
  JSON.stringify([by, ground, category]);

// Whether a row is one of those named.
export const names: NamesFunction = (rows) => {
  const named = new Set(rows.map(nameOf));
  return (row) => named.has(nameOf(row));
};

// A change as its event says it. An event from before changes named what they found names
// nothing, which the defaults below say.
const changeOf = ({ type, payload }: Change): LedgerRestriction =>
  ({ type, payload }) as LedgerRestriction;

// The lifts announced that stand over the rows a person holds, in whatever order their changes are
// read: an announcement stands on a ground and category until a restriction of the ground names
// it, another announcement of the two takes its place, or nothing it named there is held.
export const liftsAnnounced: LiftsAnnouncedFunction = (events, rows) => {
  const held = names(rows);
  const off = new Set<string>();
  for (const event of events) {
    const change = changeOf(event);
    if (change.type === PROCESSING_RESTRICTED_EVENT) {
      const { ground, callsOff = [] } = change.payload;
      for (const announcement of callsOff) off.add(JSON.stringify([announcement, ground]));
    } else if (change.type === PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT) {
      const { grounds, categories, replaces = [] } = change.payload;
      for (const ground of grounds) {
        for (const category of categories ?? [null]) {
          for (const announcement of replaces) {
            off.add(JSON.stringify([announcement, ground, category]));
          }
        }
      }
    }
  }
  const announced: AnnouncedLift[] = [];
  for (const event of events) {
    const change = changeOf(event);
    if (change.type !== PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT) continue;
    const { grounds, categories, liftsAt, lifts = [] } = change.payload;
    for (const ground of grounds) {
      if (off.has(JSON.stringify([event.id, ground]))) continue;
      for (const category of categories ?? [null]) {
        if (off.has(JSON.stringify([event.id, ground, category]))) continue;
        const left = lifts.filter(
          (row) =>
            row.ground === ground && (category === null || row.category === category) && held(row),
        );
        if (left.length > 0) {
          announced.push({ announcement: event.id, ground, category, liftsAt, lifts: left });
        }
      }
    }
  }
  return announced;
};

export interface NamedUnmadeFunction {
  (events: readonly Change[]): readonly NamedRestriction[];
}

// The rows the announcements among `events` name that no change among them made: on a restored
// copy, those of a restriction read after the lift announced of it, which stands over them once
// the restriction is committed again.
export const namedUnmade: NamedUnmadeFunction = (events) => {
  const made = new Set(events.map(({ id }) => id));
  return events.flatMap((event) => {
    const change = changeOf(event);
    if (change.type !== PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT) return [];
    return (change.payload.lifts ?? []).filter(({ by }) => !made.has(by));
  });
};

// A person's restrictions as the changes of their stream leave them, in whatever order they are
// read: a restriction holds the rows it made until a lift names them, and the lifts announced are
// those that stand over them.
export const restrictionsAfter: RestrictionsAfterFunction = (events) => {
  const made: StoredRestriction[] = [];
  const lifted: NamedRestriction[] = [];
  for (const event of events) {
    const change = changeOf(event);
    if (change.type === PROCESSING_RESTRICTED_EVENT) {
      const { ground, categories } = change.payload;
      for (const category of categories ?? [null]) {
        made.push({ ground, category, since: event.timestamp, by: event.id });
      }
    } else if (change.type === PROCESSING_RESTRICTION_LIFTED_EVENT) {
      const { lifts = [] } = change.payload;
      lifted.push(...lifts);
    }
  }
  const gone = names(lifted);
  const rows = made.filter((row) => !gone(row));
  return { rows, announced: liftsAnnounced(events, rows) };
};

export interface ScheduledLiftsFunction {
  (announced: readonly AnnouncedLift[]): readonly AnnouncedLift[];
}

// The lift the scheduler holds of each ground and category. Several announcements stand of one
// only where none saw the others, after a reconciliation or a restore: the last of them to come
// due holds it and lifts what they all named, so the person stays restricted for as long as any
// said and no row an announcement names is left without its lift.
export const scheduledLifts: ScheduledLiftsFunction = (announced) => {
  const last = new Map<string, AnnouncedLift>();
  for (const lift of announced) {
    const key = JSON.stringify([lift.ground, lift.category]);
    const held = last.get(key);
    if (held === undefined) {
      last.set(key, lift);
      continue;
    }
    const later =
      lift.liftsAt > held.liftsAt ||
      (lift.liftsAt === held.liftsAt && lift.announcement > held.announcement);
    const named = names(held.lifts);
    last.set(key, {
      ...(later ? lift : held),
      lifts: [...held.lifts, ...lift.lifts.filter((row) => !named(row))],
    });
  }
  return [...last.values()];
};
