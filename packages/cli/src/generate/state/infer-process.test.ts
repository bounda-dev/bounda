import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Project, Snapshot } from "typescript/unstable/async";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { generate } from "../generate.ts";

// What a test does to TypeScript once it has been asked for its nth snapshot, before it answers,
// and to each project it opens.
const typescript = vi.hoisted(() => ({
  asked: (_: number): void => {},
  opened: (_: Project): void => {},
  kill: (): void => {},
}));

vi.mock("typescript/unstable/async", async (original) => {
  const actual = await original<typeof import("typescript/unstable/async")>();
  class API extends actual.API {
    #snapshots = 0;

    override async updateSnapshot(
      ...args: Parameters<InstanceType<typeof actual.API>["updateSnapshot"]>
    ): Promise<Snapshot> {
      this.#snapshots += 1;
      const { client } = this as unknown as { client: { process: { kill(signal: string): void } } };
      const answer = super.updateSnapshot(...args);
      typescript.kill = () => client.process.kill("SIGKILL");
      typescript.asked(this.#snapshots);
      const snapshot = await answer;
      for (const project of snapshot.getProjects()) typescript.opened(project);
      return snapshot;
    }
  }
  return { ...actual, API };
});

const repoRoot = resolve(import.meta.dirname, "../../../../..");
const temporary: string[] = [];

const projectOf = async (files: Readonly<Record<string, string>>): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "bounda-infer-process-"));
  temporary.push(root);
  const project = {
    ...files,
    "tsconfig.json": JSON.stringify({
      extends: join(repoRoot, "tsconfig.base.json"),
      compilerOptions: {
        isolatedDeclarations: false,
        declaration: false,
        types: [],
        paths: { "@bounda-dev/core": [join(repoRoot, "packages/core/src/index.ts")] },
      },
      include: [".", ".bounda/**/*"],
    }),
  };
  for (const [path, content] of Object.entries(project)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  return root;
};

afterEach(() => {
  typescript.asked = () => {};
  typescript.opened = () => {};
});

afterAll(async () => {
  await Promise.all(temporary.map((root) => rm(root, { recursive: true, force: true })));
});

describe("the process TypeScript answers from", () => {
  const ticket = {
    "app/domain/ticket/ticket-opened.ts": 'export const begin = () => ({ status: "open" });\n',
  };

  it("leaves the state untyped, with a warning, when it ends while it opens the project", async () => {
    typescript.asked = () => typescript.kill();
    const root = await projectOf(ticket);
    const report = await generate({ root });
    expect(report.warnings).toEqual([
      {
        module: "ticket",
        message: expect.stringMatching(
          /^TypeScript could not open .*tsconfig\.json: TypeScript ended before it answered \(.+\)\. State stays core\.UnknownState;/,
        ),
      },
    ]);
    expect(await readFile(join(root, ".bounda/types.ts"), "utf8")).toContain(
      "export type TicketState = core.UnknownState;",
    );
  });

  // Enough at once that some are still being written when it ends, which a failed write must not
  // turn into the end of this process too.
  it("fails the same with many requests under way", async () => {
    const root = await projectOf(
      Object.fromEntries(
        Array.from({ length: 200 }, (_, index) => [
          `app/domain/a${index % 20}/e${index}.ts`,
          `export const evolve = () => ({ field${index}: ${index} });\n`,
        ]),
      ),
    );
    typescript.opened = ({ program }) => {
      const getSourceFile = program.getSourceFile.bind(program);
      let asked = 0;
      program.getSourceFile = (file) => {
        asked += 1;
        if (asked === 60) typescript.kill();
        return getSourceFile(file);
      };
    };
    await expect(generate({ root })).rejects.toThrow(
      /^TypeScript ended before it answered \(.+\)$/,
    );
  });

  it("fails, instead of waiting for good, when it ends while it infers", async () => {
    typescript.asked = (snapshots) => {
      if (snapshots === 2) typescript.kill();
    };
    const root = await projectOf(ticket);
    await expect(generate({ root })).rejects.toThrow(
      /^TypeScript ended before it answered \(.+\)$/,
    );
  });
});

describe("what is asked at once", () => {
  it("warns in the order of the events, whichever is answered first", async () => {
    typescript.opened = ({ program }) => {
      const getSourceFile = program.getSourceFile.bind(program);
      program.getSourceFile = async (file) => {
        if (String(file).endsWith("a-first.ts")) await delay(50);
        return getSourceFile(file);
      };
    };
    const root = await projectOf({
      "app/domain/ticket/a-first.ts": "export const evolve = 1;\n",
      "app/domain/ticket/b-second.ts": "export const evolve = 2;\n",
    });
    const report = await generate({ root });
    expect(report.warnings.map(({ message }) => message)).toEqual([
      "app/domain/ticket/a-first.ts: evolve has no call signature, so it was skipped",
      "app/domain/ticket/b-second.ts: evolve has no call signature, so it was skipped",
    ]);
  });
});
