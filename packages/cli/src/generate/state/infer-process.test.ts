import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Project, Snapshot } from "typescript/unstable/async";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { generate } from "../generate.ts";

interface Running {
  // Every snapshot asked for, this one included.
  readonly snapshots: number;
  kill(): void;
}

// What happens to TypeScript once it has been asked for a snapshot, before it is answered.
const typescript = vi.hoisted(() => ({
  asked: (_: Running): void => {},
  opened: (_: Project): void => {},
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
      typescript.asked({
        snapshots: this.#snapshots,
        kill: () => client.process.kill("SIGKILL"),
      });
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
    typescript.asked = ({ kill }) => kill();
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

  it("fails, instead of waiting for good, when it ends while it infers", async () => {
    typescript.asked = ({ snapshots, kill }) => {
      if (snapshots === 2) kill();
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
