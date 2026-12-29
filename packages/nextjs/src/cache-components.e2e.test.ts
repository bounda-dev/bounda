import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  build,
  cacheComponents,
  cleanUp,
  installForTenants,
  ON_BUN,
  type Served,
  serve,
} from "./test-support/next-app.ts";

const installCaching = async (): Promise<string> => {
  const app = await installForTenants();
  await cacheComponents(app);
  return app;
};

// Sends the form of the home page as a browser without JavaScript does, and follows its redirect.
const order = async ({ url }: Served, tenant: string, product: string): Promise<URL> => {
  const form = await (await fetch(url)).text();
  const action = /name="(\$ACTION_ID_[0-9a-f]+)"/.exec(form)?.[1] ?? "";
  const body = new FormData();
  body.set(action, "");
  body.set("product", product);
  const headers = { cookie: `tenant=${tenant}; user=user-1`, origin: url };
  const answer = await fetch(url, { method: "POST", headers, body, redirect: "manual" });
  expect(answer.status).toBe(303);
  return new URL(answer.headers.get("location") ?? "", url);
};

const pageOf = async (page: URL, tenant: string): Promise<string> =>
  (await fetch(page, { headers: { cookie: `tenant=${tenant}` } })).text();

const servesTenants = async (server: Served): Promise<void> => {
  const page = await order(server, "acme", "coffee");
  const own = await pageOf(page, "acme");
  // What is prerendered, and then what the request reads.
  expect(own).toContain("Loading");
  expect(own).toContain("coffee for user-1");
  const other = await pageOf(page, "globex");
  expect(other).toContain("no order");
  expect(other).not.toContain("coffee");
};

afterAll(cleanUp);

describe.skipIf(ON_BUN)("a Next.js app with cacheComponents", () => {
  it.each(["--turbopack", "--webpack"])(
    "built with %s, serves what an action just wrote, by who sent it, to its tenant alone",
    { timeout: 180_000 },
    async (bundler) => {
      const app = await installCaching();
      const database = join(app, "app");
      await build(app, { bundler, database });
      const server = await serve(app, "start", database);
      await servesTenants(server);
      await server.stop();
    },
  );

  it("does the same under next dev", { timeout: 120_000 }, async () => {
    const app = await installCaching();
    const server = await serve(app, "dev", join(app, "app"));
    await servesTenants(server);
    await server.stop();
  });
});
