import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { build, cleanUp, install, ON_BUN, serve } from "./test-support/next-app.ts";

const ROUTE = "app/api/bounda/route.ts";

const confirmed = (database: string): number => {
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    const row = db
      .prepare("select count(*) as count from bounda_events where type = 'OrderConfirmed'")
      .get();
    return Number(row?.count);
  } finally {
    db.close();
  }
};

afterAll(cleanUp);
afterEach(() => vi.unstubAllEnvs());

// Vercel's queue is out of reach here: what it delivers is tried on Vercel itself.
describe.skipIf(ON_BUN).each(["--turbopack", "--webpack"])(
  "an app built on Vercel with %s",
  (bundler) => {
    let app: string;
    let database: string;

    beforeAll(async () => {
      app = await install();
      database = join(app, "app.db");
      await mkdir(join(app, "app/api/bounda"), { recursive: true });
      await writeFile(join(app, ROUTE), 'export { POST } from "@bounda-dev/nextjs/vercel";\n');
      const triggers = [{ type: "queue/v2beta", topic: "bounda" }];
      await writeFile(
        join(app, "vercel.json"),
        JSON.stringify({ functions: { [ROUTE]: { experimentalTriggers: triggers } } }),
      );
      vi.stubEnv("VERCEL", "1");
      vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl_e2e");
      await build(app, { bundler, database });
      vi.unstubAllEnvs();
    }, 180_000);

    it("says which deployment it is, and has no wake-up route on another server", async () => {
      const server = await serve(app, "start", database);
      const named = await fetch(`${server.url}/_bounda/deployment?1`, { method: "HEAD" });
      expect(named.headers.get("x-bounda-deployment")).toBe("dpl_e2e");
      expect(named.headers.get("cache-control")).toContain("no-store");
      const woken = await fetch(`${server.url}/api/bounda`, { method: "POST", body: "{}" });
      expect(woken.status).toBe(404);
      await server.stop();
    });

    it("runs after a request what is due, with no app before the first", async () => {
      vi.stubEnv("VERCEL", "1");
      vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl_e2e");
      const server = await serve(app, "start", database);
      expect(server.output()).not.toContain("bounda app created");
      // The confirmation is due seconds after its order, and here only another request comes by then.
      const order = async (): Promise<number> => {
        const body = JSON.stringify({ product: "tea" });
        const answer = await fetch(`${server.url}/api/orders`, { method: "POST", body });
        expect(answer.status).toBe(200);
        return confirmed(database);
      };
      await expect.poll(order, { timeout: 20_000, interval: 1_000 }).toBeGreaterThan(0);
      expect(server.output()).toContain('"role":"web"');
      await server.stop();
    });
  },
);
