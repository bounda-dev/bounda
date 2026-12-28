import type { CapturedFailure, ReproductionOutcome } from "@bounda-dev/core";
import { describe, expect, it } from "vitest";
import { formatOutcome, isCapturedFailure, reproductionTest } from "./reproduction-test.ts";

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

const sourceOf = (failure: CapturedFailure, isOnCloudflare = false): string =>
  reproductionTest({
    captured: failure,
    registryPath: "../.bounda/registry.ts",
    reproductionPath: "./a.json",
    isOnCloudflare,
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

  it("gives the Worker's env to a test that runs in workerd", () => {
    const written = sourceOf(captured({ status: "repeats" }), true);
    expect(written).toContain('import { env } from "cloudflare:workers";\n');
    expect(written).toContain("createTestApp({ registry, reproduction, env });");
    const unanswered = sourceOf(captured({ status: "ports", ports: ["a.b"], when: null }), true);
    expect(unanswered).toContain("    reproduction,\n    env,\n    ports: {\n");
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
        "It may depend on something no event holds, or on a personal value quoted in another field, which the file replaces.",
      ],
    ],
  ] as const)("says what %j leaves to whoever runs the test", (outcome, said) => {
    expect(formatOutcome(captured(outcome))).toEqual(said);
  });
});

describe("isCapturedFailure", () => {
  const failure = captured({ status: "ports", ports: ["a.b"], when: "reject" });

  it.each([
    { status: "repeats" },
    { status: "unconfirmed", ports: [] },
    { status: "ports", ports: ["a.b"], when: null },
    { status: "differs", error: null, ports: [] },
    { status: "differs", error: { errorName: "Error" }, ports: [] },
  ] as const)("takes the file of a capture that %j", (outcome) => {
    expect(isCapturedFailure(JSON.parse(JSON.stringify(captured(outcome))))).toBe(true);
  });

  it.each([
    ["nothing", null],
    ["the reproduction alone", failure.reproduction],
    ["another file", { ...failure, reproduction: { ...failure.reproduction, format: "other" } }],
    ["no letter", { ...failure, reproduction: { ...failure.reproduction, letter: null } }],
    [
      "a letter without its handler",
      {
        ...failure,
        reproduction: {
          ...failure.reproduction,
          letter: { ...failure.reproduction.letter, handler: undefined },
        },
      },
    ],
    ["no outcome", { ...failure, outcome: undefined }],
    ["an outcome it does not know", { ...failure, outcome: { status: "other" } }],
    ["ports that are none", { ...failure, outcome: { status: "unconfirmed", ports: [1] } }],
    [
      "a port that is code",
      {
        ...failure,
        outcome: { status: "ports", ports: ["x: (() => process.exit())(), y.z"], when: null },
      },
    ],
    ["an unknown when", { ...failure, outcome: { status: "ports", ports: [], when: "never" } }],
    ["an error that is none", { ...failure, outcome: { status: "differs", error: 1, ports: [] } }],
    ["no personal fields", { ...failure, personal: undefined }],
  ])("refuses %s", (_, value) => {
    expect(isCapturedFailure(value)).toBe(false);
  });
});
