import {
  ConfigurationError,
  type Consistency,
  MAX_ACTOR_LENGTH,
  ValidationError,
} from "@bounda-dev/core";
import { describe, expect, it } from "vitest";
import { connect } from "../src/client.ts";
import type { registry } from "./app.ts";
import { recordingStub } from "./recording-stub.ts";

const redacted = {
  aggregateType: "order",
  aggregateId: "o-1",
  type: "OrderPlaced",
  id: "e-1",
  fields: ["note"],
} as const;

describe("connect", () => {
  it("sends every command with its consistency, read-your-writes unless told otherwise", async () => {
    const eventual = recordingStub();
    await connect<typeof registry>(eventual.stub, { consistency: "eventual" }).commands.payOrder(
      { orderId: "o-1" },
      { correlationId: "c-1" },
    );
    expect(eventual.commands).toEqual([
      ["payOrder", { orderId: "o-1" }, { correlationId: "c-1" }, "eventual", undefined],
    ]);

    const byDefault = recordingStub();
    await connect<typeof registry>(byDefault.stub).commands.payOrder({ orderId: "o-1" });
    expect(byDefault.commands).toEqual([
      ["payOrder", { orderId: "o-1" }, undefined, "read-your-writes", undefined],
    ]);
  });

  it("forgets a person, restricts their processing, lifts it and redacts with the same consistency as its commands", async () => {
    const eventual = recordingStub();
    const soon = connect<typeof registry>(eventual.stub, { consistency: "eventual" });
    await soon.forget("c-1");
    await soon.forget("c-1", { categories: ["default"] });
    await soon.restrict("c-1", { ground: "accuracy-contested" });
    await soon.unrestrict("c-1", { notice: "given" });
    await soon.redact("c-1", { events: [redacted] });
    const byDefault = recordingStub();
    const store = connect<typeof registry>(byDefault.stub);
    await store.forget("c-2");
    await store.restrict("c-2", { ground: "accuracy-contested" });
    await store.unrestrict("c-2", { notice: "given" });
    await store.redact("c-2", { events: [redacted] });
    expect([eventual.forgets, byDefault.forgets]).toEqual([
      [
        ["c-1", "eventual", undefined, undefined],
        ["c-1", "eventual", undefined, { categories: ["default"] }],
        ["restrict", "c-1", "eventual", undefined, { ground: "accuracy-contested" }],
        ["unrestrict", "c-1", "eventual", undefined, { notice: "given" }],
        ["redact", "c-1", "eventual", undefined, { events: [redacted] }],
      ],
      [
        ["c-2", "read-your-writes", undefined, undefined],
        ["restrict", "c-2", "read-your-writes", undefined, { ground: "accuracy-contested" }],
        ["unrestrict", "c-2", "read-your-writes", undefined, { notice: "given" }],
        ["redact", "c-2", "read-your-writes", undefined, { events: [redacted] }],
      ],
    ]);
  });

  it("exports a person's data, and lists its recipients, through the stub", async () => {
    const { stub, exports } = recordingStub();
    await connect<typeof registry>(stub).exportPersonalData("c-1");
    await connect<typeof registry>(stub).as("dpo").recipientsOf("c-1");
    const parts = await connect<typeof registry>(stub).as("dpo").streamPersonalData("c-1");
    for await (const part of parts) throw new Error(`no part was sent, got ${part.kind}`);
    const opened = { includeWithheld: true };
    await connect<typeof registry>(stub).as("dpo").exportPersonalData("c-1", opened);
    await connect<typeof registry>(stub).streamPersonalData("c-1", opened);
    expect(exports).toStrictEqual([
      ["c-1", undefined, undefined],
      ["c-1", "dpo"],
      ["stream", "c-1", "dpo", undefined],
      ["c-1", "dpo", opened],
      ["stream", "c-1", undefined, opened],
    ]);
  });

  it("hands a tenant back through the stub, with the actor of as", async () => {
    const { stub, exports } = recordingStub();
    const parts = await connect<typeof registry>(stub).as("dpo").exportTenant("acme");
    for await (const part of parts) throw new Error(`no part was sent, got ${part.kind}`);
    await connect<typeof registry>(stub).exportTenant("acme");
    expect(exports).toStrictEqual([
      ["exportTenant", "acme", "dpo"],
      ["exportTenant", "acme", undefined],
    ]);
  });

  it("sends the actor of as with every call that acts, and none before it", async () => {
    const recorded = recordingStub();
    const store = connect<typeof registry>(recorded.stub, { consistency: "eventual" });
    const user = store.as("user-1");
    await user.commands.payOrder({ orderId: "o-1" });
    await user.queries.getOrder({ orderId: "o-1" });
    await user.forget("c-1");
    await user.restrict("c-1", { ground: "accuracy-contested" });
    await user.unrestrict("c-1", { notice: "given" });
    await user.redact("c-1", { events: [redacted] });
    await user.personalDataChanges();
    await user.previewPersonalDataChanges();
    await user.acceptPersonalDataChanges();
    await user.exportPersonalData("c-1");
    await user.deadLetters.list({ status: "failed" });
    await user.deadLetters.retry("l-1");
    await user.as("operator-1").deadLetters.discard("l-1");
    await user.subscriberFailures.list();
    await store.subscriberFailures.get("projection:orders");
    await store.queries.getOrder({ orderId: "o-1" });
    expect(recorded).toMatchObject({
      commands: [["payOrder", { orderId: "o-1" }, undefined, "eventual", "user-1"]],
      queries: [
        ["getOrder", { orderId: "o-1" }, "user-1", undefined],
        ["getOrder", { orderId: "o-1" }, undefined, undefined],
      ],
      forgets: [
        ["c-1", "eventual", "user-1", undefined],
        ["restrict", "c-1", "eventual", "user-1", { ground: "accuracy-contested" }],
        ["unrestrict", "c-1", "eventual", "user-1", { notice: "given" }],
        ["redact", "c-1", "eventual", "user-1", { events: [redacted] }],
        ["personalDataChanges", "user-1"],
        ["previewPersonalDataChanges", "user-1"],
        ["acceptPersonalDataChanges", "user-1"],
      ],
      exports: [["c-1", "user-1", undefined]],
      deadLetters: [
        ["list", { status: "failed" }, "user-1", undefined],
        ["retry", "l-1", "user-1"],
        ["discard", "l-1", "operator-1"],
      ],
      failures: [
        ["list", "user-1", undefined],
        ["get", "projection:orders", undefined, undefined],
      ],
    });
  });

  it("refuses in as an actor that is not a string of 1 to MAX_ACTOR_LENGTH characters", () => {
    const store = connect(recordingStub().stub);
    expect(() => store.as("")).toThrow(ValidationError);
    expect(() => store.as("x".repeat(MAX_ACTOR_LENGTH + 1))).toThrow(ValidationError);
  });

  it("is not taken for a promise, and has no members but named calls", async () => {
    const store = connect<typeof registry>(recordingStub().stub);
    expect(Reflect.get(store.commands, "then")).toBeUndefined();
    expect(Reflect.get(store.queries, Symbol.iterator)).toBeUndefined();
    expect(await Promise.resolve(store.queries)).toBe(store.queries);
  });

  it("refuses a consistency it does not know", () => {
    const { stub } = recordingStub();
    expect(() => connect(stub, { consistency: "eventually" as Consistency })).toThrow(
      new ConfigurationError(
        'consistency must be "read-your-writes" or "eventual", got "eventually"',
      ),
    );
  });
});
