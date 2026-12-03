import { describe, expect, it } from "vitest";
import { resolveConfig } from "../../config/schema.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import { memory } from "../../memory/index.ts";
import {
  BOUNDA_AGGREGATE,
  BOUNDA_EVENTS,
  TENANT_FORGOTTEN_EVENT,
} from "../../modules/bounda-events.ts";
import type { Registry } from "../../modules/registry.ts";
import { PROCESS_EVENTS, processAggregateType } from "../process/lifecycle.ts";
import {
  RUNTIME_EVENT_TYPES,
  RUNTIME_SCHEMA_VERSION,
  SCHEDULED_COMMAND_FAILED_EVENT,
} from "../system-events.ts";
import { choosePorts, defaultPorts, orderAggregateEntry } from "../test-support.ts";
import { buildAggregates } from "./build-aggregates.ts";
import { checkStoredTypes, knownVersionOf, storedTypesOf } from "./stored-types.ts";

const registry = {
  aggregates: { order: orderAggregateEntry() },
  readModels: {},
} satisfies Registry;

const aggregates = buildAggregates({
  registry,
  ports: choosePorts(registry, resolveConfig({ storage: memory(), ports: defaultPorts(registry) })),
});

const PROCESS = processAggregateType("order.payment");

const kind = (aggregateType: string, type: string, schemaVersion = 1) => ({
  aggregateType,
  type,
  schemaVersion,
});

describe("knownVersionOf", () => {
  it("reads every event of the runtime's aggregate, and every lifecycle event of a process, in the runtime's version", () => {
    for (const type of RUNTIME_EVENT_TYPES.filter((t) => t !== SCHEDULED_COMMAND_FAILED_EVENT)) {
      expect(knownVersionOf({ aggregates, aggregateType: BOUNDA_AGGREGATE, type }), type).toBe(
        RUNTIME_SCHEMA_VERSION,
      );
    }
    for (const type of Object.values(PROCESS_EVENTS)) {
      expect(knownVersionOf({ aggregates, aggregateType: PROCESS, type }), type).toBe(
        RUNTIME_SCHEMA_VERSION,
      );
    }
  });

  it("reads in no version a type of the runtime's aggregate or of a process's lifecycle this core does not know", () => {
    for (const aggregateType of [BOUNDA_AGGREGATE, PROCESS]) {
      expect(knownVersionOf({ aggregates, aggregateType, type: "SomethingNewer" })).toBeNull();
      expect(knownVersionOf({ aggregates, aggregateType, type: "OrderPlaced" })).toBeNull();
      expect(
        knownVersionOf({ aggregates, aggregateType, type: SCHEDULED_COMMAND_FAILED_EVENT }),
      ).toBeNull();
    }
  });

  it("reads an app's event in its module's version, and a kind with no module in none", () => {
    expect(knownVersionOf({ aggregates, aggregateType: "order", type: "OrderPlaced" })).toBe(1);
    expect(
      knownVersionOf({ aggregates, aggregateType: "order", type: "OrderPlaced", system: false }),
    ).toBe(1);
    expect(knownVersionOf({ aggregates, aggregateType: "order", type: "OrderLost" })).toBeNull();
    expect(
      knownVersionOf({ aggregates, aggregateType: "invoice", type: "OrderPlaced" }),
    ).toBeNull();
  });

  it("reads a scheduled command's failure, on any stream, in the runtime's version, and no other system event", () => {
    for (const aggregateType of ["order", "invoice"]) {
      for (const system of [true, undefined]) {
        expect(
          knownVersionOf({
            aggregates,
            aggregateType,
            type: SCHEDULED_COMMAND_FAILED_EVENT,
            ...(system === undefined ? {} : { system }),
          }),
        ).toBe(RUNTIME_SCHEMA_VERSION);
      }
    }
    // Written by the app, not the runtime: only a module of that name reads it.
    expect(
      knownVersionOf({
        aggregates,
        aggregateType: "order",
        type: SCHEDULED_COMMAND_FAILED_EVENT,
        system: false,
      }),
    ).toBeNull();
    expect(
      knownVersionOf({ aggregates, aggregateType: "order", type: "OrderPlaced", system: true }),
    ).toBeNull();
  });

  it("knows every event a module of the runtime's aggregate names, and the tenant's forgetting", () => {
    for (const type of [...Object.values(BOUNDA_EVENTS), TENANT_FORGOTTEN_EVENT]) {
      expect(RUNTIME_EVENT_TYPES as readonly string[], type).toContain(type);
    }
  });
});

describe("checkStoredTypes", () => {
  it("accepts every kind this code reads at or below its version, and a kind it has no module for", () => {
    const stored = checkStoredTypes({
      aggregates,
      types: [
        kind("order", "OrderPlaced"),
        kind("order", "OrderLost", 7),
        kind("invoice", "InvoiceSent", 3),
        kind(BOUNDA_AGGREGATE, TENANT_FORGOTTEN_EVENT),
        kind("order", SCHEDULED_COMMAND_FAILED_EVENT),
        kind(PROCESS, PROCESS_EVENTS.abandoned),
      ],
    });
    expect(stored.has(kind("order", "OrderLost", 7))).toBe(true);
    expect(stored.has(kind("order", "OrderLost", 6))).toBe(false);
    expect(stored.has(kind("order", "OrderLos", 7))).toBe(false);
    expect(stored.has(kind("orde", "OrderLost", 7))).toBe(false);
  });

  it("refuses the start, naming in code-point order every kind newer code wrote, each version past the one this code reads in order", () => {
    const check = () =>
      checkStoredTypes({
        aggregates,
        types: [
          kind("order", "OrderPlaced", 3),
          kind(PROCESS, "ProcessExploded"),
          kind("order", "OrderPlaced", 1),
          kind("order", "OrderPlaced", 2),
          kind(BOUNDA_AGGREGATE, "PersonalDataForgotten", 2),
          kind(BOUNDA_AGGREGATE, "apple"),
          kind(BOUNDA_AGGREGATE, "Zed"),
          kind("Order", "OrderPlaced", 9),
          kind("order", SCHEDULED_COMMAND_FAILED_EVENT, 2),
        ],
      });
    expect(check).toThrow(ConfigurationError);
    expect(check).toThrow(
      [
        "The store holds events this code cannot read:",
        "- bounda.PersonalDataForgotten was written in schema version 2, past the 1 this code reads: newer code wrote it. Deploy that code; roll forward, never back",
        "- bounda.Zed is no event of this Bounda's runtime: a newer Bounda wrote it. Upgrade @bounda-dev/core to it",
        "- bounda.apple is no event of this Bounda's runtime: a newer Bounda wrote it. Upgrade @bounda-dev/core to it",
        "- order.OrderPlaced was written in schema version 2, 3, past the 1 this code reads: newer code wrote it. Deploy that code; roll forward, never back",
        "- order.ScheduledCommandFailed was written in schema version 2, past the 1 this code reads: newer code wrote it. Deploy that code; roll forward, never back",
        "- process:order.payment.ProcessExploded is no event of this Bounda's runtime: a newer Bounda wrote it. Upgrade @bounda-dev/core to it",
      ].join("\n"),
    );
  });

  it("accepts an empty catalogue", () => {
    expect(checkStoredTypes({ aggregates, types: [] }).has(kind("order", "OrderPlaced"))).toBe(
      false,
    );
  });
});

describe("storedTypesOf", () => {
  it("tells a kind apart by aggregate type, type and schema version together", () => {
    const stored = storedTypesOf([kind("a", "b", 1), kind("ab", "", 2)]);
    expect(stored.has(kind("a", "b", 1))).toBe(true);
    expect(stored.has(kind("a", "b", 2))).toBe(false);
    expect(stored.has(kind("ab", "", 2))).toBe(true);
  });
});
