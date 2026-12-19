import { appendFileSync } from "node:fs";
import fc from "fast-check";
import { beforeAll, describe, expect, it } from "vitest";
import { type Category, type Declaration, FIRST } from "./registry.ts";
import { type Outcome, runSequence } from "./sequence.ts";
import type { Defect, Person, Step } from "./state.ts";
import { ADAPTERS, type AdapterName } from "./world.ts";

// A model of what Bounda promises of personal data, against an app:
//   - a read model rebuilt is the one that was live;
//   - what a forgetting destroyed is read by nothing again: no event, read model, snapshot, command
//     stored, dead letter nor export, after a restore too;
//   - nothing is destroyed that the database accepted to keep, until the change is accepted;
//   - what a forgetting kept is read only by a query that names a basis.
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
);

const STEP: fc.Arbitrary<Step> = fc.oneof(
  stepOf(9, fc.constantFrom("invoice", "invoice", "file", "register", "visit", "remind"), {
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
  stepOf(1, "restrict", { who: PERSON, only: fc.constantFrom("contact", "records", null) }),
  stepOf(1, "lift", { who: PERSON }),
  stepOf(1, "redact", { who: PERSON, nth: fc.nat({ max: 7 }) }),
  stepOf(1, "rebuild", { readModel: fc.constantFrom("entries", "accounts") }),
  stepOf(4, "deploy", { change: CHANGE }),
  stepOf(3, "accept"),
  // Past nothing, past the shortest retentions, past those of a year and past every one.
  stepOf(3, "wait", { days: fc.constantFrom(1, 1, 31, 31, 400, 2200) }),
  stepOf(1, "backUp"),
  stepOf(2, "restore"),
);

const ENV = "BOUNDA_GUARANTEES_";
const env = (name: string): string | undefined => process.env[`${ENV}${name}`];

// Every run draws the same sequences unless told otherwise, so a pull request fails for what it
// changes; `.github/workflows/guarantees.yml` searches new ones every night. A failure prints the
// shortest sequence that still fails: `BOUNDA_GUARANTEES_REPLAY='[…]'` runs it alone, with
// `BOUNDA_GUARANTEES_LOG=1` for what the app logged, `BOUNDA_GUARANTEES_SEED`, `_RUNS`, `_LENGTH`
// and `_SECONDS`, of each adapter, search elsewhere, and `_REPORT` names a file the result is
// written to as Markdown. Pin what is found, in `PINNED` once fixed.
const SEED = Number(env("SEED") ?? 20_261_219);
const RUNS: Readonly<Record<AdapterName, number>> = { memory: 60, sqlite: 40 };
// A third of what is drawn has nothing to do where it falls, as an `accept` with nothing waiting.
const LENGTH = Number(env("LENGTH") ?? 18);
const TIMEOUT_MS = 600_000;

const report = (markdown: string): void => {
  const file = env("REPORT");
  if (file !== undefined) appendFileSync(file, `${markdown}\n\n`);
};

const told = ({ trace, violations }: Outcome): string => [...trace, "", ...violations].join("\n");

// What a sequence breaks, `null` for nothing.
const broken = async (adapter: AdapterName, steps: readonly Step[]): Promise<string | null> => {
  try {
    const outcome = await runSequence({ adapter, steps });
    return outcome.violations.length === 0 ? null : told(outcome);
  } catch (error) {
    return error instanceof Error ? (error.stack ?? error.message) : String(error);
  }
};

// Leaves out every step the sequence breaks a promise without, halves first. fast-check would
// shrink it within the time of the search, and stop midway.
const shortest = async (adapter: AdapterName, steps: readonly Step[]) => {
  let left = steps;
  let size = Math.ceil(left.length / 2);
  while (size > 0) {
    const before = left.length;
    for (let end = left.length; end > 0; end -= size) {
      const without = [...left.slice(0, Math.max(end - size, 0)), ...left.slice(end)];
      if ((await broken(adapter, without)) !== null) left = without;
    }
    if (size > 1) size = Math.ceil(size / 2);
    else if (left.length === before) size = 0;
  }
  return left;
};

const brokenBy = (adapter: AdapterName, steps: readonly Step[], why: string) => {
  const sequence = JSON.stringify(steps);
  return [
    `### A promise broken on \`${adapter}\``,
    `Seed \`${SEED}\`, shrunk to ${steps.length} steps:`,
    ["```json", ...steps.map((step) => JSON.stringify(step)), "```"].join("\n"),
    ["```text", why, "```"].join("\n"),
    "Replay it, from the repository's root:",
    [
      "```sh",
      `${ENV}REPLAY='${sequence}' pnpm --filter @bounda-dev/core exec vitest run src/kernel/personal-data/guarantees-model -t 'a sequence replayed'`,
      "```",
    ].join("\n"),
  ].join("\n\n");
};

// Stryker runs the pinned sequences alone: a run of the random ones for every mutant costs more
// than the mutants they would add.
describe.skipIf(env("REPLAY") !== undefined || process.env.STRYKER_MUTATOR_WORKER !== undefined)(
  "random sequences",
  () => {
    it.each(ADAPTERS)(
      "keep what is promised of personal data, on %s",
      async (adapter) => {
        const seconds = env("SECONDS");
        const result = await fc.check(
          fc.asyncProperty(
            fc.array(STEP, { minLength: 1, maxLength: LENGTH, size: "max" }),
            async (steps) => {
              const why = await broken(adapter, steps);
              if (why !== null) throw new Error(why);
            },
          ),
          {
            seed: SEED,
            endOnFailure: true,
            numRuns: Number(env("RUNS") ?? RUNS[adapter]),
            ...(seconds === undefined ? {} : { interruptAfterTimeLimit: Number(seconds) * 1_000 }),
          },
        );
        const found = result.counterexample?.[0];
        if (found === undefined) {
          report(
            `${result.numRuns} sequences kept every promise on \`${adapter}\`, seed \`${SEED}\`.`,
          );
          return;
        }
        const steps = await shortest(adapter, found);
        const why = brokenBy(adapter, steps, (await broken(adapter, steps)) ?? "");
        report(why);
        throw new Error(why);
      },
      TIMEOUT_MS,
    );
  },
);

interface Pinned {
  readonly name: string;
  readonly steps: readonly Step[];
  readonly adapters?: readonly AdapterName[];
  readonly declaration?: Declaration;
}

const by = <Do extends "register" | "invoice" | "file" | "visit" | "remind" | "lift">(
  what: Do,
  who: Person = "ana",
) => ({ do: what, who });
const forget = (only: readonly Category[] | null = null, objection = false): Step => ({
  do: "forget",
  who: "ana",
  only,
  objection,
});
const deploy = (change: Partial<Declaration>): Step => ({ do: "deploy", change });
const wait = (days: number): Step => ({ do: "wait", days });

// Each reaches a promise by the shortest way: what a change that broke it would fail first, and
// what Stryker runs.
const PINNED: readonly Pinned[] = [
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
];

describe.skipIf(env("REPLAY") !== undefined)("a sequence pinned", () => {
  describe.each(PINNED)("$name", ({ steps, adapters = ADAPTERS, declaration }) => {
    it.each(adapters)("on %s", async (adapter) => {
      const outcome = await runSequence({ adapter, steps, ...(declaration && { declaration }) });
      expect(outcome.violations, told(outcome)).toEqual([]);
      expect(outcome.taken).toBe(steps.length);
    });
  });
});

interface PinnedDefect extends Pinned {
  readonly defect: Defect;
}

const DEFECTS: readonly PinnedDefect[] = [
  {
    defect: "PD1",
    name: "a field marked after a forgetting kept its category is kept as the rest of it",
    declaration: { ...FIRST, address: null },
    steps: [by("invoice"), forget(), deploy({ address: "invoices" })],
  },
  {
    defect: "PD2",
    name: "a row written whole keeps out of sight what a forgetting kept of it",
    steps: [by("invoice"), forget(), by("invoice"), by("visit")],
  },
  {
    defect: "PD18",
    name: "a field moved between categories a law keeps alike, after a forgetting, is kept",
    steps: [by("invoice"), forget(), deploy({ address: "contracts" })],
  },
  {
    defect: "kept data moved in force",
    name: "a field moved after a forgetting that kept it is still read only on a basis",
    steps: [by("invoice"), forget(["records"]), deploy({ address: "contracts" })],
  },
  {
    defect: "restriction holds other retentions",
    name: "a category restricted leaves the others to their own retention",
    steps: [by("invoice"), { do: "restrict", who: "ana", only: "records" }, wait(400)],
  },
  {
    defect: "second snapshot",
    name: "a customer with data in two categories is snapshotted again",
    adapters: ["sqlite"],
    steps: [by("register"), by("register"), by("register"), by("register")],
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
        expect(outcome.taken, told(outcome)).toBe(steps.length);
      });

      it.fails(name, () => {
        expect(outcome.violations).toEqual([]);
      });
    });
  });
});

describe.runIf(env("REPLAY") !== undefined)("a sequence replayed", () => {
  it.each(ADAPTERS)("keeps what is promised of personal data, on %s", async (adapter) => {
    const why = await broken(adapter, JSON.parse(env("REPLAY") ?? "[]") as readonly Step[]);
    if (why !== null) throw new Error(why);
  });
});
