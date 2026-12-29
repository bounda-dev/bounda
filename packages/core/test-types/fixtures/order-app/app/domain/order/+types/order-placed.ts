/* eslint-disable */
// biome-ignore-all lint: written by bounda generate
// biome-ignore-all format: written by bounda generate
// biome-ignore-all assist/source/organizeImports: written by bounda generate
import type * as core from "@bounda-dev/core";
import type * as generated from "../../../../.bounda/types.ts";

type Module = typeof import("../order-placed.ts");
type UpcastModule = typeof import("../order-placed.upcast.ts");

export declare namespace Event {
  type PayloadArgs = core.EventPayloadArgs;
  type BeginArgs = core.EventBeginArgs<
    "OrderPlaced",
    core.PayloadOf<Module>
  >;
  type EvolveArgs = core.EventEvolveArgs<
    generated.OrderCreatedState,
    "OrderPlaced",
    core.PayloadOf<Module>
  >;
  type Upcasts = core.Upcasts<core.PayloadOf<Module>>;
  type UpcastsCheck = core.UpcastsCheck<core.PayloadOf<Module>, UpcastModule>;
}