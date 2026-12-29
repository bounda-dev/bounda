import { createConsoleLogger } from "@bounda-dev/core/node";
import type { NextConfig } from "next";

/**
 * Where a deployment says which one it is: a path no route answers, whose 404 carries the header.
 */
const PATH = "/_bounda/deployment";
const HEADER = "x-bounda-deployment";

const TIMEOUT_MS = 5_000;
const ATTEMPTS = 2;
const MAX_REDIRECTS = 5;

type Headers = NonNullable<NextConfig["headers"]>;

/**
 * The project's own `headers()` and the one that names `deployment`, which Next.js puts before a
 * redirect and before `proxy.ts` answers.
 */
export const headersNaming =
  (deployment: string, own: Headers | undefined): Headers =>
  async () => [
    ...((await own?.()) ?? []),
    {
      source: PATH,
      basePath: false,
      headers: [
        { key: HEADER, value: deployment },
        { key: "cache-control", value: "no-store" },
      ],
    },
  ];

// What lets a request through Vercel's own protection, when the project made one.
const withoutWww = ({ host }: URL): string => host.replace(/^www\./, "");

const bypassing = (address: URL, to: URL): Record<string, string> => {
  const { VERCEL_AUTOMATION_BYPASS_SECRET: secret } = process.env;
  return secret && to.protocol === "https:" && withoutWww(to) === withoutWww(address)
    ? { "x-vercel-protection-bypass": secret }
    : {};
};

const ask = async (address: URL): Promise<string | undefined> => {
  let next = address;
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
    const response = await fetch(next, {
      method: "HEAD",
      headers: bypassing(address, next),
      redirect: "manual",
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const deployment = response.headers.get(HEADER);
    if (deployment !== null) return deployment;
    if (response.status >= 500) throw new Error(`${next.host} answered ${response.status}`);
    const location = response.headers.get("location");
    if (location === null) return undefined;
    next = new URL(location, next);
  }
  return undefined;
};

/**
 * The deployment that serves the project's production address now, so a rollback counts; or
 * `undefined` when this one is not of production, whose database may be its own, or when the
 * address does not tell. Never rejects.
 */
export const liveDeployment = async (): Promise<string | undefined> => {
  const { VERCEL_ENV: environment, VERCEL_PROJECT_PRODUCTION_URL: host } = process.env;
  if (environment !== "production" || !host) return undefined;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    try {
      // A cache in front of the site has no answer for an address nobody asked before.
      const live = await ask(new URL(`${PATH}?${crypto.randomUUID()}`, `https://${host}`));
      if (live !== undefined) return live;
      break;
    } catch {
      // Out of reach: the next attempt, or the work runs here.
    }
  }
  createConsoleLogger().warn(
    "the production address does not say which deployment is live, so this one runs what is due",
    { host },
  );
  return undefined;
};
