import type { ProjectConfig } from "@bounda-dev/core/config";
import { withoutPlugin } from "./without-plugin.ts";

/**
 * The project's `bounda.config.ts`, which `withBounda` puts in place of this module. Not meant to
 * be imported by hand.
 */
const config: ProjectConfig = withoutPlugin();

export default config;
