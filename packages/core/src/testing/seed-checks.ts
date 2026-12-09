import type { StoredEvent } from "../contracts/event.ts";
import { aggregateNamed } from "../kernel/aggregate/build-aggregates.ts";
import type { AggregatesRuntime } from "../kernel/aggregate/runtime.ts";
import type { StreamNames } from "../kernel/events/stream-lineage.ts";
import { fieldCategory, type PersonalMarks, personNamedBy } from "../kernel/personal-data/marks.ts";
import {
  holdsPersonalValue,
  lifecycleStateOf,
  statePersonOf,
} from "../kernel/personal-data/process-state.ts";
import {
  PROCESS_EVENTS,
  PROCESS_STATE_TYPES,
  processOfStream,
} from "../kernel/process/lifecycle.ts";
import { isRecord } from "../kernel/shared/merge-fields.ts";
import { RUNTIME_SCHEMA_VERSION } from "../modules/bounda-events.ts";
import type { SeededEvent } from "./seed.ts";

const PROCESS_TYPES: ReadonlySet<string> = new Set(Object.values(PROCESS_EVENTS));

export interface MarkedOfSeedFunction {
  (
    seeded: Pick<SeededEvent, "aggregateType" | "payload">,
  ): Readonly<Record<string, unknown>> | null;
}

// What a seed's marks name fields of: the state a process's lifecycle event carries, the payload of
// any other event; `null` when it is no object.
export const markedOfSeed: MarkedOfSeedFunction = ({ aggregateType, payload }) =>
  processOfStream(aggregateType) === null
    ? isRecord(payload)
      ? payload
      : null
    : lifecycleStateOf(payload);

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
// holds no id, which the checks refuse unless the state of a process holds nothing personal.
export const personOfSeed: PersonOfSeedFunction = (seeded) => {
  const marks = marksOfSeed(seeded);
  const marked = markedOfSeed(seeded);
  if (marks === null || marked === null) return null;
  if (processOfStream(seeded.aggregateType) !== null) {
    return statePersonOf({ marks, state: marked, instanceId: seeded.aggregateId });
  }
  if (marks.person === null) return seeded.aggregateId;
  return personNamedBy(marked[marks.person]);
};

export interface SeedProblemsArgs {
  readonly events: readonly SeededEvent[];
  readonly aggregates: AggregatesRuntime;
  // What tells a process's stream named by any key it had, or a retired one's, from one no process
  // of the app had.
  readonly streams: Pick<StreamNames, "ownerOf">;
}

export interface SeedProblemsFunction {
  (args: SeedProblemsArgs): readonly string[];
}

const labelOf = (seeded: SeededEvent, index: number): string =>
  `seed-${index + 1} (${seeded.aggregateType}.${seeded.type} of ${seeded.aggregateType}:${seeded.aggregateId})`;

// What the runtime never wrote to a process's stream.
const lifecycleProblemsOf = (seeded: SeededEvent): readonly string[] => {
  const { type, schemaVersion, payload, begins } = seeded;
  if (!PROCESS_TYPES.has(type)) return [`is no lifecycle event of a process`];
  const problems =
    begins === true ? ["begins its stream, which no lifecycle event of a process does"] : [];
  if (PROCESS_STATE_TYPES.has(type)) {
    if (lifecycleStateOf(payload) === null) {
      problems.push(`carries the process's state, but its payload holds no object as "state"`);
    }
  } else if (schemaVersion !== undefined && schemaVersion !== RUNTIME_SCHEMA_VERSION) {
    problems.push(
      `has the schema version ${schemaVersion}, but the runtime writes a ${type} only in ${RUNTIME_SCHEMA_VERSION}`,
    );
  }
  return problems;
};

// What no version could have stored: each is refused before anything is written.
const problemsOf = (
  seeded: SeededEvent,
  { aggregates, streams }: Omit<SeedProblemsArgs, "events">,
): readonly string[] => {
  const problems: string[] = [];
  const process = processOfStream(seeded.aggregateType);
  if (process === null && aggregateNamed(aggregates, seeded.aggregateType) === undefined) {
    problems.push(
      `names the aggregate "${seeded.aggregateType}", which the registry does not have`,
    );
  }
  if (process !== null) {
    if (streams.ownerOf(seeded.aggregateType) === null) {
      problems.push(`names the process "${process}", which the registry does not have`);
    }
    problems.push(...lifecycleProblemsOf(seeded));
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
  const marked = markedOfSeed(seeded);
  if (marked === null) {
    return [
      ...problems,
      process === null
        ? "has marks, but its payload is no object, whose fields they could mark"
        : "has marks, but carries no state, whose fields they could mark",
    ];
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
  // A process's state names whom only once it holds something of theirs.
  const unnamed = process === null || holdsPersonalValue(marks, marked);
  if (person === null && unnamed) {
    problems.push(`names no person in "${marks.person}"`);
  } else if (seeded.person !== undefined && seeded.person !== person) {
    problems.push(
      person === null
        ? `names the person "${seeded.person}", but its marks name nobody`
        : `names the person "${seeded.person}", but its marks name "${person}"`,
    );
  }
  return problems;
};

export const seedProblems: SeedProblemsFunction = ({ events, ...names }) =>
  events.flatMap((seeded, index) =>
    problemsOf(seeded, names).map((problem) => `${labelOf(seeded, index)} ${problem}`),
  );

export interface StoredSeedsProblemArgs {
  /**
   * The seeds an earlier boot wrote, in the order it wrote them, under the names their
   * aggregates and processes have now.
   */
  readonly stored: readonly StoredEvent[];
  readonly events: readonly SeededEvent[];
  /**
   * What a seed may name its stream by: any name of its aggregate's or process's lineage, current,
   * former or retired.
   */
  readonly streams: Pick<StreamNames, "current">;
}

export interface StoredSeedsProblemFunction {
  (args: StoredSeedsProblemArgs): string | null;
}

const AGAIN = "a boot over a store it seeded gives the same events, or none";

const storedLabel = (event: StoredEvent): string =>
  `${event.id} (${event.aggregateType}.${event.type} of ${event.aggregateType}:${event.aggregateId} at ${event.timestamp})`;

// What the runtime may rewrite since, the payload, its schema version and the person, is not
// compared, nor a timestamp the seed left to the clock.
export const storedSeedsProblem: StoredSeedsProblemFunction = ({ stored, events, streams }) => {
  if (stored.length !== events.length) {
    return `The store holds ${stored.length} seeded events from an earlier boot, and this one gives ${events.length}: ${AGAIN}`;
  }
  for (const [index, seeded] of events.entries()) {
    const held = stored[index] as StoredEvent;
    const same =
      held.id === `seed-${index + 1}` &&
      held.aggregateType === streams.current(seeded.aggregateType) &&
      held.aggregateId === seeded.aggregateId &&
      held.type === seeded.type &&
      (seeded.timestamp === undefined || held.timestamp === seeded.timestamp.toISOString());
    if (!same) {
      return `The store holds ${storedLabel(held)} from an earlier boot, where this one gives ${labelOf(seeded, index)}: ${AGAIN}`;
    }
  }
  return null;
};
