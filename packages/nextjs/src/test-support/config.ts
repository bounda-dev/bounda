import { defineConfig } from "@bounda-dev/core/config";
import { memory } from "@bounda-dev/core/memory";

/**
 * How many times an app has read this configuration, once per boot, for which tenants, and those
 * whose app has stopped.
 */
export const boots = {
  count: 0,
  failing: false,
  tenants: [] as string[],
  stopped: [] as string[],
};

export default defineConfig(({ tenant }) => {
  boots.count += 1;
  boots.tenants.push(tenant);
  if (boots.failing) throw new Error("no database for ada@example.com");
  const adapter = memory();
  return {
    storage: {
      ...adapter,
      createStorage: async () => {
        const storage = await adapter.createStorage();
        const close = async (): Promise<void> => {
          boots.stopped.push(tenant);
          await storage.close();
        };
        return { ...storage, close };
      },
    },
  };
});
