import { leavesIn, MIN_SUBSTRING_LENGTH, needlesOf } from "../shared/value-search.ts";

// Under this length a text says too little to tell whose it is: a month, or a letter.
const MIN_LENGTH = 3;

export interface HeldValues {
  // Those of a person's values an export holds back.
  add(values: readonly unknown[]): void;
  // Whether what a field holds is one of them, or has it in it.
  quotedBy(value: unknown): boolean;
}

export interface CreateHeldValuesFunction {
  (personId: string): HeldValues;
}

// A value held back whole is looked for inside others too. One part of it, or one too short for
// that not to be a coincidence, only where it is all another says: a card's country is no reason to
// hold back an address.
export const createHeldValues: CreateHeldValuesFunction = (personId) => {
  const within = new Set<string>();
  const whole = new Set<string>();
  return {
    add: (values) => {
      for (const value of values) {
        const single = typeof value !== "object";
        for (const { lower } of needlesOf({ values: [value], personId })) {
          if (single && lower.length >= MIN_SUBSTRING_LENGTH) within.add(lower);
          else if (lower.length >= MIN_LENGTH) whole.add(lower);
        }
      }
    },
    quotedBy: (value) =>
      within.size + whole.size > 0 &&
      leavesIn(value).some(
        ({ lower }) => whole.has(lower) || [...within].some((held) => lower.includes(held)),
      ),
  };
};
