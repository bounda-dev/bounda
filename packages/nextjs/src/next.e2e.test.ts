import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { build, cleanUp, install, ON_BUN, serve } from "./test-support/next-app.ts";

const postOrder = async (url: string, product: string): Promise<Record<string, unknown>> => {
  const response = await fetch(`${url}/api/orders`, {
    method: "POST",
    body: JSON.stringify({ product }),
  });
  expect(response.status).toBe(200);
  return (await response.json()) as Record<string, unknown>;
};

const confirmations = (database: string): number => {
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

describe.skipIf(ON_BUN).each(["--turbopack", "--webpack"])(
  "a Next.js app built with %s",
  (bundler) => {
    let app: string;
    let database: string;

    beforeAll(async () => {
      app = await install();
      database = join(app, "app.db");
      await build(app, { bundler, database });
    }, 180_000);

    it("serves a form's Server Action, whose redirect lands on what it wrote, by who sent it", async () => {
      const server = await serve(app, "start", database);
      const form = await (await fetch(server.url)).text();
      const action = /name="(\$ACTION_ID_[0-9a-f]+)"/.exec(form)?.[1] ?? "";
      const body = new FormData();
      body.set(action, "");
      body.set("product", "coffee");
      const headers = { cookie: "user=user-1", origin: server.url };
      const answer = await fetch(server.url, { method: "POST", headers, body, redirect: "manual" });
      expect(answer.status).toBe(303);
      const page = await fetch(new URL(answer.headers.get("location") ?? "", server.url));
      expect(await page.text()).toContain("coffee for user-1");
      await server.stop();
    });

    it("lets Next.js store a page forced static, which asks for it", async () => {
      const server = await serve(app, "start", database);
      const { orderId } = await postOrder(server.url, "tea");
      const page = await fetch(`${server.url}/forced/${orderId}`);
      expect(await page.text()).toContain("tea for partner");
      await server.stop();
    });

    it("runs one app however many routes load it, and with the server, what was pending without a visit", async () => {
      const server = await serve(app, "start", database);
      expect(await postOrder(server.url, "tea")).toMatchObject({
        product: "tea",
        placedBy: "partner",
      });
      await fetch(`${server.url}/orders/none`);
      expect(server.output().match(/bounda app created/g)).toHaveLength(1);
      await server.stop();
      const before = confirmations(database);

      const restarted = await serve(app, "start", database);
      await expect.poll(() => confirmations(database), { timeout: 20_000 }).toBeGreaterThan(before);
      await restarted.stop();
    });
  },
);

describe.skipIf(ON_BUN)("a Next.js app under next dev", () => {
  it("generates the project and serves it", { timeout: 120_000 }, async () => {
    const app = await install();
    const server = await serve(app, "dev", join(app, "app.db"));
    expect(await postOrder(server.url, "tea")).toMatchObject({ product: "tea" });
    await server.stop();
  });
});
