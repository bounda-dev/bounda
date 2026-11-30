import { defineConfig } from "@bounda-dev/core/config";
import { sqlite } from "@bounda-dev/sqlite";

// Every database keeps its data in the EU, and the record of processing says so.
const location = "eu";

export default defineConfig({
  storage: sqlite({ path: process.env.STOREFRONT_DB ?? "./data/storefront.db", location }),
  ports: {
    order: { notifier: process.env.NOTIFIER === "memory" ? "memory" : "console" },
  },
  runtime: {
    personalData: {
      // Orders name their customer, so whom the shop forgot is recorded apart from the database:
      // a restore of ./data forgets again whoever it brings back.
      forgetLedger: {
        store: sqlite({
          path: process.env.STOREFRONT_LEDGER_DB ?? "./ledger/forget-ledger.db",
          location,
        }),
      },
    },
    overrides: {
      // A customer's points grow with every order and never close.
      customer: { snapshot: { every: 100 } },
    },
  },
});
