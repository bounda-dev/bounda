import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { build, cleanUp, install, ON_BUN, type Served, serve } from "./test-support/next-app.ts";

const ORDER_ID = "ada-lovelace";
const QUERY = "read/orders/queries/order-details.ts";

const installFailing = async (): Promise<string> => {
  const app = await install();
  const query = join(app, QUERY);
  const text = await readFile(query, "utf8");
  const failing = text.replace(
    "({ repositoryData }: Query.HandlerArgs) => repositoryData",
    `({ repositoryData, query }: Query.HandlerArgs) => {
  if (query.payload.orderId === "${ORDER_ID}") {
    throw Object.assign(new RangeError("no order " + query.payload.orderId), {
      code: "NO_ORDER",
      detail: query.payload.orderId,
    });
  }
  return repositoryData;
}`,
  );
  expect(failing).not.toBe(text);
  await writeFile(query, failing);
  await writeFile(
    join(app, "instrumentation.ts"),
    `export const onRequestError = (error: Error) => console.log("tracked", error.name, error.message, error.stack);
`,
  );
  return app;
};

const PAGE = `/orders/${ORDER_ID}`;

// `next start` logs no address, so only the error can quote the id.
const failedOn = async (server: Served): Promise<string> => {
  const answer = await fetch(`${server.url}${PAGE}`);
  expect(answer.status).toBe(500);
  await expect.poll(server.output, { timeout: 10_000 }).toContain("tracked");
  await server.stop();
  return server.output();
};

afterAll(cleanUp);

describe.skipIf(ON_BUN).each(["--turbopack", "--webpack"])(
  "an error a query throws in a Next.js app built with %s",
  (bundler) => {
    let app: string;
    let database: string;

    beforeAll(async () => {
      app = await installFailing();
      database = join(app, "app.db");
      await build(app, { bundler, database });
    }, 180_000);

    it("reaches the log and the error tracker with its class, code and lines, without its message", async () => {
      const logged = await failedOn(await serve(app, "start", database));
      expect(logged).toContain("RangeError");
      expect(logged).toContain("NO_ORDER");
      expect(logged).toMatch(/\n\s+at .*:\d+:\d+/);
      expect(logged).not.toContain(ORDER_ID);
    });

    it("reaches them whole with BOUNDA_ERROR_TEXT=include", async () => {
      await writeFile(join(app, ".env.local"), "BOUNDA_ERROR_TEXT=include\n");
      const logged = await failedOn(await serve(app, "start", database));
      expect(logged).toContain(`no order ${ORDER_ID}`);
    });
  },
);

describe.skipIf(ON_BUN)("an error a query throws under next dev", () => {
  it("shows its message", { timeout: 120_000 }, async () => {
    const app = await installFailing();
    const logged = await failedOn(await serve(app, "dev", join(app, "app.db")));
    expect(logged).toContain(`no order ${ORDER_ID}`);
  });
});
