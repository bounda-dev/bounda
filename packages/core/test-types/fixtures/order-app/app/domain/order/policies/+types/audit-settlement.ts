import type * as core from "@bounda-dev/core";
import type * as generated from "../../../../../.bounda/types.ts";

export declare namespace Policy {
  type HandlerArgs = core.PolicyHandlerArgs<
    core.StoredEventOf<generated.OrderEvents, "orderPaid"> | core.StoredEventOf<generated.OrderEvents, "orderCancelled">,
    generated.ReactionCommands,
    generated.OrderPorts
  >;
}
