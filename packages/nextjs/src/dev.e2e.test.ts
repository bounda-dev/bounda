import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { cleanUp, install, ON_BUN, type Served, serve } from "./test-support/next-app.ts";

afterAll(cleanUp);

const HANDLER = "domain/order/commands/place-order.ts";
const PAGE = "app/orders/[orderId]/page.tsx";

const replaceIn = async (path: string, from: string, to: string): Promise<void> => {
  const text = await readFile(path, "utf8");
  expect(text).toContain(from);
  await writeFile(path, text.replace(from, to));
};

const placed = async ({ url }: Served): Promise<string | undefined> => {
  const body = JSON.stringify({ product: "tea" });
  const response = await fetch(`${url}/api/orders`, { method: "POST", body });
  // A request may meet a change half compiled.
  if (response.status !== 200) return undefined;
  return ((await response.json()) as { readonly product: string }).product;
};

const pageOf = async ({ url }: Served): Promise<string> =>
  (await fetch(`${url}/orders/none`)).text();

const boots = ({ output }: Served): number => output().split("bounda app created").length - 1;

describe.skipIf(ON_BUN)("the project changed under next dev", () => {
  it("reaches the next request without a restart, and an unrelated change restarts no app", {
    timeout: 150_000,
  }, async () => {
    const app = await install();
    const at = (path: string): string => join(app, path);
    const server = await serve(app, "dev", at("app.db"));
    const sees = (product: string) =>
      expect.poll(() => placed(server), { timeout: 30_000, interval: 200 }).toBe(product);

    // Another route, compiled for the first time, and a page edited.
    await sees("tea");
    expect(await pageOf(server)).toContain("no order");
    await fetch(server.url);
    await replaceIn(at(PAGE), "no order", "nothing here");
    await expect.poll(() => pageOf(server), { timeout: 30_000 }).toContain("nothing here");
    await sees("tea");
    expect(boots(server)).toBe(1);

    await writeFile(at("lib/mark.ts"), 'export const mark = " (new)";\n');
    await replaceIn(
      at(HANDLER),
      "product: command.payload.product }",
      "product: command.payload.product + mark }",
    );
    await replaceIn(at(HANDLER), "import type", 'import { mark } from "@/lib/mark";\nimport type');
    await sees("tea (new)");
    // Only the handler reaches it, and the generator does not watch it.
    await replaceIn(at("lib/mark.ts"), "new", "newer");
    await sees("tea (newer)");
    await pageOf(server);
    const settled = boots(server);
    await pageOf(server);
    await sees("tea (newer)");
    expect(boots(server)).toBe(settled);

    // A module added is in the registry with nothing run by hand, and one removed goes.
    const registry = () => readFile(at(".bounda/registry.ts"), "utf8");
    const added = at("domain/order/order-paid.ts");
    await writeFile(added, "export const evolve = () => ({ paid: true });\n");
    await expect.poll(registry, { timeout: 30_000 }).toContain("order-paid.ts");
    await sees("tea (newer)");
    await rm(added);
    await expect.poll(registry, { timeout: 30_000 }).not.toContain("order-paid.ts");
    await sees("tea (newer)");
    await server.stop();
  });
});
