import { defineConfig } from "@bounda-dev/core/config";
import { memory } from "@bounda-dev/core/memory";

/**
 * How many times an app has read this configuration, once per boot.
 */
export const boots = { count: 0, failing: false };

export default defineConfig(() => {
  boots.count += 1;
  if (boots.failing) throw new Error("no database for ada@example.com");
  return { storage: memory() };
});
