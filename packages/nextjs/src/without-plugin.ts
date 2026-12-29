import { ConfigurationError } from "@bounda-dev/core";

/**
 * What the modules `withBounda` replaces with the project's do when it does not.
 */
export const withoutPlugin = (): never => {
  throw new ConfigurationError(
    "Bounda does not know this project: wrap the configuration in next.config.ts with " +
      'withBounda, import { withBounda } from "@bounda-dev/nextjs"; export default withBounda({})',
  );
};
