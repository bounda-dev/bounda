import type { Registry } from "@bounda-dev/core";
import { registry as base } from "./registry.ts";

const { literals: _, ...counterTotals } = base.readModels.counterTotals;

// The fixture's registry as a bounda generate older than what the start compares wrote it.
export const registry = { ...base, readModels: { counterTotals } } satisfies Registry;
