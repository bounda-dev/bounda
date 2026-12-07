import { describe, expect, it } from "vitest";
import { ConfigurationError } from "../contracts/errors.ts";
import { checkGeneratedRegistry } from "./generated.ts";
import type { Registry } from "./registry.ts";

const aggregate = { events: {}, commands: {}, policies: {}, processes: {} };
const readModel = { view: { fields: () => ({}) }, projections: {}, queries: {} };

describe("checkGeneratedRegistry", () => {
  it("takes a registry whose every aggregate and read model carries what the generator read", () => {
    const generated: Registry = {
      aggregates: { order: { ...aggregate, literals: {} } },
      readModels: { orders: { ...readModel, literals: {} } },
    };
    expect(() => checkGeneratedRegistry(generated)).not.toThrow();
    expect(() => checkGeneratedRegistry({ aggregates: {}, readModels: {} })).not.toThrow();
  });

  it("refuses one with an aggregate or a read model without it, as an older generator wrote", () => {
    const refusal = new ConfigurationError(
      ".bounda/ was written by an older bounda generate: run bounda generate",
    );
    for (const older of [
      { aggregates: { order: aggregate }, readModels: { orders: { ...readModel, literals: {} } } },
      { aggregates: { order: { ...aggregate, literals: {} } }, readModels: { orders: readModel } },
    ] as unknown as Registry[]) {
      expect(() => checkGeneratedRegistry(older)).toThrow(refusal);
    }
  });
});
