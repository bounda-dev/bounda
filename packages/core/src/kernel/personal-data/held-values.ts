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

// A document held as JSON text, with its parts beside the text: a copy may take either.
const opened = (value: unknown): unknown => {
  if (typeof value === "string") {
    const parsed = parsedJson(value);
    return parsed === undefined ? value : [value, opened(parsed)];
  }
  if (Array.isArray(value)) return value.map(opened);
  if (typeof value !== "object" || value === null || value instanceof Date) return value;
  return Object.values(value).map(opened);
};

// A value, and each part of one that has several, is looked for inside others too, but for one too
// short for that not to be a coincidence, which counts only where it is all another says.
export const createHeldValues: CreateHeldValuesFunction = (personId) => {
  const within = new Set<string>();
  const whole = new Set<string>();
  return {
    add: (values) => {
      for (const { lower } of needlesOf({ values: values.map(opened), personId })) {
        if (lower.length >= MIN_SUBSTRING_LENGTH) within.add(lower);
        else if (lower.length >= MIN_LENGTH) whole.add(lower);
      }
    },
    quotedBy: (value) =>
      within.size + whole.size > 0 &&
      // The texts as they are too: `leavesIn` tells of one that is JSON its parts alone.
      [...leavesIn(value), ...needlesOf({ values: [value], personId })].some(
        ({ lower }) => whole.has(lower) || [...within].some((held) => lower.includes(held)),
      ),
  };
};
