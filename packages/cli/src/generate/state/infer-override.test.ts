import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { generate } from "../generate.ts";

// As when an override gives the CLI a TypeScript that exports no such module.
vi.mock("typescript/unstable/async", () => {
  throw new Error("ERR_PACKAGE_PATH_NOT_EXPORTED");
});

it("says that another TypeScript took the place of its own", async () => {
  const root = await mkdtemp(join(tmpdir(), "bounda-infer-override-"));
  try {
    await mkdir(join(root, "app/domain/box"), { recursive: true });
    await writeFile(
      join(root, "app/domain/box/box-made.ts"),
      "export const begin = () => ({ size: 1 });\n",
    );
    await writeFile(join(root, "tsconfig.json"), "{}");
    expect((await generate({ root })).warnings).toEqual([
      {
        module: "box",
        message:
          'the TypeScript 7.0 that @bounda-dev/cli depends on is not the one it finds, as when the project overrides the version of "typescript" for every package; let @bounda-dev/cli keep its own. State stays core.UnknownState; declare initialState in app/domain/box/state.ts to type it',
      },
    ]);
    expect(await readFile(join(root, ".bounda/types.ts"), "utf8")).toContain(
      "export type BoxState = core.UnknownState;",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
