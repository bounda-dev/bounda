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
  // One that destroyed the key in force names the category in both while a key an earlier one kept
  // still stands: it kept nothing of what it found in force.
  if (forgot.includes(category)) return "forgot";
  if (retained.includes(category)) return "retained";
  // A forgetting as a whole forgot every category it did not keep, one declared since included.
  return payload.whole === false ? null : "forgot";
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

export interface NamedByFunction {
  (forgettings: readonly Forgetting[]): ReadonlySet<string>;
}

// The fingerprints the forgettings name. A key still kept that is among them is named by the one
// that kept it, as one that names it later destroys it. A key kept that is not was put in place of
// one that is by a reseal, was kept by a forgetting recorded before they named any, or holds what
// was kept in another category until its field moved to this one: only the names of those it replaced
// tell which.
export const namedBy: NamedByFunction = (forgettings) =>
  new Set(forgettings.flatMap(({ payload }) => payload?.fingerprints ?? []));

export interface KeptKey<Key> {
  readonly key: Key;
  readonly retainedSince: string;
  // Its fingerprint and those of the keys a reseal replaced by it.
  readonly names: readonly string[];
}

export interface KeeperOfArgs extends Omit<KeptKey<unknown>, "key"> {
  // The person's, oldest first.
  readonly forgettings: readonly Forgetting[];
  readonly category: string;
}

export interface KeeperOfFunction {
  (args: KeeperOfArgs): Forgetting | undefined;
}

// The forgetting that kept a key: the first that names it, or one it replaced.
export const keeperOf: KeeperOfFunction = ({ forgettings, category, names, retainedSince }) =>
  forgettings.find(({ payload }) =>
    payload?.fingerprints?.some((fingerprint) => names.includes(fingerprint)),
  ) ??
  forgettings.findLast(
    (one) =>
      one.payload?.fingerprints === undefined &&
      coverOf(one, category) === "retained" &&
      one.timestamp <= retainedSince,
  );

export interface KeptUnderArgs<Key> {
  // The person's, oldest first.
  readonly forgettings: readonly Forgetting[];
  readonly category: string;
  // The one that kept it.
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
// and days before when a restore commits it again. Only a key no forgetting names, kept by one
// recorded before they named any, has nothing else to go by: it is of the last such one by then.
// Where there is none, it holds what moved to the category already kept, which no forgetting found
// there: never what one left of it.
export const keptUnder: KeptUnderFunction = ({ forgettings, category, by, kept }) => {
  const candidates = kept.flatMap((one) => {
    const position = keeperOf({ ...one, forgettings, category })?.position;
    return position === undefined || position > by.position ? [] : [{ ...one, position }];
  });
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

export interface OnlyKeptArgs<Key> extends Omit<KeptUnderArgs<Key>, "kept"> {
  readonly kept: readonly Key[];
}

export interface OnlyKeptFunction {
  <Key extends { readonly key: { readonly fingerprint: string } }>(
    args: OnlyKeptArgs<Key>,
  ): Key | null;
}

// What `keptUnder` answers without the names of the keys replaced, which cost a read of the store:
// the one key kept of the category, when a forgetting names it and no later one could have kept it.
export const onlyKept: OnlyKeptFunction = ({ forgettings, category, by, kept }) => {
  const [only, ...others] = kept;
  if (only === undefined || others.length > 0) return null;
  if (!namedBy(forgettings).has(only.key.fingerprint)) return null;
  const later = forgettings.some(
    (one) => one.position > by.position && coverOf(one, category) === "retained",
  );
  return later ? null : only;
};
