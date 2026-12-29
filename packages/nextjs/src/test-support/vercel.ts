import { vi } from "vitest";

/**
 * Has this process pass for a function of a deployment on Vercel, until `vi.unstubAllEnvs()`.
 */
export const deployed = (): void => {
  vi.stubEnv("VERCEL", "1");
  vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl_own");
  vi.stubEnv("NODE_ENV", "production");
};
