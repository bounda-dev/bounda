import { leavesIn, MIN_SUBSTRING_LENGTH, needlesOf, parsedJson } from "../shared/value-search.ts";

// Under this length a value says too little to tell whose it is: a month, or a country's code.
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

// The texts a value has as they are. `leavesIn` tells of one that is JSON its parts alone, while a held
// one is looked for whole.
const textsIn = (value: unknown): readonly string[] => {
  if (typeof value === "string") return [value.toLowerCase(), ...textsIn(parsedJson(value))];
  if (typeof value !== "object" || value === null) return [];
  return Object.values(value).flatMap(textsIn);
};

// A value, and each part of one that has several, is looked for inside others too, but for one too
// short for that not to be a coincidence, which counts only where it is all another says.
export const createHeldValues: CreateHeldValuesFunction = (personId) => {
  const within = new Set<string>();
  const whole = new Set<string>();
  return {
    add: (values) => {
      for (const { lower } of needlesOf({ values, personId })) {
        if (lower.length >= MIN_SUBSTRING_LENGTH) within.add(lower);
        else if (lower.length >= MIN_LENGTH) whole.add(lower);
      }
    },
    quotedBy: (value) =>
      within.size + whole.size > 0 &&
      [...leavesIn(value).map(({ lower }) => lower), ...textsIn(value)].some(
        (text) => whole.has(text) || [...within].some((held) => text.includes(held)),
      ),
  };
};
