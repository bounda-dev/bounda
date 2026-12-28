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

const GIVEN_ANYWAY = "The handler reads these ports and calls nothing of them";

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
        "Write their answers in the test.",
      ];
    }
    case "differs":
      return [
        outcome.error === null
          ? `It does not fail: the handler failed with ${label}, and goes through on what was captured.`
          : `It fails with ${labelOf(outcome.error)}, and the handler failed with ${label}.`,
        ...(personal.length === 0
          ? ["It may depend on something no event holds."]
          : [
              `It may depend on the exact value of a personal field, which the file does not hold: ${listed(personal)}.`,
            ]),
      ];
  }
};

interface Double {
  isCalled: boolean;
  readonly members: Map<string, Double>;
}

const createDouble = (): Double => ({ isCalled: false, members: new Map() });

// `payment.gateway.refund`: the ports by owner, then by name, then what the handler used of each.
const doublesOf = (ports: readonly string[]): Double => {
  const all = createDouble();
  for (const port of ports) {
    let at = all;
    for (const key of port.split(".")) {
      const next = at.members.get(key) ?? createDouble();
      at.members.set(key, next);
      at = next;
    }
    at.isCalled = true;
  }
  return all;
};

const INDENT = "  ";
const keyOf = (name: string): string =>
  /^[\p{ID_Start}$_][\p{ID_Continue}$]*$/u.test(name) ? name : JSON.stringify(name);

const objectOf = (
  { members }: Double,
  depth: number,
  sourceOf: (member: Double, depth: number) => string,
): string => {
  const inside = INDENT.repeat(depth + 1);
  const rows = [...members].map(
    ([name, member]) => `${inside}${keyOf(name)}: ${sourceOf(member, depth + 1)},\n`,
  );
  return `{\n${rows.join("")}${INDENT.repeat(depth)}}`;
};

const doubleSource = (double: Double, depth: number): string => {
  if (double.members.size === 0) return "answer";
  const object = objectOf(double, depth, doubleSource);
  return double.isCalled ? `Object.assign(async () => answer(), ${object})` : object;
};

// Only what the handler used of each port is given, so its type is not the port's.
const portSource = (double: Double, depth: number): string =>
  `${doubleSource(double, depth)} as never`;

// A scheduled command is its own handler, and what a deadline delivers is no event of the app.
const titleOf = ({
  handler,
  eventType,
  kind,
}: CapturedFailure["reproduction"]["letter"]): string => {
  if (kind === "scheduled") return `${handler} runs when it is due`;
  return `${handler} handles ${eventType === "bounda.ProcessDeadline" ? "its deadline" : eventType}`;
};

const answerSource = ({ letter }: CapturedFailure["reproduction"], isRejected: boolean): string =>
  isRejected
    ? [
        "const answer = async () => {",
        `  throw Object.assign(new Error("The port failed"), { name: ${JSON.stringify(letter.errorName)} });`,
        "};",
      ].join("\n")
    : "const answer = async () => undefined;";

/**
 * The test that repeats a captured failure, in Vitest.
 */
export const reproductionTest: ReproductionTestFunction = ({
  captured,
  registryPath,
  reproductionPath,
}) => {
  const { reproduction, outcome } = captured;
  const ports = "ports" in outcome ? outcome.ports : [];
  const notes = [
    ...formatOutcome(captured),
    ...(ports.length > 0 && outcome.status !== "ports"
      ? [`${GIVEN_ANYWAY}: ${listed(ports)}.`]
      : []),
  ];
  const isRejected = outcome.status === "ports" && outcome.when === "reject";
  return [
    'import { createTestApp } from "@bounda-dev/core/testing";',
    'import { it } from "vitest";',
    `import { registry } from ${JSON.stringify(registryPath)};`,
    `import reproduction from ${JSON.stringify(reproductionPath)} with { type: "json" };`,
    "",
    ...(ports.length === 0 ? [] : [answerSource(reproduction, isRejected), ""]),
    ...notes.map((note) => `// ${note}`),
    `it(${JSON.stringify(titleOf(reproduction.letter))}, async () => {`,
    ports.length === 0
      ? "  const { app } = await createTestApp({ registry, reproduction });"
      : [
          "  const { app } = await createTestApp({",
          "    registry,",
          "    reproduction,",
          `    ports: ${objectOf(doublesOf(ports), 2, (owner, depth) => objectOf(owner, depth, portSource))},`,
          "  });",
        ].join("\n"),
    "  try {",
    "    await app.deadLetters.retry(reproduction.letter.id);",
    "  } finally {",
    "    await app.stop();",
    "  }",
    "});",
    "",
  ].join("\n");
};
