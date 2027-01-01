import fc from "fast-check";
import { beforeAll, describe, expect, it } from "vitest";
import { silentLogger } from "../../../contracts/logger.ts";
import { BOTH, type Category, type Declaration, FIRST, GDPR_ALONE } from "./registry.ts";
import {
  DEFAULT,
  env,
  foundBy,
  limitsOf,
  report,
  SEARCHES,
  SEED,
  shortest,
  TIMEOUT_MS,
} from "./search.ts";
import { type Outcome, runSequence } from "./sequence.ts";
import type { Defect, Person, Step } from "./state.ts";
import { ADAPTERS, type AdapterName, createWorld } from "./world.ts";

// A model of what Bounda promises of personal data, against an app:
//   - a read model rebuilt is the one that was live;
//   - what a forgetting destroyed is read by nothing again: no event, read model, snapshot, command
//     stored, dead letter nor export, after a restore too;
//   - nothing is destroyed that the database accepted to keep, until the change is accepted;
//   - what a forgetting kept is read only by a query, or a process, that names a basis.
//
// `model.ts` says what must still be read after each step, `world.ts` takes the step on the app and
// reads it, `registry.ts` is the app, and `sequence.ts` compares the two.

// Most steps are on one person, so a sequence gets far with them.
const PERSON = fc.constantFrom<Person>("ana", "ana", "ana", "bo");
const CATEGORY = fc.constantFrom<Category>(
  "default",
  "invoices",
  "contracts",
  "records",
  "contact",
);

const RESTRICTED = fc.constantFrom("contact" as const, "records" as const, null);

interface Weighed {
  readonly weight: number;
  readonly arbitrary: fc.Arbitrary<Step>;
}

const stepOf = <Do extends Step["do"]>(
  weight: number,
  what: Do | fc.Arbitrary<Do>,
  fields: object = {},
): Weighed => ({
  weight,
  arbitrary: fc.record({
    do: typeof what === "string" ? fc.constant(what) : what,
    ...fields,
  }) as unknown as fc.Arbitrary<Step>,
});

const CHANGE = fc.oneof(
  { weight: 3, arbitrary: fc.record({ address: CATEGORY }) },
  {
    weight: 2,
    arbitrary: fc.record({
      records: fc.record({ exempt: fc.boolean(), retention: fc.constantFrom("6y", "30d") }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      contact: fc.record({ retention: fc.constantFrom("1y", "30d") }),
    }),
  },
  { weight: 1, arbitrary: fc.record({ idle: fc.constantFrom("3y", null) }) },
  { weight: 1, arbitrary: fc.record({ follows: fc.constantFrom("erasure-exemption", null) }) },
  { weight: 2, arbitrary: fc.record({ laws: fc.constantFrom(GDPR_ALONE, BOTH) }) },
  // A law the tenant leaves, and all of them given back.
  {
    weight: 2,
    arbitrary: fc.record({
      laws: fc.constant(BOTH),
      left: fc.constantFrom("gdpr" as const, "keeps-nothing" as const, null),
    }),
  },
);

const STEP: fc.Arbitrary<Step> = fc.oneof(
  stepOf(9, fc.constantFrom("invoice", "invoice", "file", "register", "visit", "remind", "greet"), {
    who: PERSON,
  }),
  stepOf(3, "forget", {
    who: PERSON,
    only: fc.oneof(
      { weight: 2, arbitrary: fc.constant(null) },
      { weight: 1, arbitrary: fc.uniqueArray(CATEGORY, { minLength: 1, maxLength: 2 }) },
    ),
    objection: fc.constantFrom(false, false, true),
  }),
  stepOf(1, "restrict", { who: PERSON, only: RESTRICTED }),
  stepOf(1, "lift", { who: PERSON }),
  stepOf(3, "redact", { who: PERSON, nth: fc.nat({ max: 7 }) }),
  stepOf(1, "rebuild", { readModel: fc.constantFrom("entries", "accounts", "histories") }),
  stepOf(4, "deploy", { change: CHANGE }),
  stepOf(1, "deploy", { change: CHANGE, over: CATEGORY }),
  stepOf(3, "accept"),
  // Past nothing, past the shortest retentions, past those of a year and past every one.
  stepOf(3, "wait", { days: fc.constantFrom(1, 1, 31, 31, 400, 2200) }),
  stepOf(3, "near", { side: fc.constantFrom("before", "after"), nth: fc.nat({ max: 3 }) }),
  stepOf(1, "backUp"),
  stepOf(2, "restore"),
);

// Some kinds of step are taken only where another left them something to do, which steps drawn one
// by one seldom reach, so these are drawn together with what they need.

// An `accept` needs a deploy that keeps less, and data held that it would destroy.
const ACCEPTING: fc.Arbitrary<readonly Step[]> = fc
  .tuple(
    PERSON,
    fc.constantFrom<Partial<Declaration>>(
      { address: "contact" },
      { records: { exempt: false, retention: "30d" } },
      { contact: { retention: "30d" } },
      { idle: "3y" },
    ),
    fc.constantFrom(1, 31, 400),
  )
  .map(([who, change, days]) => [
    { do: "invoice", who },
    { do: "file", who },
    { do: "deploy", change },
    { do: "wait", days },
    { do: "accept" },
  ]);

const SINCE = fc.array(STEP, { minLength: 1, maxLength: 3, size: "max" });

// A `restore` needs a copy, and something done since for it to undo.
const RESTORING: fc.Arbitrary<readonly Step[]> = SINCE.map((since) => [
  { do: "backUp" },
  ...since,
  { do: "restore" },
]);

// A `lift` needs a restriction of the same person.
const LIFTING: fc.Arbitrary<readonly Step[]> = fc
  .tuple(PERSON, RESTRICTED, SINCE)
  .map(([who, only, since]) => [{ do: "restrict", who, only }, ...since, { do: "lift", who }]);

const stepsOf = (length: number): fc.Arbitrary<readonly Step[]> =>
  fc
    .array(
      fc.oneof(
        { weight: 12, arbitrary: STEP.map((step): readonly Step[] => [step]) },
        { weight: 1, arbitrary: ACCEPTING },
        { weight: 1, arbitrary: RESTORING },
        { weight: 1, arbitrary: LIFTING },
      ),
      { minLength: 1, maxLength: length, size: "max" },
    )
    .map((drawn) => drawn.flat());

// Every kind of step, with the adapters it is taken on.
const KINDS: Readonly<Record<Step["do"], readonly AdapterName[]>> = {
  register: ADAPTERS,
  invoice: ADAPTERS,
  file: ADAPTERS,
  visit: ADAPTERS,
  remind: ADAPTERS,
  greet: ADAPTERS,
  forget: ADAPTERS,
  restrict: ADAPTERS,
  lift: ADAPTERS,
  redact: ADAPTERS,
  rebuild: ADAPTERS,
  deploy: ADAPTERS,
  accept: ADAPTERS,
  wait: ADAPTERS,
  near: ADAPTERS,
  backUp: ["sqlite"],
  restore: ["sqlite"],
};

// A failure prints the shortest sequence that still fails: `BOUNDA_GUARANTEES_REPLAY='[…]'` runs it
// alone, with `BOUNDA_GUARANTEES_LOG=1` for what the app logged; `search.ts` says how to search
// elsewhere. Pin what is found, in `PINNED` once fixed.
const RUNS: Readonly<Record<AdapterName, number>> = { memory: 60, sqlite: 40 };
// A third of what is drawn has nothing to do where it falls, as an `accept` with nothing waiting.
const LENGTH = Number(env("LENGTH") ?? 18);
const told = ({ trace, violations }: Outcome): string => [...trace, "", ...violations].join("\n");

interface Ran {
  readonly taken: readonly Step[];
  // What the sequence breaks, `null` for nothing.
  readonly why: string | null;
}

const ran = async (adapter: AdapterName, steps: readonly Step[]): Promise<Ran> => {
  try {
    const outcome = await runSequence({ adapter, steps });
    return {
      taken: outcome.taken,
      why: outcome.violations.length === 0 ? null : told(outcome),
    };
  } catch (error) {
    return {
      taken: [],
      why: error instanceof Error ? (error.stack ?? error.message) : String(error),
    };
  }
};

const brokenBy = (adapter: AdapterName, steps: readonly Step[], why: string) =>
  foundBy({
    title: `A promise broken on \`${adapter}\``,
    steps,
    why,
    replay: steps,
    test: "a sequence replayed",
  });

describe.runIf(SEARCHES)("random sequences", () => {
  it.each(ADAPTERS)(
    "keep what is promised of personal data, on %s",
    async (adapter) => {
      const started = Date.now();
      let sequences = 0;
      let taken = 0;
      const kinds = new Set<Step["do"]>();
      const result = await fc.check(
        fc.asyncProperty(stepsOf(LENGTH), async (steps) => {
          const one = await ran(adapter, steps);
          sequences += 1;
          taken += one.taken.length;
          for (const step of one.taken) kinds.add(step.do);
          if (one.why !== null) throw new Error(one.why);
        }),
        limitsOf(RUNS[adapter]),
      );
      const found = result.counterexample?.[0];
      if (found === undefined) {
        const run = `${sequences} sequences of ${taken} steps in all, in ${Math.round((Date.now() - started) / 1_000)} s, on \`${adapter}\`, seed \`${SEED}\``;
        if (taken === 0) {
          const nothing = `### Nothing was searched on \`${adapter}\`\n\nRan ${run}.`;
          report(nothing);
          throw new Error(nothing);
        }
        report(`Every promise was kept by ${run}.`);
        const missing = Object.entries(KINDS)
          .filter(([kind, on]) => on.includes(adapter) && !kinds.has(kind as Step["do"]))
          .map(([kind]) => kind);
        // A kind never taken is searched by no pull request, whatever breaks under it.
        if (DEFAULT) expect(missing).toEqual([]);
        return;
      }
      const steps = await shortest(found, async (left) => (await ran(adapter, left)).why !== null);
      const why = brokenBy(adapter, steps, (await ran(adapter, steps)).why ?? "");
      report(why);
      throw new Error(why);
    },
    TIMEOUT_MS,
  );
});

interface Pinned {
  readonly name: string;
  readonly steps: readonly Step[];
  readonly adapters?: readonly AdapterName[];
  readonly declaration?: Declaration;
}

const by = <Do extends "register" | "invoice" | "file" | "visit" | "remind" | "greet" | "lift">(
  what: Do,
  who: Person = "ana",
) => ({ do: what, who });
const forget = (only: readonly Category[] | null = null, objection = false): Step => ({
  do: "forget",
  who: "ana",
  only,
  objection,
});
const deploy = (change: Partial<Declaration>, over?: Category): Step => ({
  do: "deploy",
  change,
  ...(over && { over }),
});
const REBUILD: Step = { do: "rebuild", readModel: "entries" };
const wait = (days: number): Step => ({ do: "wait", days });

// Each reaches a promise by the shortest way: what a change that broke it would fail first, and
// what Stryker runs.
const PINNED: readonly Pinned[] = [
  {
    name: "keeps out of sight what a forgetting kept of a field whose move waits, rebuilt since",
    steps: [by("invoice"), deploy({ address: "contact" }), forget(["records"]), REBUILD],
  },
  {
    name: "keeps it so where the forgetting came before the move",
    steps: [by("invoice"), forget(["records"]), deploy({ address: "contact" }), REBUILD],
  },
  {
    name: "keeps it so rebuilt before the forgetting, and once the move is accepted",
    steps: [
      by("invoice"),
      deploy({ address: "contact" }),
      REBUILD,
      forget(["records"]),
      { do: "accept" },
    ],
  },
  {
    name: "ends with an objection what was rebuilt while its move waited",
    steps: [by("invoice"), deploy({ address: "contact" }), REBUILD, forget(["records"], true)],
  },
  {
    name: "forgets what a snapshot holds",
    steps: [by("invoice"), by("invoice"), forget(), by("invoice")],
  },
  {
    name: "forgets what a command scheduled and a dead letter hold",
    steps: [by("remind"), wait(1), by("remind"), forget()],
  },
  {
    name: "keeps what a law keeps, in both read models and a rebuild, until its retention ends",
    steps: [by("invoice"), forget(), wait(400), wait(2200)],
  },
  {
    name: "keeps what a law keeps out of sight after a rebuild, with data given since",
    steps: [by("invoice"), forget(), by("invoice"), { do: "rebuild", readModel: "entries" }],
  },
  {
    name: "keeps out of sight what a forgetting kept of a row written whole",
    steps: [by("invoice"), forget(), by("invoice"), by("visit")],
  },
  {
    name: "keeps under its own key what each of two forgettings kept of a row written whole",
    steps: [by("invoice"), forget(), by("invoice"), by("visit"), forget(), by("visit")],
  },
  {
    name: "reads on no basis what a person back gave, once nothing kept is left in its row",
    steps: [by("invoice"), forget(), wait(400), by("invoice"), by("visit"), wait(1900)],
  },
  {
    name: "snapshots a customer with data in two categories again",
    adapters: ["sqlite"],
    steps: [by("register"), by("register"), by("register"), by("register")],
  },
  {
    name: "ends with an objection what an exemption kept on request",
    steps: [by("file"), by("invoice"), forget(), forget(["records"], true)],
  },
  {
    name: "destroys nothing a deploy keeps for less until it is accepted",
    steps: [
      by("file"),
      deploy({ records: { exempt: false, retention: "30d" } }),
      wait(31),
      { do: "accept" },
      wait(31),
    ],
  },
  {
    name: "destroys nothing a law the app comes under does not let it keep until that is accepted",
    steps: [by("file"), forget(), deploy({ laws: BOTH }), forget(), { do: "accept" }, by("file")],
  },
  {
    name: "keeps under both laws what one of them requires, whatever the other lets",
    steps: [by("invoice"), deploy({ laws: BOTH }), { do: "accept" }, forget(), wait(400)],
  },
  {
    name: "keeps again, with nothing to accept, what the law the app is no longer under ended",
    steps: [
      by("file"),
      deploy({ laws: BOTH }),
      { do: "accept" },
      deploy({ laws: GDPR_ALONE }),
      forget(),
      by("file"),
    ],
  },
  {
    name: "destroys nothing a law the tenant left keeps until that is accepted",
    steps: [
      deploy({ laws: BOTH }),
      by("invoice"),
      forget(),
      deploy({ left: "gdpr" }),
      by("invoice"),
      forget(),
      { do: "accept" },
      by("invoice"),
      forget(),
    ],
  },
  {
    name: "keeps again what a law the tenant left and is given back keeps, with nothing to accept",
    steps: [
      deploy({ laws: BOTH }),
      by("invoice"),
      forget(),
      deploy({ left: "gdpr" }),
      deploy({ left: null }),
      forget(),
      by("invoice"),
      forget(),
      wait(400),
    ],
  },
  {
    name: "keeps what a law lets it keep once the tenant left the one that ended it",
    steps: [
      by("file"),
      deploy({ laws: BOTH }),
      { do: "accept" },
      deploy({ left: "keeps-nothing" }),
      forget(),
      deploy({ left: null }),
      { do: "accept" },
      by("file"),
      forget(),
    ],
  },
  {
    name: "ends in a copy restored what ended once the tenant left the law that kept it",
    adapters: ["sqlite"],
    declaration: { ...FIRST, laws: BOTH },
    steps: [
      by("invoice"),
      { do: "backUp" },
      deploy({ left: "gdpr" }),
      { do: "accept" },
      forget(),
      deploy({ left: null }),
      { do: "restore" },
      by("invoice"),
    ],
  },
  {
    name: "ends in a copy restored what a forgetting destroyed before its category was kept through one",
    adapters: ["sqlite"],
    declaration: { ...FIRST, records: { exempt: false, retention: "30d" } },
    steps: [
      by("invoice"),
      { do: "backUp" },
      forget(),
      deploy({ records: { exempt: true, retention: "6y" } }),
      { do: "restore" },
      by("file"),
    ],
  },
  {
    name: "ends in a copy restored what a retention ended before it was longer",
    adapters: ["sqlite"],
    declaration: { ...FIRST, records: { exempt: false, retention: "30d" } },
    steps: [
      by("invoice"),
      { do: "backUp" },
      wait(31),
      deploy({ records: { exempt: false, retention: "6y" } }),
      { do: "restore" },
      by("file"),
    ],
  },
  {
    name: "ends again in a copy from before a law was accepted what that law ended",
    adapters: ["sqlite"],
    steps: [
      by("file"),
      forget(),
      { do: "backUp" },
      deploy({ laws: BOTH }),
      { do: "accept" },
      { do: "restore" },
      by("file"),
    ],
  },
  {
    name: "keeps a category the address may be on its way to as it was until what keeps less is accepted",
    steps: [
      deploy({ records: { exempt: true, retention: "6y" } }, "contact"),
      by("remind", "bo"),
      deploy({ records: { exempt: false, retention: "30d" } }, "records"),
      by("invoice"),
      wait(31),
      { do: "accept" },
      wait(31),
    ],
  },
  {
    name: "keeps what is on its way to a category as it was accepted, however often a deploy starts",
    steps: [
      deploy({ address: "contact" }, "contact"),
      by("invoice"),
      deploy({ records: { exempt: false, retention: "30d" } }, "records"),
      deploy({ records: { exempt: false, retention: "30d" } }),
      forget(["contact"]),
      { do: "accept" },
    ],
  },
  {
    name: "goes on waiting, past a deploy, for a move that waits in the copy restored alone",
    adapters: ["sqlite"],
    steps: [
      by("invoice"),
      { do: "backUp" },
      deploy({ records: { exempt: false, retention: "30d" } }),
      wait(400),
      { do: "accept" },
      deploy({ address: "contact" }),
      deploy({ records: { exempt: true, retention: "30d" } }),
      { do: "restore" },
      by("file"),
      deploy({ records: { exempt: false, retention: "30d" } }),
    ],
  },
  {
    name: "leaves a value moved to a category that keeps less where it was until it is accepted",
    steps: [by("invoice"), deploy({ address: "contact" }), forget(), { do: "accept" }],
  },
  {
    name: "forgets a person idle past the app's retention, once accepted",
    steps: [by("register"), deploy({ idle: "3y" }), { do: "accept" }, wait(2200), by("visit")],
  },
  {
    name: "reads nothing restricted until it is lifted",
    steps: [
      by("invoice"),
      { do: "restrict", who: "ana", only: "contact" },
      by("invoice"),
      { do: "restrict", who: "ana", only: null },
      by("lift"),
      by("invoice"),
    ],
  },
  {
    name: "forgets a category past its retention while another is restricted",
    steps: [by("invoice"), { do: "restrict", who: "ana", only: "records" }, wait(400)],
  },
  {
    name: "forgets and redacts again what a copy restored brings back",
    adapters: ["sqlite"],
    steps: [
      by("invoice"),
      by("file"),
      by("remind"),
      { do: "backUp" },
      { do: "redact", who: "ana", nth: 0 },
      forget(),
      { do: "restrict", who: "ana", only: null },
      { do: "restore" },
    ],
  },
  {
    name: "a field moved between categories a law keeps alike, after a forgetting, is kept",
    steps: [by("invoice"), forget(), deploy({ address: "contracts" }), wait(2200)],
  },
  {
    name: "a field moved after a forgetting that kept it is still read only on a basis",
    steps: [by("invoice"), forget(["records"]), deploy({ address: "contracts" })],
  },
  {
    name: "a field in force moved to a category a forgetting covered stays in force",
    steps: [by("invoice"), forget(["contracts"]), deploy({ address: "contracts" })],
  },
  {
    name: "what a forgetting kept lives by the category it moved to once that keeps less for it",
    steps: [by("invoice"), forget(), deploy({ address: "contact" }), wait(31), { do: "accept" }],
  },
  {
    name: "a rebuild shows a field in force moved to the category its column lost",
    steps: [
      by("invoice"),
      forget(["contact"]),
      deploy({ address: "contact" }),
      { do: "accept" },
      { do: "rebuild", readModel: "entries" },
    ],
  },
  {
    name: "what one forgetting kept of two events stays kept once moved",
    steps: [by("invoice"), by("invoice"), forget(), deploy({ address: "contracts" })],
  },
  {
    name: "a forgetting replayed before a move keeps what the law keeps of where it goes",
    adapters: ["sqlite"],
    steps: [
      by("invoice"),
      { do: "backUp" },
      deploy({ address: "contracts" }),
      forget(["contracts", "contact"]),
      { do: "restore" },
    ],
  },
  {
    name: "an objection replayed before a move ends what was kept of where it goes",
    adapters: ["sqlite"],
    declaration: { ...FIRST, address: "contracts" },
    steps: [
      by("invoice"),
      by("file"),
      forget(),
      { do: "backUp" },
      deploy({ address: "records" }),
      { do: "accept" },
      forget(["records"], true),
      { do: "restore" },
    ],
  },
  {
    name: "a copy a redaction projected once a value moved stays until a rebuild, though it moved on",
    steps: [
      by("invoice"),
      wait(400),
      by("invoice", "bo"),
      deploy({ address: "contact" }),
      by("register"),
      { do: "accept" },
      { do: "redact", who: "bo", nth: 4 },
      deploy({ address: "contracts" }),
    ],
  },
  {
    name: "a rebuild leaves out of a column what moved on from its category, forgotten since",
    steps: [
      by("invoice"),
      wait(400),
      { do: "restrict", who: "ana", only: "contact" },
      deploy({ address: "contact" }),
      { do: "accept" },
      { do: "rebuild", readModel: "entries" },
      deploy({ address: "invoices" }),
      { do: "rebuild", readModel: "entries" },
    ],
  },
  {
    name: "a rebuild tells apart what an event holds in force and kept in one category",
    steps: [
      by("invoice"),
      forget(["records", "contact"]),
      deploy({ address: "invoices" }),
      { do: "rebuild", readModel: "entries" },
      { do: "rebuild", readModel: "accounts" },
    ],
  },
  {
    name: "a rebuild writes back in force what it read so, an event holding both in one category",
    steps: [
      by("invoice"),
      by("invoice"),
      deploy({ address: "contracts" }),
      forget(["contracts"]),
      deploy({ address: "invoices" }),
      { do: "rebuild", readModel: "accounts" },
    ],
  },
  {
    name: "what a process writes back of what was kept ends with it, and gives nobody a new key",
    steps: [by("invoice"), forget(), by("visit"), wait(400), by("visit"), wait(1900)],
  },
  {
    name: "a process writes back what it read as it was, kept beside what was given since",
    steps: [by("invoice"), forget(), wait(400), by("invoice"), by("visit"), wait(1900)],
  },
  {
    name: "what a process copied to a field of another category goes with its own, though written again",
    steps: [by("invoice"), by("visit"), forget(["contact"]), by("visit")],
  },
  {
    name: "a process that no longer names a basis reads nothing kept of its state",
    steps: [by("invoice"), forget(), by("visit"), deploy({ follows: null }), by("visit")],
  },
  {
    name: "what a forgetting kept moves back, kept as it was",
    steps: [
      by("invoice"),
      forget(),
      deploy({ address: "contracts" }),
      by("invoice"),
      deploy({ address: "records" }),
    ],
  },
  {
    name: "a field marked after a forgetting kept its category is kept as the rest of it",
    declaration: { ...FIRST, address: null },
    steps: [by("invoice"), forget(), deploy({ address: "invoices" })],
  },
  {
    name: "a field marked after two forgettings is kept by each as it left the category",
    declaration: { ...FIRST, address: null },
    steps: [by("invoice"), forget(), by("invoice"), forget(), deploy({ address: "invoices" })],
  },
  {
    name: "what a forgetting destroyed is not back because a later one kept its category",
    declaration: { ...FIRST, address: null, records: { exempt: false, retention: "6y" } },
    steps: [
      by("invoice"),
      by("file"),
      forget(),
      deploy({ records: { exempt: true, retention: "6y" } }),
      by("file"),
      forget(),
      deploy({ address: "records" }),
    ],
  },
  {
    name: "what a forgetting destroyed is not back under a key an earlier one kept",
    declaration: { ...FIRST, address: null },
    steps: [
      by("invoice"),
      by("file"),
      forget(),
      deploy({ records: { exempt: false, retention: "6y" } }),
      by("invoice"),
      by("file"),
      { do: "forget", who: "ana", only: null, objection: true },
      deploy({ address: "records" }),
    ],
  },
  {
    name: "a value moved since a copy is there once it is restored, the key it left forgotten",
    adapters: ["sqlite"],
    declaration: { ...FIRST, records: { exempt: false, retention: "30d" } },
    steps: [
      by("invoice"),
      { do: "backUp" },
      deploy({ address: "invoices" }),
      forget(["records"]),
      { do: "restore" },
    ],
  },
  {
    name: "a command scheduled after a copy is restored waits for a person forgotten as a whole",
    adapters: ["sqlite"],
    declaration: { ...FIRST, records: { exempt: false, retention: "30d" } },
    steps: [by("invoice"), { do: "backUp" }, wait(400), forget(), { do: "restore" }, by("remind")],
  },
  {
    name: "a forgetting destroys a category the address was in only before a copy was restored",
    adapters: ["sqlite"],
    declaration: { ...FIRST, address: "contact" },
    steps: [
      by("invoice"),
      { do: "backUp" },
      deploy({ address: "default" }),
      deploy({ address: "contact" }),
      { do: "restore" },
      deploy({ address: "contracts" }),
      by("register"),
      forget(),
    ],
  },
  {
    name: "a retention replayed before a move ends on its day, whatever was forgotten before it",
    adapters: ["sqlite"],
    steps: [
      by("invoice"),
      { do: "backUp" },
      { do: "near", side: "after", nth: 0 },
      { do: "near", side: "after", nth: 2 },
      deploy({ address: "default" }),
      { do: "restore" },
    ],
  },
  {
    name: "a retention replayed ends what was accepted into its category since a copy, though it moved on",
    adapters: ["sqlite"],
    steps: [
      by("invoice"),
      wait(400),
      deploy({ address: "contact" }),
      { do: "backUp" },
      { do: "accept" },
      deploy({ address: "contracts" }, "contracts"),
      { do: "restore" },
    ],
  },
  {
    name: "a retention replayed ends what was past its days before two moves, the last of them waiting",
    adapters: ["sqlite"],
    steps: [
      by("invoice"),
      { do: "backUp" },
      wait(2200),
      deploy({ address: "default" }),
      deploy({ address: "records" }),
      { do: "restore" },
    ],
  },
  {
    name: "a retention replayed of another category leaves the address waiting only where its last move does",
    adapters: ["sqlite"],
    steps: [
      by("invoice"),
      { do: "backUp" },
      wait(400),
      deploy({ address: "invoices" }),
      deploy({ address: "default" }),
      { do: "restore" },
    ],
  },
  {
    name: "a redaction replayed leaves nothing to take where a move that waits had it",
    adapters: ["sqlite"],
    steps: [
      by("invoice"),
      { do: "redact", who: "ana", nth: 0 },
      { do: "backUp" },
      deploy({ address: "contracts" }),
      deploy({ address: "contact" }),
      { do: "redact", who: "ana", nth: 0 },
      { do: "restore" },
    ],
  },
  {
    name: "a forgetting asked before a move destroys what it reached, though a copy is restored after it",
    adapters: ["sqlite"],
    declaration: { ...FIRST, records: { exempt: false, retention: "6y" } },
    steps: [
      by("invoice"),
      { do: "backUp" },
      forget(["records"]),
      deploy({ address: "invoices" }),
      { do: "restore" },
    ],
  },
  {
    name: "an objection replayed keeps what moved to where a law keeps it, and nothing it was moved from",
    adapters: ["sqlite"],
    declaration: { ...FIRST, records: { exempt: false, retention: "6y" } },
    steps: [
      by("file"),
      by("invoice"),
      { do: "backUp" },
      deploy({ address: "invoices" }),
      forget(null, true),
      { do: "restore" },
    ],
  },
  {
    name: "a forgetting replayed of where the address was for a while only leaves it where it went back to",
    adapters: ["sqlite"],
    declaration: { ...FIRST, records: { exempt: false, retention: "6y" } },
    steps: [
      by("invoice"),
      { do: "backUp" },
      deploy({ address: "invoices" }),
      forget(["records"]),
      deploy({ address: "contracts" }),
      forget(["invoices"]),
      { do: "restore" },
    ],
  },
  {
    name: "a forgetting replayed reaches what moved to its category since a copy that had no key of it",
    adapters: ["sqlite"],
    declaration: { ...FIRST, address: "contracts", records: { exempt: false, retention: "6y" } },
    steps: [
      by("invoice"),
      { do: "backUp" },
      deploy({ address: "records" }),
      { do: "accept" },
      forget(["records"]),
      { do: "restore" },
    ],
  },
  {
    name: "a forgetting as a whole replayed reaches what an earlier one replayed moved",
    adapters: ["sqlite"],
    declaration: { ...FIRST, records: { exempt: false, retention: "30d" } },
    steps: [
      by("invoice"),
      { do: "backUp" },
      deploy({ address: "default" }),
      forget(["records"]),
      forget(),
      { do: "restore" },
    ],
  },
  {
    name: "a forgetting replayed of where the address had left leaves it back where it is now",
    adapters: ["sqlite"],
    declaration: { ...FIRST, address: "invoices" },
    steps: [
      by("invoice"),
      wait(1),
      { do: "backUp" },
      deploy({ address: "default" }),
      { do: "accept" },
      forget(["invoices"]),
      deploy({ address: "invoices" }),
      { do: "restore" },
      forget(["default"]),
    ],
  },
  {
    name: "a forgetting replayed of where the address waited to go leaves it where the law keeps it",
    adapters: ["sqlite"],
    steps: [
      by("invoice"),
      { do: "backUp" },
      deploy({ address: "contact" }),
      forget(["contact"]),
      deploy({ address: "invoices" }),
      { do: "restore" },
    ],
  },
  {
    name: "a forgetting replayed keeps what had moved by then to where a law keeps it, though its field waits to go back",
    adapters: ["sqlite"],
    declaration: { ...FIRST, address: "contact" },
    steps: [
      by("invoice"),
      { do: "backUp" },
      deploy({ address: "records" }),
      forget(),
      deploy({ address: "contact" }),
      { do: "restore" },
    ],
  },
  {
    name: "a forgetting replayed is kept by no move that waits since",
    adapters: ["sqlite"],
    declaration: { ...FIRST, records: { exempt: true, retention: "30d" }, address: "contact" },
    steps: [
      by("invoice"),
      by("invoice", "bo"),
      { do: "backUp" },
      forget(["contact"]),
      deploy({ address: "records" }),
      { do: "restore" },
    ],
  },
  {
    name: "keeps what a law keeps of a field moved again before anything of its first move was done",
    declaration: { ...FIRST, address: "invoices" },
    steps: [by("invoice"), deploy({ address: "contact" }, "contracts"), wait(400)],
  },
  {
    name: "keeps what a law keeps in a copy two moves behind, the last of them not accepted",
    adapters: ["sqlite"],
    declaration: { ...FIRST, address: "invoices" },
    steps: [
      by("invoice"),
      { do: "backUp" },
      deploy({ address: "contracts" }),
      deploy({ address: "contact" }),
      { do: "restore" },
      wait(400),
    ],
  },
  {
    name: "forgets again what a move undone before it was done would have kept",
    adapters: ["sqlite"],
    declaration: { ...FIRST, address: "contact" },
    steps: [
      by("invoice"),
      by("invoice", "bo"),
      { do: "backUp" },
      deploy({ address: "contact" }, "invoices"),
      forget(),
      { do: "restore" },
    ],
  },
  {
    name: "keeps others' data no longer for a move nobody's data waits for, restored",
    adapters: ["sqlite"],
    steps: [
      by("invoice"),
      { do: "near", side: "after", nth: 1 },
      deploy({ address: "contact" }),
      by("file"),
      { do: "backUp" },
      forget(),
      deploy({ address: "contracts" }),
      deploy({ address: "records" }),
      { do: "restore" },
      by("invoice", "bo"),
    ],
  },
  {
    name: "keeps nobody's data for a move out and back of what a forgetting destroyed, restored",
    adapters: ["sqlite"],
    steps: [
      deploy({ address: "contact" }),
      by("invoice"),
      { do: "backUp" },
      forget(),
      deploy({ address: "contracts" }),
      deploy({ address: "records" }),
      { do: "restore" },
      by("invoice", "bo"),
    ],
  },
  {
    name: "destroys again what a forgetting kept and its retention ended before its field moved, restored",
    adapters: ["sqlite"],
    steps: [
      by("invoice"),
      { do: "backUp" },
      forget(),
      { do: "near", side: "after", nth: 0 },
      deploy({ address: "default" }),
      { do: "restore" },
    ],
  },
  {
    name: "destroys again what a copy from after its forgetting holds, ended before its field moved",
    adapters: ["sqlite"],
    steps: [
      by("invoice", "bo"),
      { do: "forget", who: "bo", only: null, objection: false },
      { do: "backUp" },
      deploy({ idle: "3y" }),
      { do: "near", side: "after", nth: 1 },
      deploy({ address: "default" }),
      { do: "restore" },
    ],
  },
  {
    name: "destroys again what a retention accepted since had ended before its field moved, restored",
    adapters: ["sqlite"],
    steps: [
      by("invoice"),
      { do: "backUp" },
      forget(),
      deploy({ records: { exempt: true, retention: "30d" } }),
      wait(31),
      { do: "accept" },
      deploy({ address: "default" }, "records"),
      { do: "restore" },
    ],
  },
  {
    name: "destroys again what ended in a category its field went through, restored",
    adapters: ["sqlite"],
    steps: [
      by("invoice"),
      { do: "backUp" },
      forget(),
      wait(40),
      deploy({ address: "invoices" }),
      wait(2300),
      deploy({ address: "default" }),
      { do: "restore" },
    ],
  },
  {
    name: "projects again what a redaction rebuilds, applied again to a copy",
    adapters: ["sqlite"],
    steps: [
      by("invoice", "bo"),
      { do: "near", side: "before", nth: 3 },
      by("invoice", "bo"),
      by("invoice"),
      deploy({ address: "contact" }),
      { do: "accept" },
      { do: "backUp" },
      { do: "redact", who: "ana", nth: 0 },
      { do: "restore" },
      deploy({ address: "default" }),
    ],
  },
  {
    name: "destroys again what was where a deploy of the same moment as the first took it",
    adapters: ["sqlite"],
    steps: [
      deploy({ address: "contact" }),
      by("invoice"),
      { do: "backUp" },
      forget(),
      { do: "restore" },
    ],
  },
  {
    name: "holds a category to what was accepted of it while a move of a deploy replaced waits",
    steps: [
      deploy({ records: { exempt: true, retention: "30d" } }),
      by("file"),
      deploy({ contact: { retention: "30d" } }, "contact"),
    ],
  },
  {
    name: "a copy waits for no move of what a retention destroyed before its field moved",
    adapters: ["sqlite"],
    steps: [
      by("invoice", "bo"),
      deploy({ records: { exempt: true, retention: "30d" } }),
      { do: "redact", who: "bo", nth: 1 },
      { do: "backUp" },
      { do: "near", side: "after", nth: 3 },
      deploy({ address: "contact" }),
      { do: "restore" },
      by("file"),
    ],
  },
  {
    name: "a retention replayed ends a key given to a forgotten person for a command, who came back since the copy",
    adapters: ["sqlite"],
    steps: [
      by("invoice"),
      forget(null, true),
      by("remind"),
      { do: "backUp" },
      by("invoice"),
      wait(400),
      { do: "restore" },
    ],
  },
  {
    name: "the app's retention replayed ends what a command holds of a forgotten person, who came back since the copy",
    adapters: ["sqlite"],
    declaration: { ...FIRST, idle: "3y" },
    steps: [
      by("invoice"),
      forget(),
      by("greet"),
      { do: "backUp" },
      by("invoice"),
      wait(1200),
      { do: "restore" },
    ],
  },
  {
    name: "the app's retention replayed ends what a command holds of a person never active in the copy",
    adapters: ["sqlite"],
    declaration: { ...FIRST, idle: "3y" },
    steps: [by("greet"), { do: "backUp" }, by("visit"), wait(1200), { do: "restore" }],
  },
  {
    name: "a retention replayed ends what a command holds of a person never active in the copy",
    adapters: ["sqlite"],
    steps: [by("remind"), { do: "backUp" }, by("visit"), wait(400), { do: "restore" }],
  },
  {
    name: "what a law no longer kept is not back with a copy, the person restricted since",
    adapters: ["sqlite"],
    steps: [
      by("invoice"),
      forget(),
      { do: "backUp" },
      wait(2200),
      { do: "restrict", who: "ana", only: null },
      { do: "restore" },
    ],
  },
  {
    name: "keeps nothing in a copy that its database ended for what the person did since",
    adapters: ["sqlite"],
    steps: [
      by("remind"),
      { do: "backUp" },
      by("file"),
      { do: "deploy", change: { idle: "3y" } },
      { do: "accept" },
      { do: "near", side: "after", nth: 0 },
      { do: "near", side: "after", nth: 3 },
      { do: "restore" },
    ],
  },
  {
    name: "a process waits to follow a visit while its state holds what is restricted, and is handed it once lifted",
    steps: [
      by("invoice"),
      { do: "restrict", who: "ana", only: "contact" },
      { do: "redact", who: "ana", nth: 2 },
      by("visit"),
      by("visit"),
      { do: "lift", who: "ana" },
      by("visit"),
    ],
  },
  {
    name: "a step a process held counts as activity of its person once it runs",
    steps: [
      by("invoice"),
      { do: "restrict", who: "ana", only: "contact" },
      { do: "redact", who: "ana", nth: 2 },
      by("visit"),
      wait(1),
      { do: "lift", who: "ana" },
    ],
  },
  {
    name: "a process follows nothing of someone past a visit it holds, until the restriction is lifted",
    steps: [
      by("invoice"),
      { do: "restrict", who: "ana", only: "contact" },
      { do: "redact", who: "ana", nth: 2 },
      by("visit"),
      forget(["contact"]),
      by("visit"),
      { do: "lift", who: "ana" },
    ],
  },
  {
    name: "a copy restored has no retention to end of a category its data only went through",
    adapters: ["sqlite"],
    steps: [
      by("invoice"),
      { do: "backUp" },
      { do: "deploy", change: { idle: "3y" } },
      { do: "accept" },
      { do: "deploy", change: { address: "contracts" } },
      { do: "near", side: "after", nth: 1 },
      { do: "deploy", change: { address: "contact" } },
      { do: "accept" },
      { do: "restore" },
    ],
  },
  {
    name: "asks before an empty copy keeps less, once it forgets again who it held nothing of",
    adapters: ["sqlite"],
    steps: [
      { do: "backUp" },
      forget(),
      { do: "restore" },
      deploy({ idle: "3y" }, "invoices"),
      by("file"),
    ],
  },
  {
    name: "takes at once what an empty copy keeps less, where who was forgotten was given a command",
    adapters: ["sqlite"],
    steps: [
      { do: "backUp" },
      forget(),
      { do: "restore" },
      by("greet"),
      deploy({ address: "contact" }),
      deploy({ idle: "3y" }),
      by("file"),
    ],
  },
  {
    name: "takes at once what an empty copy keeps less, with an address never marked",
    adapters: ["sqlite"],
    declaration: { ...FIRST, address: null },
    steps: [{ do: "backUp" }, forget(), { do: "restore" }, deploy({ idle: "3y" }), by("file")],
  },
  {
    name: "asks it too where the address moved in a deploy before",
    adapters: ["sqlite"],
    steps: [
      { do: "backUp" },
      forget(),
      { do: "restore" },
      deploy({ address: "contact" }),
      deploy({ idle: "3y" }),
      by("file"),
    ],
  },
];

describe.skipIf(env("REPLAY") !== undefined)("a sequence pinned", () => {
  describe.each(PINNED)("$name", ({ steps, adapters = ADAPTERS, declaration }) => {
    it.each(adapters)("on %s", async (adapter) => {
      const outcome = await runSequence({ adapter, steps, ...(declaration && { declaration }) });
      expect(outcome.violations, told(outcome)).toEqual([]);
      expect(outcome.taken).toHaveLength(steps.length);
    });
  });
});

// The dates are written out, so nothing the app or the model counts a retention with moves them.
describe.skipIf(env("REPLAY") !== undefined)("a retention ends on its day", () => {
  const opened = async (adapter: AdapterName, declaration: Declaration = FIRST) => {
    const world = await createWorld(adapter, declaration, silentLogger);
    const texts = { taxId: "<ana.taxId.1>", address: "<ana.address.2>", email: "<ana.email.3>" };
    await world.take(by("invoice"), texts, null, 0);
    return {
      forget: () => world.take(forget(), {}, null, 0),
      close: world.close,
      at: async (date: string) => {
        await world.take(wait(0), {}, null, Date.parse(date) - world.now());
        const read = JSON.stringify(await world.exported("ana"));
        return Object.entries(texts).flatMap(([field, text]) =>
          read.includes(text) ? [field] : [],
        );
      },
    };
  };

  it.each(ADAPTERS)("of a year and of six, from the 1st of March 2026, on %s", async (adapter) => {
    const { at, forget: forgetting, close } = await opened(adapter);
    try {
      expect(await at("2027-02-28T12:00:00Z")).toEqual(["taxId", "address", "email"]);
      expect(await at("2027-03-01T12:00:00Z")).toEqual(["taxId", "address"]);
      await forgetting();
      expect(await at("2032-02-29T12:00:00Z")).toEqual(["taxId", "address"]);
      expect(await at("2032-03-01T12:00:00Z")).toEqual([]);
    } finally {
      await close();
    }
  });

  it.each(ADAPTERS)("of 30 days, from the 1st of March 2026, on %s", async (adapter) => {
    const { at, close } = await opened(adapter, { ...FIRST, contact: { retention: "30d" } });
    try {
      expect(await at("2026-03-30T12:00:00Z")).toEqual(["taxId", "address", "email"]);
      expect(await at("2026-03-31T12:00:00Z")).toEqual(["taxId", "address"]);
    } finally {
      await close();
    }
  });
});

interface PinnedDefect extends Pinned {
  readonly defect: Defect;
}

const DEFECTS: readonly PinnedDefect[] = [
  {
    defect: "PD19",
    name: "a field that gathers what was kept and what was given since keeps the latter",
    steps: [by("invoice"), forget(), wait(400), by("invoice"), wait(1900)],
  },
  {
    defect: "OBJECTION-AFTER-LEAVING",
    name: "an objection ends what a forgetting kept before the tenant left the GDPR",
    steps: [by("invoice"), forget(), deploy({ laws: BOTH, left: "gdpr" }), forget(null, true)],
  },
  {
    defect: "NOTHING-HELD",
    name: "a copy forgets again nobody it holds nothing of",
    adapters: ["sqlite"],
    declaration: { ...FIRST, idle: "3y" },
    steps: [by("visit"), { do: "backUp" }, forget(), { do: "restore" }],
  },
  {
    defect: "NOTHING-HELD",
    name: "a copy keeps nothing of someone it never held, forgotten twice as the address moved",
    adapters: ["sqlite"],
    steps: [
      { do: "backUp" },
      { do: "remind", who: "ana" },
      forget(),
      deploy({ address: "invoices" }),
      forget(),
      { do: "restore" },
    ],
  },
  {
    defect: "NOTHING-HELD",
    name: "a copy keeps nothing of what it never held of someone it knows, forgotten twice as the address moved",
    adapters: ["sqlite"],
    steps: [
      by("greet"),
      { do: "backUp" },
      { do: "remind", who: "ana" },
      forget(),
      deploy({ address: "invoices" }),
      forget(),
      { do: "restore" },
    ],
  },
  {
    defect: "NOTHING-HELD",
    name: "a copy keeps nothing of someone it never held, forgotten in part and then whole as the address moved",
    adapters: ["sqlite"],
    steps: [
      { do: "backUp" },
      { do: "remind", who: "ana" },
      forget(["contact", "invoices"]),
      deploy({ address: "contact" }),
      forget(),
      { do: "restore" },
    ],
  },
  {
    defect: "LIFT-AFTER-DAYS",
    name: "what was past its days as a restriction is lifted goes, though a process waited for it",
    steps: [
      by("invoice"),
      { do: "restrict", who: "ana", only: "contact" },
      { do: "redact", who: "ana", nth: 2 },
      by("visit"),
      wait(400),
      { do: "lift", who: "ana" },
    ],
  },
];

// Not fixed yet: once one is, its test here fails, and it goes to `PINNED` and out of `Defect`.
describe.skipIf(env("REPLAY") !== undefined)("a defect known", () => {
  describe.each(DEFECTS)("$defect", (pinned) => {
    const { defect, name, steps, adapters = ADAPTERS, declaration } = pinned;
    describe.each(adapters)("on %s", (adapter) => {
      let outcome: Outcome;
      beforeAll(async () => {
        outcome = await runSequence({
          adapter,
          steps,
          into: [defect],
          ...(declaration && { declaration }),
        });
      });

      it("shows at the last step of its sequence, and not before", () => {
        expect(outcome.taken, told(outcome)).toHaveLength(steps.length);
      });

      it.fails(name, () => {
        expect(outcome.violations).toEqual([]);
      });
    });
  });
});

describe.runIf(env("REPLAY") !== undefined)("a sequence replayed", () => {
  it.each(ADAPTERS)("keeps what is promised of personal data, on %s", async (adapter) => {
    const { why } = await ran(adapter, JSON.parse(env("REPLAY") ?? "[]") as readonly Step[]);
    if (why !== null) throw new Error(why);
  });
});
