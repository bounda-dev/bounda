import type { CapturedFailure } from "@bounda-dev/core";

export interface ReproductionTestArgs {
  readonly captured: CapturedFailure;
  // As the test imports them, relative to it.
  readonly registryPath: string;
  readonly reproductionPath: string;
  // Its tests run in workerd, where an implementation's `create` takes the Worker's `env`.
  readonly isOnCloudflare: boolean;
}

export interface ReproductionTestFunction {
  (args: ReproductionTestArgs): string;
}

export interface FormatOutcomeFunction {
  (captured: Pick<CapturedFailure, "outcome" | "personal" | "reproduction">): readonly string[];
}

interface Identity {
  readonly errorName: string;
  readonly errorCode?: string | undefined;
}

// The app chose the names in it, and a line break would end the comment it is written in.
const inOneLine = (text: string): string => text.replaceAll(/\s+/g, " ");

const labelOf = ({ errorName, errorCode }: Identity): string =>
  `${errorName}${errorCode === undefined ? "" : ` (${errorCode})`}`;

const listed = (names: readonly string[]): string => names.join(", ");

/**
 * How the failure repeats on what was captured, and what is left to whoever runs the test.
 */
export const formatOutcome: FormatOutcomeFunction = ({ outcome, personal, reproduction }) => {
  const label = labelOf(reproduction.letter);
  switch (outcome.status) {
    case "repeats":
      return [`It fails as the handler did: ${label}.`];
    case "unconfirmed":
      return [
        `It fails with ${label}, as the handler did. The message it failed with can no longer be read, so it may be another failure.`,
      ];
    case "ports": {
      const ports = listed(outcome.ports);
      if (outcome.when === "resolve") {
        return [
          `It fails as the handler did, ${label}, when these ports answer nothing: ${ports}.`,
        ];
      }
      if (outcome.when === "reject") {
        return [`It fails as the handler did, ${label}, when these ports fail with it: ${ports}.`];
      }
      return [
        `The handler failed with ${label} for what these ports answered, which is not stored: ${ports}.`,
        "Write what they answered in the test.",
      ];
    }
    case "differs":
      return [
        outcome.error === null
          ? `It does not fail: the handler failed with ${label}, and goes through on what was captured.`
          : `It fails with ${labelOf(outcome.error)}, and the handler failed with ${label}.`,
        ...(outcome.ports.length === 0
          ? []
          : [
              `It may depend on a value of these ports, which no double has: ${listed(outcome.ports)}.`,
            ]),
        ...(personal.length === 0
          ? [
              "It may depend on something no event holds, or on a personal value quoted in another field, which the file replaces.",
            ]
          : [
              `It may depend on the exact value of a field the file replaces: ${listed(personal)}.`,
            ]),
      ];
  }
};

// Where to write what the ports answered: the others keep the doubles the failure was captured with.
const answersSource = (ports: readonly string[]): string => {
  const byOwner = new Map<string, string[]>();
  for (const port of ports) {
    // An owner and a port are names of files, so neither has a dot; what is called of one may.
    const [owner = "", name = "", ...called] = port.split(".");
    const rows = byOwner.get(owner) ?? [];
    rows.push(
      inOneLine(called.length === 0 ? `// ${name}` : `// ${name}: { ${called.join(".")} }`),
    );
    byOwner.set(owner, rows);
  }
  const owners = [...byOwner].flatMap(([owner, rows]) => [
    `      ${owner}: {`,
    ...rows.map((row) => `        ${row}`),
    "      },",
  ]);
  return ["    ports: {", ...owners, "    },"].join("\n");
};

// A scheduled command is its own handler, and what a deadline delivers is no event of the app.
const titleOf = ({
  handler,
  eventType,
  kind,
}: CapturedFailure["reproduction"]["letter"]): string => {
  if (kind === "scheduled") return `${handler} runs when it is due`;
  return `${handler} handles ${eventType === "bounda.ProcessDeadline" ? "its deadline" : eventType}`;
};

/**
 * The test that repeats a captured failure, in Vitest.
 */
export const reproductionTest: ReproductionTestFunction = ({
  captured,
  registryPath,
  reproductionPath,
  isOnCloudflare,
}) => {
  const { reproduction, outcome } = captured;
  const isUnanswered = outcome.status === "ports" && outcome.when === null;
  const given = ["registry", "reproduction", ...(isOnCloudflare ? ["env"] : [])];
  return [
    ...(isOnCloudflare ? ['import { env } from "cloudflare:workers";'] : []),
    'import { createTestApp } from "@bounda-dev/core/testing";',
    'import { it } from "vitest";',
    // Its name ends in `.ts`, which TypeScript refuses in a project that does not allow it.
    "// @ts-ignore",
    `import { registry } from ${JSON.stringify(registryPath)};`,
    `import reproduction from ${JSON.stringify(reproductionPath)} with { type: "json" };`,
    "",
    ...formatOutcome(captured).map((note) => `// ${inOneLine(note)}`),
    `it(${JSON.stringify(titleOf(reproduction.letter))}, async () => {`,
    isUnanswered
      ? [
          "  const { app } = await createTestApp({",
          ...given.map((name) => `    ${name},`),
          answersSource(outcome.ports),
          "  });",
        ].join("\n")
      : `  const { app } = await createTestApp({ ${given.join(", ")} });`,
    "  try {",
    "    await app.deadLetters.retry(reproduction.letter.id);",
    "  } finally {",
    "    await app.stop();",
    "  }",
    "});",
    "",
  ].join("\n");
};

export interface IsCapturedFailureFunction {
  (value: unknown): value is CapturedFailure;
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null;

const areTexts = (value: unknown): boolean =>
  Array.isArray(value) && value.every((each) => typeof each === "string");

const isIdentity = (value: unknown): boolean =>
  isRecord(value) && typeof value.errorName === "string";

// `order.mailer.send`: the aggregate or read model is written in the test as code.
const PORT = /^[A-Za-z_$][\w$]*\.[A-Za-z_$]/;

const arePorts = (value: unknown): boolean =>
  areTexts(value) && (value as readonly string[]).every((port) => PORT.test(port));

const isOutcome = (value: unknown): boolean => {
  if (!isRecord(value)) return false;
  switch (value.status) {
    case "repeats":
      return true;
    case "unconfirmed":
      return arePorts(value.ports);
    case "ports":
      return (
        arePorts(value.ports) &&
        (value.when === null || value.when === "resolve" || value.when === "reject")
      );
    case "differs":
      return arePorts(value.ports) && (value.error === null || isIdentity(value.error));
    default:
      return false;
  }
};

/**
 * Whether a file holds what `captureReproduction` answered, as far as writing its test reads it:
 * the test app checks the rest.
 */
export const isCapturedFailure: IsCapturedFailureFunction = (value): value is CapturedFailure => {
  if (!isRecord(value) || !isRecord(value.reproduction)) return false;
  const { format, letter } = value.reproduction;
  return (
    format === "bounda-reproduction" &&
    isIdentity(letter) &&
    isRecord(letter) &&
    areTexts([letter.id, letter.kind, letter.handler, letter.eventType]) &&
    isOutcome(value.outcome) &&
    areTexts(value.personal)
  );
};
