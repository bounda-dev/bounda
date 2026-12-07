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

// Generates the project, its files written over by `before`, then rewrites what `after` holds, as
// an edit made since would, and starts a test app on the registry the generator wrote.
const start = async (
  after: Readonly<Record<string, string>> = {},
  before: Readonly<Record<string, string>> = {},
): Promise<void> => {
  const root = await mkdtemp(join(tmpdir(), "bounda-read-at-start-"));
  temporary.push(root);
  await write(root, { ...FILES, ...before });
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

  it("starts the app on every form of literal the generator reads", async () => {
    for (const on of [
      '["OrderPlaced", "OrderPaid"] as const',
      '["OrderPlaced", "OrderPaid"] as const satisfies readonly string[]',
      '"OrderPaid"',
      "[`OrderPlaced`, `OrderPaid`]",
      '[\n  // placed\n  "OrderPlaced",\n  "OrderPaid", // paid\n]',
    ]) {
      const policy = `export const on = ${on};\nexport const handler = () => {};\n`;
      await expect(start({}, { [POLICY]: policy }), policy).resolves.toBeUndefined();
    }
    const listed =
      'const triggers = ["OrderPlaced", "OrderPaid"] as const;\nexport { triggers as on };\nexport const handler = () => {};\n';
    await expect(start({}, { [POLICY]: listed })).resolves.toBeUndefined();
  });

  it("starts the app on a declaration among statements whose ends the reader once misread", async () => {
    // A regular expression first on its line, after a type and followed by a space, and a line
    // that starts with [ after an as clause, without semicolons.
    await expect(
      start(
        {},
        {
          "app/read/orders/projections/order/settled.ts":
            'type Row = string\n/`/ .test("x")\nexport const on = "OrderPaid"\nexport const project = () => {}\n',
          [POLICY]:
            'export const on = ["OrderPlaced", "OrderPaid"] as const\n[1, 2].forEach((n) => n)\nexport const handler = () => {}\n',
        },
      ),
    ).resolves.toBeUndefined();
  });

  it("refuses an empty formerly or merged before writing the registry", async () => {
    await expect(
      start({}, { "app/domain/order/order-placed.upcast.ts": "export const formerly = [];\n" }),
    ).rejects.toThrow('export "formerly" must be a non-empty array');
    await expect(
      start(
        {},
        {
          "app/domain/order/order-placed.upcast.ts":
            'export const formerly = ["OrderCreated"];\nexport const merged = [];\n',
        },
      ),
    ).rejects.toThrow('export "merged" must be a non-empty array');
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
        '  aggregates.order.upcasts.orderPlaced: exports no merged but bounda generate read ["OrderImported"]: run bounda generate again if the module changed since it ran; otherwise declare merged alone, as a literal of what the module exports, and change it nowhere',
        '  aggregates.order.policies.notify: exports on = ["OrderPlaced"] but bounda generate read ["OrderPlaced", "OrderPaid"]: run bounda generate again if the module changed since it ran; otherwise declare on alone, as a literal of what the module exports, and change it nowhere',
      ].join("\n"),
    );
    await expect(
      start({
        "app/read/orders/projections/order/settled.ts": "export const project = () => {};\n",
      }),
    ).rejects.toThrow(
      'readModels.orders.projections.order.settled: exports no on but bounda generate read "OrderPaid": run bounda generate again if the module changed since it ran; otherwise declare on alone, as a literal of what the module exports, and change it nowhere',
    );
  });

  it("refuses an on or a formerly the module changes after declaring it, which the generator reads as declared", async () => {
    const declared = 'export const on = ["OrderPlaced"]\n';
    const changed = (change: string) => start({}, { [POLICY]: `${declared}${change}` });
    const refusal =
      'aggregates.order.policies.notify: exports on = ["OrderPlaced", "OrderPaid"] but bounda generate read ["OrderPlaced"]: run bounda generate again if the module changed since it ran; otherwise declare on alone, as a literal of what the module exports, and change it nowhere';
    for (const change of [
      'const grow = <T,>(xs: T[]): T[] => { xs.push("OrderPaid" as T); return xs }\nexport const size = grow<string>(on).length\n',
      'type Row = { id: string }\n(on as string[]).push("OrderPaid")\n',
      'const pick = (on: { default: string }) => on.default\non.push("OrderPaid")\n',
    ]) {
      await expect(changed(`${change}export const handler = () => {}\n`), change).rejects.toThrow(
        refusal,
      );
    }
    await expect(
      start(
        {},
        {
          "app/domain/order/order-placed.upcast.ts":
            'export const formerly = ["OrderCreated"]\nexport const merged = ["OrderImported"]\nformerly.push("OrderOpened")\n',
        },
      ),
    ).rejects.toThrow(
      'aggregates.order.upcasts.orderPlaced: exports formerly = ["OrderCreated", "OrderOpened"] but bounda generate read ["OrderCreated"]: run bounda generate again if the module changed since it ran; otherwise declare formerly alone, as a literal of what the module exports, and change it nowhere',
    );
  });
});
