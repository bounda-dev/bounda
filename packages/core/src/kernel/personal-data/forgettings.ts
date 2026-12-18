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
