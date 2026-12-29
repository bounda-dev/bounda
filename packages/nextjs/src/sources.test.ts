import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { changedSince, sourcesOf } from "./sources.ts";

const directories: string[] = [];

afterAll(async () => {
  for (const directory of directories) await rm(directory, { recursive: true, force: true });
});

const project = async () => {
  const root = await mkdtemp(join(tmpdir(), "bounda-sources-"));
  directories.push(root);
  const write = async (path: string, content = "") => {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  };
  await write("domain/order/order-placed.ts", "1");
  // Whether `edit` changes what the generator reads.
  const seen = async (appDir: string, edit: () => Promise<void>): Promise<boolean> => {
    const before = sourcesOf({ root, appDir });
    await edit();
    return sourcesOf({ root, appDir }) !== before;
  };
  return { root, write, seen };
};

describe("sourcesOf", () => {
  it("tells a module changed, added, renamed or removed, and the files at the root", async () => {
    const { root, write, seen } = await project();
    const at = (name: string) => join(root, "domain/order", name);
    expect(await seen(".", async () => undefined)).toBe(false);
    expect(await seen(".", () => write("domain/order/order-placed.ts", "22"))).toBe(true);
    expect(await seen(".", () => write("read/orders/view.ts"))).toBe(true);
    expect(await seen(".", () => rename(at("order-placed.ts"), at("order-paid.ts")))).toBe(true);
    expect(await seen(".", () => rm(at("order-paid.ts")))).toBe(true);
    expect(await seen(".", () => write("bounda.audit.ts"))).toBe(true);
    expect(await seen(".", () => write("bounda.personal-data.ts"))).toBe(true);
  });

  it("leaves out what the generator writes, and at the root what is beside its sources", async () => {
    const { write, seen } = await project();
    expect(await seen(".", () => write("domain/order/+types/order-placed.ts"))).toBe(false);
    expect(await seen(".", () => write(".bounda/registry.ts"))).toBe(false);
    expect(await seen(".", () => write("lib/bounda.ts"))).toBe(false);
  });

  it("takes the whole of src/, where a module beside them may shape a state", async () => {
    const { write, seen } = await project();
    expect(await seen("src", () => write("src/lib/money.ts"))).toBe(true);
    expect(await seen("src", () => write("domain/order/order-paid.ts"))).toBe(false);
  });
});

describe("changedSince", () => {
  it("tells a file changed or gone since, but not what the generator wrote", async () => {
    const { root, write } = await project();
    await write(".bounda/registry.ts");
    const module = join(root, "domain/order/order-placed.ts");
    const minute = 60_000;
    expect(changedSince(Date.now() + minute, [module])).toBe(false);
    expect(changedSince(Date.now() - minute, [module])).toBe(true);
    expect(changedSince(Date.now() + minute, [module, join(root, "gone.ts")])).toBe(true);
    expect(changedSince(Date.now() - minute, [join(root, ".bounda/registry.ts")])).toBe(false);
  });
});
