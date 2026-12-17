import type { StoredEvent } from "../../contracts/event.ts";
import { isSealed } from "./crypto.ts";
import { lifecycleStateOf } from "./process-state.ts";
import type { PersonalKeyWrapping } from "./wrapped-keys.ts";

// How many keys whose data no event holds are remembered, as those of a commit refused.
export const NEW_KEYS_LIMIT = 10_000;

/**
 * The keys this instance made for persons, until an event it stored holds data sealed under them:
 * what tells the first data of a person, and so of a category, from the rest without a read.
 */
export interface NewKeys {
  /**
   * The wrapping, whose keys made are remembered.
   */
  over(wrapping: PersonalKeyWrapping): PersonalKeyWrapping;
  /**
   * Whether the events hold data sealed under a key remembered, which it then forgets.
   */
  storedIn(events: readonly StoredEvent[]): boolean;
}

export interface CreateNewKeysFunction {
  (): NewKeys;
}

const sealedUnder = (payload: unknown): readonly string[] =>
  typeof payload === "object" && payload !== null
    ? Object.values(payload).flatMap((value) => (isSealed(value) ? [value.$personal.key] : []))
    : [];

export const createNewKeys: CreateNewKeysFunction = () => {
  const made = new Set<string>();
  return {
    over: (wrapping) => ({
      ...wrapping,
      over: (keys) => {
        const over = wrapping.over(keys);
        return {
          ...over,
          create: async (person, category) => {
            const key = await over.create(person, category);
            made.add(key.fingerprint);
            if (made.size > NEW_KEYS_LIMIT) made.delete(made.values().next().value as string);
            return key;
          },
        };
      },
    }),
    storedIn: (events) => {
      if (made.size === 0) return false;
      const stored = events
        .flatMap(({ payload }) => [
          ...sealedUnder(payload),
          ...sealedUnder(lifecycleStateOf(payload)),
        ])
        .filter((fingerprint) => made.delete(fingerprint));
      return stored.length > 0;
    },
  };
};
