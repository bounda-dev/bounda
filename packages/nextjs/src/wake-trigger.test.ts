import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hasWakeTrigger } from "./wake-trigger.ts";

const ROUTE = "app/api/bounda/route.ts";
const directories: string[] = [];

afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true });
});

const project = async (files: Readonly<Record<string, unknown>>): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "bounda-wake-"));
  directories.push(root);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), JSON.stringify(content));
  }
  return root;
};

const triggering = (topic: string) => ({
  functions: {
    "app/api/slow/route.ts": { maxDuration: 60 },
    [ROUTE]: { experimentalTriggers: [{ type: "queue/v2beta", topic }] },
  },
});

describe("hasWakeTrigger", () => {
  it.each([
    ["vercel.json triggers the route", { "vercel.json": triggering("bounda"), [ROUTE]: "" }, true],
    [
      "vercel.ts does, which Vercel writes there",
      { ".vercel/vercel.json": triggering("bounda"), [ROUTE]: "" },
      true,
    ],
    [
      "a pattern names it",
      {
        "vercel.json": {
          functions: { "app/api/**": { experimentalTriggers: [{ topic: "bounda" }] } },
        },
        [ROUTE]: "",
      },
      true,
    ],
    ["the route is missing", { "vercel.json": triggering("bounda") }, false],
    ["the topic is another", { "vercel.json": triggering("orders"), [ROUTE]: "" }, false],
    ["vercel.json triggers nothing", { "vercel.json": {}, [ROUTE]: "" }, false],
    ["there is no configuration", { [ROUTE]: "" }, false],
  ])("when %s", async (_, files, expected) => {
    expect(hasWakeTrigger(await project(files))).toBe(expected);
  });
});
