/**
 * Whether this is a function of a Vercel deployment, which runs only while it serves something: not
 * `next build`, nor a server under `next dev`, which stay up as anywhere else. Told by the system
 * variables Vercel exposes unless the project says otherwise.
 */
export const onVercel = (): boolean =>
  process.env.VERCEL === "1" &&
  process.env.VERCEL_DEPLOYMENT_ID !== undefined &&
  process.env.NODE_ENV !== "development" &&
  process.env.NEXT_PHASE !== "phase-production-build";
