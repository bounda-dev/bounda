/* eslint-disable */
// biome-ignore-all lint: written by bounda generate
// biome-ignore-all format: written by bounda generate
// biome-ignore-all assist/source/organizeImports: written by bounda generate
import type * as core from "@bounda-dev/core";
import type * as generated from "../../../../../.bounda/types.ts";

type Module = typeof import("../cancel-order.ts");

export declare namespace Command {
  type PayloadArgs = core.CommandPayloadArgs;
  type RejectionsArgs = core.CommandRejectionsArgs<
    "CancelOrder",
    core.PayloadOf<Module>,
    generated.OrderState
  >;
  type HandlerArgs = core.CommandHandlerArgs<
    "CancelOrder",
    core.PayloadOf<Module>,
    generated.OrderState,
    generated.OrderEvents,
    generated.OrderPorts,
    core.RejectionCodeOf<Module>
  >;
  type Upcasts = core.CommandUpcasts<core.PayloadInputOf<Module>>;
}