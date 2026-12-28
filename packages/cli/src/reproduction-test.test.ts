import type { CapturedFailure, ReproductionOutcome } from "@bounda-dev/core";
import { describe, expect, it } from "vitest";
import { formatOutcome, reproductionTest } from "./reproduction-test.ts";

const captured = (
  outcome: ReproductionOutcome,
  { errorName = "Error", personal = [] }: { errorName?: string; personal?: string[] } = {},
): CapturedFailure => ({
  reproduction: {
    format: "bounda-reproduction",
    version: 1,
    letter: {
      id: "letter-1",
      kind: "policy",
      handler: "order.notifyOnOrderPlaced",
      eventId: "event-1",
      eventType: "OrderPlaced",
      aggregateType: "order",
      aggregateId: "o-1",
      errorType: "terminal",
      errorName,
      attempts: 1,
      firstFailedAt: "2026-01-01T00:00:00.000Z",
      lastFailedAt: "2026-01-01T00:00:00.000Z",
    },
    events: [],
  },
  outcome,
  personal,
});

const sourceOf = (failure: CapturedFailure): string =>
  reproductionTest({
    captured: failure,
    registryPath: "../.bounda/registry.ts",
    reproductionPath: "./a.json",
  });

// What the test gives as `ports`, evaluated: the types go, and `answer` is the one given.
const portsOf = (source: string, answer: () => unknown): unknown => {
  const literal = /^ {4}ports: (\{.*?^ {4}\}),$/ms.exec(source)?.[1];
  if (literal === undefined) throw new Error("the test gives no ports");
  return new Function("answer", `return ${literal.replaceAll(" as never", "")};`)(answer);
};

describe("reproductionTest", () => {
  it("gives each port what the handler used of it, a function with members of its own included", () => {
    const answer = (): string => "answered";
    const source = sourceOf(
      captured({
        status: "ports",
        ports: ["order.mailer", "order.mailer.batch.send", "order.my-port.do", "stock.finder"],
        when: "resolve",
      }),
    );
    const ports = portsOf(source, answer) as {
      readonly order: Readonly<Record<string, unknown>>;
      readonly stock: unknown;
    };
    expect(ports).toEqual({
      order: { mailer: expect.any(Function), "my-port": { do: answer } },
      stock: { finder: answer },
    });
    expect({ ...(ports.order.mailer as object) }).toEqual({ batch: { send: answer } });
    expect(source).toContain("const answer = async () => undefined;");
  });

  it("has the ports fail with an error of the class the handler failed with", () => {
    const source = sourceOf(
      captured(
        { status: "ports", ports: ["order.mailer"], when: "reject" },
        { errorName: 'Smtp"Error' },
      ),
    );
    expect(source).toContain('{ name: "Smtp\\"Error" }');
  });

  it("keeps in one comment line whatever name the error was thrown with", () => {
    const source = sourceOf(captured({ status: "repeats" }, { errorName: "Odd\nprocess.exit()" }));
    expect(source).toContain("// It fails as the handler did: Odd process.exit().\n");
  });

  it("names the test after what failed", () => {
    const failure = captured({ status: "repeats" });
    const titled = (letter: Partial<CapturedFailure["reproduction"]["letter"]>): string =>
      sourceOf({
        ...failure,
        reproduction: {
          ...failure.reproduction,
          letter: { ...failure.reproduction.letter, ...letter },
        },
      });
    expect(titled({})).toContain('it("order.notifyOnOrderPlaced handles OrderPlaced", async');
    expect(
      titled({ kind: "process", handler: "order.payment", eventType: "bounda.ProcessDeadline" }),
    ).toContain('it("order.payment handles its deadline", async');
    expect(
      titled({ kind: "scheduled", handler: "SendReminder", eventType: "SendReminder" }),
    ).toContain('it("SendReminder runs when it is due", async');
  });

  it("gives the ports the handler only reads, and says so", () => {
    for (const outcome of [
      { status: "unconfirmed", ports: ["order.mailer"] },
      { status: "differs", error: null, ports: ["order.mailer"] },
    ] as const) {
      const source = sourceOf(captured(outcome));
      expect(source).toContain(
        "// The handler reads these ports and calls nothing of them: order.mailer.\n",
      );
      expect(source).toContain("mailer: answer as never,");
    }
  });
});

describe("formatOutcome", () => {
  it.each([
    [
      { status: "unconfirmed", ports: [] },
      [
        "It fails with Error, as the handler did. The message it failed with can no longer be read, so it may be another failure.",
      ],
    ],
    [
      { status: "ports", ports: ["a.b", "c.d"], when: "resolve" },
      ["It fails as the handler did, Error, when these ports answer nothing: a.b, c.d."],
    ],
    [
      {
        status: "differs",
        error: { errorName: "NotFoundError", errorCode: "NOT_FOUND" },
        ports: [],
      },
      [
        "It fails with NotFoundError (NOT_FOUND), and the handler failed with Error.",
        "It may depend on something no event holds.",
      ],
    ],
  ] as const)("says what %j leaves to whoever runs the test", (outcome, said) => {
    expect(formatOutcome(captured(outcome))).toEqual(said);
  });
});
