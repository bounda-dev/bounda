import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Registry } from "@bounda-dev/core";
import { createTestApp } from "@bounda-dev/core/testing";
import { afterAll, describe, expect, it } from "vitest";
import { generateProject } from "./generate.ts";

const temporary: string[] = [];

afterAll(async () => {
  await Promise.all(temporary.map((root) => rm(root, { recursive: true, force: true })));
});

const POLICY = "app/domain/order/policies/notify.ts";

// A project whose policy, projection and upcast module declare `on`, `formerly` and `merged`.
const FILES: Readonly<Record<string, string>> = {
  "app/domain/order/order-placed.ts": "export const evolve = ({ state }) => state;\n",
  "app/domain/order/order-paid.ts": "export const evolve = ({ state }) => state;\n",
  "app/domain/order/order-placed.upcast.ts":
    'export const formerly = ["OrderCreated"];\nexport const merged = ["OrderImported"];\n',
  [POLICY]: 'export const on = ["OrderPlaced", "OrderPaid"];\nexport const handler = () => {};\n',
  "app/read/orders/view.ts":
    "export const fields = ({ f }) => ({ orderId: f.string().primaryKey().notPersonal() });\n",
  "app/read/orders/projections/order/settled.ts":
    'export const on = "OrderPaid";\nexport const project = () => {};\n',
};

const write = async (root: string, files: Readonly<Record<string, string>>): Promise<void> => {
  for (const [file, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), content);
  }
};

// Generates the project, then rewrites what `after` holds, as an edit made since would, and
// starts a test app on the registry the generator wrote.
const start = async (after: Readonly<Record<string, string>> = {}): Promise<void> => {
  const root = await mkdtemp(join(tmpdir(), "bounda-read-at-start-"));
  temporary.push(root);
  await write(root, FILES);
  await generateProject({ root, inferState: false });
  await write(root, after);
  const { registry } = (await import(pathToFileURL(join(root, ".bounda/registry.ts")).href)) as {
    readonly registry: Registry;
  };
  const { app } = await createTestApp({ registry });
  await app.stop();
};

describe("a generated registry at the start", () => {
  it("starts the app whose modules export what the generator read", async () => {
    await expect(start()).resolves.toBeUndefined();
  });

  it("refuses an on, a formerly or a merged written since the generator ran", async () => {
    await expect(
      start({
        [POLICY]: 'export const on = ["OrderPlaced"];\nexport const handler = () => {};\n',
        "app/domain/order/order-placed.upcast.ts": 'export const formerly = ["OrderCreated"];\n',
      }),
    ).rejects.toThrow(
      [
        "Invalid registry:",
        '  aggregates.order.upcasts.orderPlaced: exports no merged but bounda generate read ["OrderImported"]: write it as a literal and run bounda generate again',
        '  aggregates.order.policies.notify: exports on = ["OrderPlaced"] but bounda generate read ["OrderPlaced", "OrderPaid"]: write it as a literal and run bounda generate again',
      ].join("\n"),
    );
    await expect(
      start({
        "app/read/orders/projections/order/settled.ts": "export const project = () => {};\n",
      }),
    ).rejects.toThrow(
      'readModels.orders.projections.order.settled: exports no on but bounda generate read "OrderPaid": write it as a literal and run bounda generate again',
    );
  });
});
