import type { StoredEvent } from "../../contracts/event.ts";
import {
  PERSONAL_DATA_FORGOTTEN_EVENT,
  type PersonalDataForgottenPayload,
} from "../../modules/bounda-events.ts";
import { isRecord } from "../shared/merge-fields.ts";

// A `PersonalDataForgotten` of a person, as their stream `bounda:<personId>` holds it.
export interface Forgetting {
  readonly position: number;
  readonly timestamp: string;
  // `null` for one recorded before categories, which forgot every category.
  readonly payload: PersonalDataForgottenPayload | null;
}

export interface ForgettingsAmongFunction {
  (events: readonly StoredEvent[]): readonly Forgetting[];
}

// The forgettings among a person's own events, in the order given.
export const forgettingsAmong: ForgettingsAmongFunction = (events) =>
  events
    .filter((event) => event.type === PERSONAL_DATA_FORGOTTEN_EVENT)
    .map((event) => ({
      position: event.position,
      timestamp: event.timestamp,
      payload: isRecord(event.payload)
        ? (event.payload as unknown as PersonalDataForgottenPayload)
        : null,
    }));

export interface CoverOfFunction {
  (forgetting: Forgetting, category: string): "forgot" | "retained" | null;
}

// What a forgetting did to a category: forgot it, kept it, or nothing. An end of what an earlier
// one kept forgets only what that one kept, which the retention ends again on its own.
export const coverOf: CoverOfFunction = (forgetting, category) => {
  const { payload } = forgetting;
  if (payload === null || !Array.isArray(payload.categories)) return "forgot";
  const retained: readonly string[] = payload.retained;
  const forgot: readonly string[] = payload.categories;
  if (retained.includes(category)) return "retained";
  // A forgetting as a whole forgot every category it did not keep, one declared since included.
  return payload.whole !== false || forgot.includes(category) ? "forgot" : null;
};

export interface FirstCoveringFunction {
  (
    forgettings: readonly Forgetting[],
    category: string,
    position: number,
  ): { readonly forgetting: Forgetting; readonly cover: "forgot" | "retained" } | null;
}

// The first of a person's forgettings after `position` to forget or keep the category, and which:
// it found what an event there holds as the event left it. A later one found what this one left.
export const firstCovering: FirstCoveringFunction = (forgettings, category, position) => {
  for (const forgetting of forgettings) {
    const cover = forgetting.position > position ? coverOf(forgetting, category) : null;
    if (cover !== null) return { forgetting, cover };
  }
  return null;
};

export interface KeptKey<Key> {
  readonly key: Key;
  readonly retainedSince: string;
  // Its fingerprint and those of the keys a reseal replaced by it.
  readonly names: readonly string[];
}

export interface KeptUnderArgs<Key> {
  // The person's, oldest first.
  readonly forgettings: readonly Forgetting[];
  // The one that kept the category.
  readonly by: Forgetting;
  // What the person still holds kept of the category.
  readonly kept: readonly KeptKey<Key>[];
}

export interface KeptUnderFunction {
  <Key>(args: KeptUnderArgs<Key>): Key | null;
}

// The key a forgetting left the category kept under, `null` once it is gone: the one it names, or
// when it found none in force to keep, the one an earlier forgetting names, which it left standing.
// Never by when each was kept: a forgetting is dated when it was asked for, before it keeps a key,
// and days before when a restore commits it again. A key no forgetting names was kept by one
// recorded before they named any, so before all that do.
export const keptUnder: KeptUnderFunction = ({ forgettings, by, kept }) => {
  const candidates = kept
    .map((one) => ({
      ...one,
      position:
        forgettings.find(({ payload }) =>
          payload?.fingerprints?.some((fingerprint) => one.names.includes(fingerprint)),
        )?.position ?? 0,
    }))
    .filter(({ position }) => position <= by.position);
  const [first, ...rest] = candidates;
  if (first === undefined) return null;
  return rest.reduce(
    (last, one) =>
      one.position > last.position ||
      (one.position === last.position && one.retainedSince >= last.retainedSince)
        ? one
        : last,
    first,
  ).key;
};
