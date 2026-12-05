import type { StoredEvent } from "../contracts/event.ts";
import type { AggregatesRuntime } from "../kernel/aggregate/runtime.ts";
import { fieldCategory, type PersonalMarks, personNamedBy } from "../kernel/personal-data/marks.ts";
import { isRecord } from "../kernel/shared/merge-fields.ts";
import type { SeededEvent } from "./seed.ts";

export interface MarksOfSeedFunction {
  (seeded: SeededEvent): PersonalMarks | null;
}

export const marksOfSeed: MarksOfSeedFunction = (seeded) =>
  seeded.marks === undefined || seeded.marks === null
    ? null
    : {
        person: seeded.marks.person ?? null,
        fields: seeded.marks.fields,
        categories: seeded.marks.categories ?? {},
      };

export interface PersonOfSeedFunction {
  (seeded: SeededEvent): string | null;
}

// Whom the marks name, as an append names them; `null` without marks, or with a person field that
// holds no id, which the checks refuse.
export const personOfSeed: PersonOfSeedFunction = (seeded) => {
  const marks = marksOfSeed(seeded);
  if (marks === null) return null;
  if (marks.person === null) return seeded.aggregateId;
  return isRecord(seeded.payload) ? personNamedBy(seeded.payload[marks.person]) : null;
};

export interface SeedProblemsArgs {
  readonly events: readonly SeededEvent[];
  readonly aggregates: AggregatesRuntime;
}

export interface SeedProblemsFunction {
  (args: SeedProblemsArgs): readonly string[];
}

const labelOf = (seeded: SeededEvent, index: number): string =>
  `seed-${index + 1} (${seeded.aggregateType}.${seeded.type} of ${seeded.aggregateType}:${seeded.aggregateId})`;

// What no version could have stored: each is refused before anything is written.
const problemsOf = (seeded: SeededEvent, aggregates: AggregatesRuntime): readonly string[] => {
  const problems: string[] = [];
  if (aggregates.byName[seeded.aggregateType] === undefined) {
    problems.push(
      `names the aggregate "${seeded.aggregateType}", which the registry does not have`,
    );
  }
  const { schemaVersion } = seeded;
  if (schemaVersion !== undefined && !(Number.isInteger(schemaVersion) && schemaVersion >= 1)) {
    problems.push(`has the schema version ${schemaVersion}, which is no positive integer`);
  }
  const marks = marksOfSeed(seeded);
  if (marks === null) {
    if (seeded.person !== undefined) {
      problems.push(
        `names the person "${seeded.person}" without marks: an event names whom its marks name`,
      );
    }
    return problems;
  }
  if (!isRecord(seeded.payload)) {
    return [...problems, "has marks, but its payload is no object, whose fields they could mark"];
  }
  const seen = new Set<string>();
  for (const field of marks.fields) {
    if (seen.has(field)) problems.push(`marks "${field}" personal twice`);
    seen.add(field);
    if (field === marks.person) problems.push(`marks "${field}" both person and personal`);
    const category = fieldCategory(marks, field);
    if (!aggregates.categories.has(category)) {
      problems.push(
        `seals "${field}" in the category "${category}", which bounda.personal-data.ts neither declares nor retires`,
      );
    }
  }
  for (const field of Object.keys(marks.categories)) {
    if (!seen.has(field)) problems.push(`gives "${field}" a category, but does not mark it`);
  }
  const person = personOfSeed(seeded);
  if (person === null) {
    problems.push(`names no person in "${marks.person}"`);
  } else if (seeded.person !== undefined && seeded.person !== person) {
    problems.push(`names the person "${seeded.person}", but its marks name "${person}"`);
  }
  return problems;
};

export const seedProblems: SeedProblemsFunction = ({ events, aggregates }) =>
  events.flatMap((seeded, index) =>
    problemsOf(seeded, aggregates).map((problem) => `${labelOf(seeded, index)} ${problem}`),
  );

export interface StoredSeedsProblemArgs {
  /**
   * The seeds an earlier boot wrote, in the order it wrote them.
   */
  readonly stored: readonly StoredEvent[];
  readonly events: readonly SeededEvent[];
}

export interface StoredSeedsProblemFunction {
  (args: StoredSeedsProblemArgs): string | null;
}

const AGAIN = "a boot over a store it seeded gives the same events, or none";

const storedLabel = (event: StoredEvent): string =>
  `${event.id} (${event.aggregateType}.${event.type} of ${event.aggregateType}:${event.aggregateId} at ${event.timestamp})`;

// What the runtime may rewrite since, the payload, its schema version and the person, is not
// compared, nor a timestamp the seed left to the clock.
export const storedSeedsProblem: StoredSeedsProblemFunction = ({ stored, events }) => {
  if (stored.length !== events.length) {
    return `The store holds ${stored.length} seeded events from an earlier boot, and this one gives ${events.length}: ${AGAIN}`;
  }
  for (const [index, seeded] of events.entries()) {
    const held = stored[index] as StoredEvent;
    const same =
      held.id === `seed-${index + 1}` &&
      held.aggregateType === seeded.aggregateType &&
      held.aggregateId === seeded.aggregateId &&
      held.type === seeded.type &&
      (seeded.timestamp === undefined || held.timestamp === seeded.timestamp.toISOString());
    if (!same) {
      return `The store holds ${storedLabel(held)} from an earlier boot, where this one gives ${labelOf(seeded, index)}: ${AGAIN}`;
    }
  }
  return null;
};
