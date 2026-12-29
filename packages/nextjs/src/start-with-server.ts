import { errorFields, resolveErrorText } from "@bounda-dev/core";
import { createConsoleLogger } from "@bounda-dev/core/node";
import { runningApp, startsWithServer } from "./host.ts";
import { onVercel } from "./on-vercel.ts";

export const startWithServer = async (): Promise<void> => {
  // A function starts for any request, whether it uses Bounda or not.
  if (onVercel()) return;
  try {
    if (await startsWithServer()) {
      await runningApp();
      return;
    }
    createConsoleLogger().info(
      "no app starts with the server: bounda.config.ts is a function of the tenant, so each starts on its first request. BOUNDA_TENANT names one to start",
    );
  } catch (error) {
    // The configuration may be what failed, so its `errorText` is not known here.
    const errorText = resolveErrorText({
      env: process.env,
      fallback: process.env.NODE_ENV === "development" ? "include" : "omit",
      ignoreInvalidEnv: true,
    });
    createConsoleLogger().error(
      "the app did not start with the server; the next request that uses it tries again",
      { ...errorFields({ error, errorText }) },
    );
  }
};
