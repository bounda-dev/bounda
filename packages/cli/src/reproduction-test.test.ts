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
    ports: "resolve",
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

describe("reproductionTest", () => {
  it("leaves a place for what each port answered, by the aggregate that has it", () => {
    const source = sourceOf(
      captured({
        status: "ports",
        ports: ["order.mailer.batch.send", "order.notifier", "stock.finder.find"],
        when: null,
      }),
    );
    expect(source).toContain(
      [
        "    ports: {",
        "      order: {",
        "        // mailer: { batch.send }",
        "        // notifier",
        "      },",
        "      stock: {",
        "        // finder: { find }",
        "      },",
        "    },",
      ].join("\n"),
    );
  });

  it("gives no port when those of the capture are enough", () => {
    for (const when of ["resolve", "reject"] as const) {
      const source = sourceOf(captured({ status: "ports", ports: ["order.mailer"], when }));
      expect(source).toContain("createTestApp({ registry, reproduction });");
    }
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
