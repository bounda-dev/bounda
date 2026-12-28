import type { CapturedFailure } from "@bounda-dev/core";

export interface ReproductionTestArgs {
  readonly captured: CapturedFailure;
  // As the test imports them, relative to it.
  readonly registryPath: string;
  readonly reproductionPath: string;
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

const labelOf = ({ errorName, errorCode }: Identity): string =>
  // Whatever threw it chose its name, and a line break would end the comment it is written in.
  `${errorName}${errorCode === undefined ? "" : ` (${errorCode})`}`.replaceAll(/\s+/g, " ");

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
          ? ["It may depend on something no event holds."]
          : [
              `It may depend on the exact value of a personal field, which the file does not hold: ${listed(personal)}.`,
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
    rows.push(called.length === 0 ? `// ${name}` : `// ${name}: { ${called.join(".")} }`);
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
}) => {
  const { reproduction, outcome } = captured;
  const isUnanswered = outcome.status === "ports" && outcome.when === null;
  return [
    'import { createTestApp } from "@bounda-dev/core/testing";',
    'import { it } from "vitest";',
    `import { registry } from ${JSON.stringify(registryPath)};`,
    `import reproduction from ${JSON.stringify(reproductionPath)} with { type: "json" };`,
    "",
    ...formatOutcome(captured).map((note) => `// ${note}`),
    `it(${JSON.stringify(titleOf(reproduction.letter))}, async () => {`,
    isUnanswered
      ? [
          "  const { app } = await createTestApp({",
          "    registry,",
          "    reproduction,",
          answersSource(outcome.ports),
          "  });",
        ].join("\n")
      : "  const { app } = await createTestApp({ registry, reproduction });",
    "  try {",
    "    await app.deadLetters.retry(reproduction.letter.id);",
    "  } finally {",
    "    await app.stop();",
    "  }",
    "});",
    "",
  ].join("\n");
};
