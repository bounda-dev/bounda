import type { Adapter } from "@bounda-dev/core/adapter";
import { defineConfig } from "@bounda-dev/core/config";
import { memory } from "@bounda-dev/core/memory";

// A store whose subscriber failures and recipients cannot be read, as during an outage of theirs.
const down = async (): Promise<never> => {
  throw new Error("the store is down");
};
const unreadable = (base: Adapter): Adapter => ({
  ...base,
  readOnly: () => unreadable(base.readOnly()),
  createStorage: async () => {
    const ports = await base.createStorage();
    // Up while the app opens on it, which reads them three times.
    let opening = 3;
    const declared = async () => {
      opening -= 1;
      return opening < 0 ? down() : ports.recipients.declared();
    };
    return {
      ...ports,
      subscriberFailures: { ...ports.subscriberFailures, list: down },
      recipients: { ...ports.recipients, declared },
    };
  },
});

export default defineConfig({ storage: unreadable(memory()), runtime: { role: "all" } });
