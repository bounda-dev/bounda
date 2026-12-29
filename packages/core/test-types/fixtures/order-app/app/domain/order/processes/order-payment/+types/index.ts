/* eslint-disable */
// biome-ignore-all lint: written by bounda generate
// biome-ignore-all format: written by bounda generate
// biome-ignore-all assist/source/organizeImports: written by bounda generate
import type * as core from "@bounda-dev/core";
import type * as generated from "../../../../../../.bounda/types.ts";

type Module = typeof import("../index.ts");
type StateUpcastModule = typeof import("../state.upcast.ts");

export declare namespace Process {
  type ConfigArgs = core.ProcessConfigArgs<generated.Events>;
  type StateArgs = core.ProcessStateArgs;
  type CorrelateArgs = core.ProcessCorrelateArgs<generated.Events>;
  type StateUpcasts = core.Upcasts<core.ProcessStateInputOf<Module>>;
  type RenamedDeadlines = core.ProcessRenamedDeadlines<Module>;
  type StateUpcastsCheck = core.StateUpcastsCheck<
    core.ProcessStateInputOf<Module>,
    StateUpcastModule,
    core.ProcessDeadlineFields<Module>
  >;
}