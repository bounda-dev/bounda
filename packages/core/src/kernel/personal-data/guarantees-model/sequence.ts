import { type Logger, silentLogger } from "../../../contracts/logger.ts";
import { type Expected, expectedOf, redactable, refuses } from "./expected.ts";
import { after, initial, nextEnds, possible, waitOf } from "./model.ts";
import { type Category, type Declaration, FIRST } from "./registry.ts";
import {
  type Basis,
  type Defect,
  FIELDS,
  type Person,
  type ReadModel,
  type State,
  type Step,
} from "./state.ts";
import { type AdapterName, createWorld, type World } from "./world.ts";

const BASES: readonly Basis[] = [null, "erasure-exemption", "legal-claims"];

const PERSONS: readonly Person[] = ["ana", "bo"];
const READ_MODELS: readonly ReadModel[] = ["entries", "accounts", "histories", "mirrors"];
// Those whose rows are each of one person alone, which a rebuild leaves as they were.
const REBUILT_ALIKE = READ_MODELS.filter((readModel) => readModel !== "mirrors");

// Every value written is its own, `<ana.taxId.12>`, so whatever is read says whose it is, and in
// characters no sealed value or key has.
const VALUE = /<(ana|bo)\.\w+\.\d+>/g;

const valuesIn = (read: unknown): ReadonlySet<string> =>
  new Set(JSON.stringify(read ?? null).match(VALUE) ?? []);

const ofPerson = (texts: Iterable<string>, person: Person): readonly string[] =>
  [...texts].filter((text) => text.startsWith(`<${person}.`));

export interface Outcome {
  readonly violations: readonly string[];
  // The steps taken, up to the first that broke a promise.
  readonly taken: readonly Step[];
  // Each step taken, and each left out for a defect.
  readonly trace: readonly string[];
}

export interface RunSequenceArgs {
  readonly adapter: AdapterName;
  readonly steps: readonly Step[];
  readonly declaration?: Declaration;
  // The defects to walk into, rather than skip the step that would, or leave out what it shows in.
  readonly into?: readonly Defect[];
}

export interface RunSequenceFunction {
  (args: RunSequenceArgs): Promise<Outcome>;
}

/**
 * Runs a sequence on the app and the model alike, and compares after each step what every way of
 * reading the app answers with what the model says it must. A step the app has nothing to take for,
 * or that would run into a defect known, is left out.
 */
export const runSequence: RunSequenceFunction = async ({
  adapter,
  steps,
  declaration = FIRST,
  into = [],
}) => {
  const violations: string[] = [];
  const trace: string[] = [];
  const taken: Step[] = [];
  const logged =
    (level: string): Logger["warn"] =>
    (message, fields) => {
      if (process.env.BOUNDA_GUARANTEES_LOG === "1") {
        trace.push(`  ! ${level} ${message} ${JSON.stringify(fields)}`);
      }
    };
  const world = await createWorld(adapter, declaration, {
    ...silentLogger,
    warn: logged("warn"),
    error: logged("error"),
  });
  let state = initial(declaration, world.now());
  let values = 0;
  try {
    for (const step of steps) {
      if (!possible(state, step)) continue;
      if (adapter === "memory" && (step.do === "backUp" || step.do === "restore")) continue;
      const texts: Record<string, string> = {};
      if (step.do in FIELDS) {
        const { who, do: write } = step as { who: Person; do: keyof typeof FIELDS };
        for (const field of Object.keys(FIELDS[write].fields)) {
          values += 1;
          texts[field] = `<${who}.${field}.${values}>`;
        }
      }
      const wait = waitOf(state, step, world.now());
      if (wait === null) continue;
      const at = world.now() + wait;
      const ahead = after(state, step, at, { event: "", texts });
      const avoided = [...ahead.defects].filter((defect) => !into.includes(defect));
      if (avoided.length > 0) {
        trace.push(`(left out, for ${avoided.join(", ")}) ${JSON.stringify(step)}`);
        continue;
      }
      const reached = step.do === "redact" ? redactable(state, step.who) : [];
      const redacted = step.do === "redact" ? (reached[step.nth % reached.length] ?? null) : null;
      taken.push(step);
      const say = (violation: string): void => {
        violations.push(`after step ${taken.length}: ${violation}`);
      };
      trace.push(`${taken.length}. ${JSON.stringify(step)}`);
      const answer = await world.take(step, texts, redacted, wait).catch((error: unknown) => {
        say(`the app fails: ${error}`);
        return null;
      });
      if (answer === null) break;
      const { refused, event } = answer;
      if (refused) trace.push("   refused");
      if (refused !== refuses(state, step)) {
        say(refused ? "refused, and nothing restricts it" : "taken, and a restriction covers it");
      }
      state = after(state, step, at, { event, texts }).state;
      if (world.stuck() !== null) say(`work due at ${world.stuck()} is never done`);
      for (const { subscriber, why } of await world.failures()) {
        say(`${subscriber} fails: ${why}`);
      }
      await check(world, expectedOf(state, into), say);
      await checkEnds(world, state, say);
      if (violations.length > 0) break;
    }
    if (violations.length === 0) {
      await checkRebuilt(world, expectedOf(state, into), (violation) =>
        violations.push(`at the end: ${violation}`),
      );
    }
  } finally {
    await world.close();
  }
  return { violations, taken, trace };
};

type Say = (violation: string) => void;

interface Compare {
  readonly by: string;
  readonly read: Iterable<string>;
  // Read by this way, and what it may or may not read; anything else must not be.
  readonly must: Iterable<string>;
  readonly may?: Iterable<string>;
}

const compare = (say: Say, { by, read, must, may = [] }: Compare): void => {
  const seen = new Set(read);
  const required = new Set(must);
  const allowed = new Set([...required, ...may]);
  const extra = [...seen].filter((text) => !allowed.has(text));
  const missing = [...required].filter((text) => !seen.has(text));
  if (extra.length > 0) say(`${by} reads ${extra.join(", ")}, which nothing may read by it`);
  if (missing.length > 0) say(`${by} does not read ${missing.join(", ")}, which nothing destroyed`);
};

const check = async (world: World, expected: Expected, say: Say): Promise<void> => {
  for (const person of PERSONS) {
    compare(say, {
      by: `the export of ${person}`,
      read: valuesIn(await world.exported(person)),
      must: [...ofPerson(expected.held, person), ...ofPerson(expected.reminded, person)],
      may: [...ofPerson(expected.stale, person), ...ofPerson(expected.clear, person)],
    });
    const given = await world.state(person);
    if ((given === null) !== expected.refuses(person)) {
      say(`a command on ${person} was ${given === null ? "" : "not "}refused`);
    }
    if (given !== null) {
      compare(say, {
        by: `a command on ${person}`,
        read: valuesIn(given),
        must: ofPerson(expected.inForce, person),
      });
    }
  }
  compare(say, { by: "the process", read: valuesIn(world.stepped()), must: expected.handed });
  const letters = valuesIn(await world.letters());
  compare(say, { by: "a dead letter", read: letters, must: [], may: expected.reminded });
  for (const readModel of READ_MODELS) {
    for (const basis of BASES) {
      const { must, may } = expected.rows(readModel, basis);
      compare(say, {
        by: `${readModel} on ${basis ?? "no basis"}`,
        read: valuesIn(await world.rows(readModel, basis)),
        must,
        may,
      });
    }
  }
  compare(say, {
    by: "the database, in the clear,",
    read: valuesIn(await world.stored()),
    must: [],
    may: expected.clear,
  });
};

// The moments of the model are those before a step, and the app's those of what it writes in it.
const CLOSE_MS = 60_000;

const checkEnds = async (world: World, state: State, say: Say): Promise<void> => {
  const ends = nextEnds(state);
  const told = await world.ends();
  const dated = (at = Number.POSITIVE_INFINITY) =>
    at === Number.POSITIVE_INFINITY ? "never" : new Date(at).toISOString();
  for (const category of new Set([...ends.keys(), ...told.keys()])) {
    const [end, says] = [ends.get(category as Category), told.get(category)];
    if (end === undefined || says === undefined || Math.abs(end - says) > CLOSE_MS) {
      say(`the retention of ${category} ends next ${dated(end)}, and the app says ${dated(says)}`);
    }
  }
  const wakes = (await world.nextDueAt()) ?? Number.POSITIVE_INFINITY;
  const first = Math.min(...ends.values());
  if (wakes > first + CLOSE_MS) say(`the app has work next ${dated(wakes)}, after ${dated(first)}`);
};

const sorted = (rows: readonly Readonly<Record<string, unknown>>[], stale: ReadonlySet<string>) =>
  rows
    .map((row) =>
      JSON.stringify(
        Object.entries(row)
          // Left out and `null` read the same, as does a copy whose event no longer gives it.
          .filter(([, value]) => value != null && !stale.has(String(value)))
          .sort(([one], [other]) => one.localeCompare(other)),
      ),
    )
    .sort();

const checkRebuilt = async (world: World, expected: Expected, say: Say): Promise<void> => {
  const { stale, regained, lost, short } = expected;
  const apart = new Set([...stale, ...regained, ...lost]);
  await checkSearches(world, expected, say);
  for (const readModel of REBUILT_ALIKE) {
    const read = () => Promise.all(BASES.map((basis) => world.rows(readModel, basis)));
    const id = readModel === "entries" ? "entryId" : "customerId";
    const live = await read();
    await world.rebuild(readModel);
    const rebuilt = await read();
    // A row that holds such a copy is shown for it, and left out once a rebuild leaves it out, or
    // the other way round.
    const copied = new Set(
      [...live, ...rebuilt]
        .flat()
        .filter((row) => Object.values(row).some((value) => apart.has(String(value))))
        .map((row) => row[id]),
    );
    for (const [at, basis] of BASES.entries()) {
      const compared = (rows: (typeof live)[number] = []) =>
        rows.filter((row) =>
          readModel === "histories"
            ? !short.has(row[id] as Person)
            : basis === "legal-claims" || !copied.has(row[id]),
        );
      const was = sorted(compared(live[at]), apart).join(" ");
      const is = sorted(compared(rebuilt[at]), regained).join(" ");
      if (was !== is)
        say(`${readModel} rebuilt is, on ${basis ?? "no basis"}, ${is}, and was ${was}`);
    }
  }
  await checkSearches(world, expected, say);
};

// A search finds what its query reads, and tells nothing of the rest: not even that a row has it.
const checkSearches = async (world: World, expected: Expected, say: Say): Promise<void> => {
  for (const basis of BASES) {
    const { must, may } = expected.rows("entries", basis);
    for (const { by, text } of expected.searched) {
      if (may.includes(text)) continue;
      const read = must.includes(text);
      const found = valuesIn(await world.search(by, text, basis));
      if (found.has(text) !== read || (!read && found.size > 0)) {
        say(
          `a search by ${text} on ${basis ?? "no basis"} finds ${found.size === 0 ? "nothing" : [...found].join(", ")}`,
        );
      }
    }
  }
};
