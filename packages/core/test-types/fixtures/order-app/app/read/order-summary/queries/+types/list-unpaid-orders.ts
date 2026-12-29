/* eslint-disable */
// biome-ignore-all lint: written by bounda generate
// biome-ignore-all format: written by bounda generate
// biome-ignore-all assist/source/organizeImports: written by bounda generate
import type * as core from "@bounda-dev/core";
import type * as generated from "../../../../../.bounda/types.ts";

type Module = typeof import("../list-unpaid-orders.ts");
type Row = generated.OrderSummaryRow;
type FieldTypes = generated.OrderSummaryFieldTypes;

export declare namespace Query {
  type PayloadArgs = core.PayloadArgs;
  type RepositoryArgs = core.QueryRepositoryArgs<
    core.PayloadOf<Module>,
    Row,
    unknown,
    FieldTypes
  >;
  type HandlerArgs = core.QueryHandlerArgs<
    "ListUnpaidOrders",
    core.PayloadOf<Module>,
    core.RepositoryDataOf<Module>,
    Row,
    generated.Queries,
    generated.OrderSummaryPorts,
    FieldTypes
  >;
}