import { ConfigurationError } from "@bounda-dev/core";
import { expect, it } from "vitest";

it.each(["./registry.ts", "./config.ts"])(
  "%s says to wrap the configuration when withBounda has not put the project's in its place",
  async (module) => {
    const imported = import(module);
    await expect(imported).rejects.toThrow(ConfigurationError);
    await expect(imported).rejects.toThrow(
      "wrap the configuration in next.config.ts with withBounda",
    );
  },
);
