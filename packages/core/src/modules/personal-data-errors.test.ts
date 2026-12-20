import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const REPO = join(import.meta.dirname, "../../../..");
// With `/` on Windows too, as TypeScript reads a path.
const PERSONAL_DATA = join(import.meta.dirname, "personal-data.ts").replaceAll("\\", "/");
const SAID = 'retention: "1y", purposes: ["Serve them"], sources: ["data-subject"]';
const CONTRACT = `basis: "contract", ${SAID}`;
const ON_CONSENT = 'special: { condition: "explicit-consent" }';
const BY_LAW = 'criminal: { authority: "law" }';

// What each category of `bounda.personal-data.ts` declares, by the case it stands for.
const CATEGORIES = {
  unheld: `{ ${CONTRACT} }`,
  misspelled: `{ ${CONTRACT}, holds: ["identifiers", "helth"] }`,
  unconditioned: `{ ${CONTRACT}, holds: ["identifiers", "health"] }`,
  whim: `{ ${CONTRACT}, holds: ["health"], special: { condition: "whim" } }`,
  unauthorised: `{ ${CONTRACT}, holds: ["criminal-records", "identifiers"] }`,
  court: `{ ${CONTRACT}, holds: ["criminal-records"], criminal: { authority: "court" } }`,
  neither: `{ ${CONTRACT}, holds: ["health", "criminal-records"] }`,
  conditionAlone: `{ ${CONTRACT}, holds: ["health", "criminal-records"], ${ON_CONSENT} }`,
  authorityAlone: `{ ${CONTRACT}, holds: ["health", "criminal-records"], ${BY_LAW} }`,
  unbased: `{ ${SAID}, holds: ["identifiers"] }`,
  baseless: `{ basis: "whim", ${SAID}, holds: ["health"], ${ON_CONSENT} }`,
  unbounded: `{ basis: "contract", purposes: ["Serve them"], sources: ["data-subject"], holds: ["criminal-records"], ${BY_LAW} }`,
  overspelled: `{ ${CONTRACT}, holds: ["identifiers"], retird: true }`,
  accepted: `{ ${CONTRACT}, holds: ["criminal-records", "health"], ${ON_CONSENT}, ${BY_LAW} }`,
} as const;

interface CompileError {
  // What the error underlines, to the end of its word.
  readonly at: string;
  // The deepest line of its message, which says what is wrong with what is declared.
  readonly says: string;
}

const errors = new Map<string, readonly CompileError[]>();
let directory: string;

const compile = (project: string): Promise<string> =>
  new Promise((resolve) => {
    execFile(
      process.execPath,
      [join(REPO, "node_modules/typescript/bin/tsc"), "--pretty", "false", "-p", project],
      (_, stdout) => resolve(stdout),
    );
  });

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "bounda-personal-data-errors-"));
  const lines = [
    'import type { PersonalDataCategories } from "@bounda-dev/core";',
    ...Object.entries(CATEGORIES).map(
      ([name, category]) =>
        `export const of_${name} = { ${name}: ${category} } satisfies PersonalDataCategories;`,
    ),
  ];
  await writeFile(join(directory, "declared.ts"), lines.join("\n"));
  await writeFile(
    join(directory, "tsconfig.json"),
    JSON.stringify({
      extends: join(REPO, "tsconfig.base.json"),
      compilerOptions: {
        isolatedDeclarations: false,
        declaration: false,
        paths: { "@bounda-dev/core": [PERSONAL_DATA] },
      },
      include: ["declared.ts"],
    }),
  );
  const names = Object.keys(CATEGORIES);
  const output = await compile(join(directory, "tsconfig.json"));
  // Each error starts with where it is, the lines that go deeper indented under it.
  for (const error of output.trim().split(/\r?\n(?! )/)) {
    const [first = "", ...deeper] = error.split(/\r?\n/);
    const [, row, column, message = first] =
      /declared\.ts\((\d+),(\d+)\): error TS\d+: (.*)$/.exec(first) ?? [];
    const name = names[Number(row) - 2] ?? first;
    const [at = ""] =
      /^"?[\w-]+"?/.exec(lines[Number(row) - 1]?.slice(Number(column) - 1) ?? "") ?? [];
    const says = (deeper.at(-1) ?? message).trim();
    errors.set(name, [...(errors.get(name) ?? []), { at, says }]);
  }
});

afterAll(() => rm(directory, { recursive: true, force: true }));

describe("what the compiler says of a category of bounda.personal-data.ts", () => {
  const missing = (property: string) => new RegExp(`^Property '${property}' is missing in type`);

  it.each([
    ["holds, when it does not say what it holds", "unheld", "unheld", missing("holds")],
    ["the basis it leaves out", "unbased", "unbased", missing("basis")],
    ["the retention it leaves out", "unbounded", "unbounded", missing("retention")],
    [
      "the condition of special categories of data",
      "unconditioned",
      "unconditioned",
      missing("special"),
    ],
    ["the authority of criminal data", "unauthorised", "unauthorised", missing("criminal")],
    ["the authority beside the condition", "conditionAlone", "conditionAlone", missing("criminal")],
    ["the condition beside the authority", "authorityAlone", "authorityAlone", missing("special")],
    [
      "both, when it holds both kinds of data",
      "neither",
      "neither",
      /is missing the following properties from type '.*': special, criminal$/,
    ],
    [
      "the kind it misspells",
      "misspelled",
      '"helth"',
      /^Type '"helth"' is not assignable to type 'PersonalDataKind'\. Did you mean '"health"'\?$/,
    ],
    [
      "a condition article 9(2) does not name",
      "whim",
      "condition",
      /^Type '"whim"' is not assignable to type 'SpecialCategoryCondition'\.$/,
    ],
    [
      "an authority article 10 does not name",
      "court",
      "authority",
      /^Type '"court"' is not assignable to type 'CriminalDataAuthority'\.$/,
    ],
    [
      "a basis article 6 does not name",
      "baseless",
      "basis",
      /^Type '"whim"' is not assignable to type '\{ readonly gdpr: LegalBasis; \} \| LegalBasis'\.$/,
    ],
    ["a property it misspells", "overspelled", "retird", /Did you mean to write 'retired'\?$/],
  ])("names %s, where it is wrong", (_, category, at, says) => {
    expect(errors.get(category)).toEqual([{ at, says: expect.stringMatching(says) }]);
  });

  it("says nothing of one that gives what it holds asks for", () => {
    expect([...errors.keys()]).toEqual(
      Object.keys(CATEGORIES).filter((category) => category !== "accepted"),
    );
  });
});
