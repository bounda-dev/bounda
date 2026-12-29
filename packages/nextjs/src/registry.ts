import type { Registry } from "@bounda-dev/core";
import { withoutPlugin } from "./without-plugin.ts";

/**
 * The project's `.bounda/registry.ts`, which `withBounda` puts in place of this module. Not meant
 * to be imported by hand.
 */
export const registry: Registry = withoutPlugin();
