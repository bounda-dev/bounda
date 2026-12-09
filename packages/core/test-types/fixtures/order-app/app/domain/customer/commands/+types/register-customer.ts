import type * as core from "@bounda-dev/core";
import type * as generated from "../../../../../.bounda/types.ts";

type Module = typeof import("../register-customer.ts");

export declare namespace Command {
  type PayloadArgs = core.CommandPayloadArgs;
  type RejectionsArgs = core.CommandRejectionsArgs<
    "RegisterCustomer",
    core.PayloadOf<Module>,
    generated.CustomerState
  >;
  type HandlerArgs = core.CommandHandlerArgs<
    "RegisterCustomer",
    core.PayloadOf<Module>,
    generated.CustomerState,
    generated.CustomerEvents,
    generated.CustomerPorts,
    core.RejectionCodeOf<Module>
  >;
  type Upcasts = core.CommandUpcasts<core.PayloadInputOf<Module>>;
}
