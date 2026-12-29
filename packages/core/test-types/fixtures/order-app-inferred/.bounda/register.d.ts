// biome-ignore-all lint: written by bounda generate
// biome-ignore-all format: written by bounda generate
// biome-ignore-all assist/source/organizeImports: written by bounda generate
import type { registry } from "./registry.ts";
import type { DeclaredLaws, ForgettingReadModel, PersonalCategory, PortsConfig, RetiredPersonalCategory, TestPorts } from "./types.ts";

declare module "@bounda-dev/core/register" {
  interface Register {
    readonly registry: typeof registry;
    readonly ports: PortsConfig;
    readonly testPorts: TestPorts;
    readonly personalCategories: PersonalCategory;
    readonly retiredPersonalCategories: RetiredPersonalCategory;
    readonly forgettingReadModels: ForgettingReadModel;
    readonly laws: DeclaredLaws;
  }
}