/* eslint-disable */
// biome-ignore-all lint: written by bounda generate
// biome-ignore-all format: written by bounda generate
// biome-ignore-all assist/source/organizeImports: written by bounda generate
import type * as core from "@bounda-dev/core";
import type * as generated from "../../../../.bounda/types.ts";

type Module = typeof import("../customer-registered.ts");

export declare namespace Event {
  type PayloadArgs = core.EventPayloadArgs;
  type BeginArgs = core.EventBeginArgs<
    "CustomerRegistered",
    core.PayloadOf<Module>
  >;
  type EvolveArgs = core.EventEvolveArgs<
    generated.CustomerCreatedState,
    "CustomerRegistered",
    core.PayloadOf<Module>
  >;
  type Upcasts = core.Upcasts<core.PayloadOf<Module>>;
}