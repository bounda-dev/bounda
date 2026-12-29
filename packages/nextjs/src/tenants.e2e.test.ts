import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { build, cleanUp, install, ON_BUN, type Served, serve } from "./test-support/next-app.ts";

const HANDLER = "domain/order/commands/place-order.ts";

const installForTenants = async (): Promise<string> => {
  const app = await install();
  await writeFile(
    join(app, "bounda.config.ts"),
    `import { defineConfig } from "@bounda-dev/core/config";
import { sqlite } from "@bounda-dev/sqlite";

export default defineConfig(({ tenant }) => ({
  storage: sqlite({ path: \`\${process.env.BOUNDA_DB}-\${tenant}.db\` }),
}));
`,
  );
  await writeFile(
    join(app, "lib/bounda.ts"),
    `import { createBounda } from "@bounda-dev/nextjs/server";
import { cookies } from "next/headers";

const read = async (name: string) => (await cookies()).get(name)?.value;

export const bounda = createBounda({
  actor: () => read("user"),
  tenant: async () => (await read("tenant")) ?? "",
  tenantApps: { max: 2 },
});
`,
  );
  return app;
};

interface Placed {
  readonly orderId: string;
  readonly product: string;
}

const placed = async (
  { url }: Served,
  tenant: string,
  product: string,
): Promise<Placed | undefined> => {
  const response = await fetch(`${url}/api/orders`, {
    method: "POST",
    headers: { cookie: `tenant=${tenant}` },
    body: JSON.stringify({ product }),
  });
  // Under `next dev`, a request may meet a change half compiled.
  return response.status === 200 ? ((await response.json()) as Placed) : undefined;
};

const pageOf = async ({ url }: Served, tenant: string, orderId = "none"): Promise<string> =>
  (await fetch(`${url}/orders/${orderId}`, { headers: { cookie: `tenant=${tenant}` } })).text();

const boots = ({ output }: Served): number => output().split("bounda app created").length - 1;

afterAll(cleanUp);

describe.skipIf(ON_BUN).each(["--turbopack", "--webpack"])(
  "a Next.js app of several tenants built with %s",
  (bundler) => {
    let app: string;
    let database: string;

    beforeAll(async () => {
      app = await installForTenants();
      database = join(app, "app");
      await build(app, { bundler, database });
    }, 180_000);

    it("serves each request from its tenant's own database, and starts none before a visit", async () => {
      const server = await serve(app, "start", database);
      expect(boots(server)).toBe(0);
      const order = await placed(server, "acme", "tea");
      expect(order).toMatchObject({ product: "tea" });
      expect(await pageOf(server, "acme", order?.orderId)).toContain("tea for partner");
      expect(await pageOf(server, "globex", order?.orderId)).toContain("no order");
      expect(boots(server)).toBe(2);
      // It takes the place of the one served least recently, which boots again.
      await pageOf(server, "initech");
      expect(await pageOf(server, "acme", order?.orderId)).toContain("tea for partner");
      expect(boots(server)).toBe(4);
      expect(existsSync(`${database}-default.db`)).toBe(false);
      await server.stop();
    });

    it("refuses a request that names no tenant, and says so in the host log", async () => {
      const server = await serve(app, "start", database);
      expect((await fetch(`${server.url}/orders/none`)).status).toBe(500);
      await expect.poll(server.output, { timeout: 10_000 }).toContain("tenant-unresolved");
      expect(server.output()).toContain("tenant must name the store of a request");
      expect(boots(server)).toBe(0);
      await server.stop();
    });
  },
);

describe.skipIf(ON_BUN)("a Next.js app of several tenants under next dev", () => {
  it("shows a change to the domain to every tenant", { timeout: 150_000 }, async () => {
    const app = await installForTenants();
    const server = await serve(app, "dev", join(app, "app"));
    const sees = (tenant: string, product: string) =>
      expect
        .poll(async () => (await placed(server, tenant, "tea"))?.product, {
          timeout: 30_000,
          interval: 200,
        })
        .toBe(product);
    await sees("acme", "tea");
    await sees("globex", "tea");
    await pageOf(server, "acme");
    expect(boots(server)).toBe(2);

    const handler = join(app, HANDLER);
    const text = await readFile(handler, "utf8");
    const changed = text.replace("command.payload.product }", 'command.payload.product + "!" }');
    expect(changed).not.toBe(text);
    await writeFile(handler, changed);
    await sees("acme", "tea!");
    await sees("globex", "tea!");
    await server.stop();
  });
});
