import { defineConfig, masterKey } from "@bounda-dev/core/config";
import { postgresql } from "@bounda-dev/postgresql";
import { sqlite } from "@bounda-dev/sqlite";

const emailSenders = ["console", "memory", "postmark"] as const;
const emailSender = emailSenders.find((name) => name === process.env.EMAIL_SENDER) ?? "console";
const url = process.env.DATABASE_URL;
const keys = process.env.TENANT_KEYS_URL;
const ledger = process.env.FORGET_LEDGER_URL;
// Every database keeps its data in the EU: the record of processing says so, and the app refuses
// to start on a store declared anywhere else.
const location = "eu";

export default defineConfig({
  storage:
    url === undefined
      ? sqlite({ path: "./data/onboarding.db", location })
      : postgresql({ url, location }),
  ports: {
    user: { emailSender },
  },
  runtime: {
    personalData: {
      keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY", location }),
      tenantKeys:
        keys === undefined
          ? sqlite({ path: "./keys/tenant-keys.db", location })
          : postgresql({ url: keys, location }),
      // Whom the app forgot, apart from the database too: a restore of it forgets again whoever
      // it brings back.
      forgetLedger: {
        store:
          ledger === undefined
            ? sqlite({ path: "./ledger/forget-ledger.db", location })
            : postgresql({ url: ledger, location }),
      },
    },
  },
});
