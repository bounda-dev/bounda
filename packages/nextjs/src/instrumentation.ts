export interface RegisterFunction {
  (): Promise<void>;
}

/**
 * Next.js's `register`: starts the app with the server, so that pending work, such as a scheduled
 * command, runs without waiting for a visit. An app that cannot start, as when its database is
 * down, is logged and leaves the server up: the next request that uses Bounda starts it. From
 * Next.js 16.5, `withBounda` has the server call it; before, export it from `instrumentation.ts`:
 *
 * @example
 * // instrumentation.ts
 * export { register } from "@bounda-dev/nextjs/instrumentation";
 */
export const register: RegisterFunction = async () => {
  // Written so that Next.js leaves the import out of what it bundles for the Edge runtime.
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { startWithServer } = await import("./start-with-server.ts");
    await startWithServer();
  }
};
