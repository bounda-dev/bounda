import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { CreateOptions } from "./options.ts";
import { renderTemplate, scaffoldProject } from "./scaffold.ts";

const templateRoot = resolve(import.meta.dirname, "../template");
const temporary: string[] = [];
const versions = {
  bounda: "^0.1.0-alpha.0",
  typescript: "^7",
  vitest: "^5",
  typesNode: "^26",
  next: "^16",
  react: "^19",
  reactRouter: "^8",
  vite: "^8",
  isbot: "^5",
  typesReact: "^19",
  typesReactDom: "^19.1",
  wrangler: "^4",
  cloudflareVitestPlugin: "^1.2",
  cloudflareVitePlugin: "^1.63",
};

const directory = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "create-bounda-"));
  temporary.push(root);
  return join(root, "shop");
};

interface PackageJson {
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly devDependencies?: Readonly<Record<string, string>>;
  readonly peerDependencies?: Readonly<Record<string, string>>;
  readonly peerDependenciesMeta?: Readonly<Record<string, { readonly optional?: boolean }>>;
}

const packageJsonAt = async (path: string): Promise<PackageJson> =>
  JSON.parse(await readFile(path, "utf8")) as PackageJson;

const dependenciesIn = async (path: string): Promise<Readonly<Record<string, string>>> => {
  const { dependencies, devDependencies } = await packageJsonAt(path);
  return { ...dependencies, ...devDependencies };
};

const requiredPeersOf = async (name: string): Promise<readonly string[]> => {
  const { peerDependencies = {}, peerDependenciesMeta = {} } = await packageJsonAt(
    resolve(import.meta.dirname, "../node_modules", name, "package.json"),
  );
  return Object.keys(peerDependencies).filter(
    (peer) => peerDependenciesMeta[peer]?.optional !== true,
  );
};

afterAll(async () => {
  await Promise.all(temporary.map((root) => rm(root, { recursive: true, force: true })));
});

describe("renderTemplate", () => {
  it("replaces every placeholder and rejects unknown ones", () => {
    expect(renderTemplate({ content: "{{a}}-{{b}}-{{a}}", values: { a: "1", b: "2" } })).toBe(
      "1-2-1",
    );
    expect(() => renderTemplate({ content: "{{nope}}", values: {} })).toThrow(
      'template refers to an unknown value "nope"',
    );
  });

  it("keeps the lines of a section that applies, drops those of one that does not and rejects unknown ones", () => {
    const content = "a\n{{#x}}\n{{v}}\nb\n{{/x}}\nc\n{{#y}}\nd\n{{/y}}\n{{#x}}\ne\n{{/x}}\n";
    const values = { v: "1" };
    expect(renderTemplate({ content, values, sections: { x: true, y: false } })).toBe(
      "a\n1\nb\nc\ne\n",
    );
    expect(renderTemplate({ content, values, sections: { x: false, y: true } })).toBe("a\nc\nd\n");
    expect(() => renderTemplate({ content, values, sections: { x: true } })).toThrow(
      'template refers to an unknown section "y"',
    );
    expect(() =>
      renderTemplate({ content: "{{#x}}\nnever closed\n", values, sections: { x: true } }),
    ).toThrow('template refers to an unknown value "#x"');
  });
});

describe("scaffoldProject", () => {
  it("lays the base, SQLite and the Node script, renders templates and renames _gitignore", async () => {
    const target = await directory();
    const report = await scaffoldProject({
      templateRoot,
      options: {
        directory: target,
        name: "shop",
        runtime: "node",
        framework: "none",
        database: "sqlite",
        packageManager: "pnpm",
        install: true,
        git: true,
      },
      versions,
    });
    expect(report.files).toEqual([
      ".env",
      ".gitignore",
      "AGENTS.md",
      "README.md",
      "app/domain/order/commands/place-order.ts",
      "app/domain/order/order-placed.ts",
      "app/read/orders/projections/bounda/personal-data-forgotten.ts",
      "app/read/orders/projections/order/order-placed.ts",
      "app/read/orders/queries/list-orders.ts",
      "app/read/orders/view.ts",
      "bounda.config.ts",
      "bounda.personal-data.ts",
      "package.json",
      "src/main.ts",
      "tests/orders.test.ts",
      "tsconfig.json",
      "vitest.config.ts",
    ]);
    const packageJson = JSON.parse(await readFile(join(target, "package.json"), "utf8"));
    expect(packageJson).toMatchObject({
      name: "shop",
      dependencies: {
        "@bounda-dev/core": "^0.1.0-alpha.0",
        "@bounda-dev/sqlite": "^0.1.0-alpha.0",
      },
      devDependencies: { "@bounda-dev/cli": "^0.1.0-alpha.0", typescript: "^7", vitest: "^5" },
      scripts: { prepare: "bounda generate" },
    });
    expect(await readFile(join(target, "bounda.config.ts"), "utf8")).toContain(
      "@bounda-dev/sqlite",
    );
    expect(await readFile(join(target, "bounda.config.ts"), "utf8")).toContain(
      'const location = "eu";',
    );
    // The tenant's key and the forget ledger each in a file of their own, apart from the database
    // and out of Git.
    expect(await readFile(join(target, "bounda.config.ts"), "utf8")).toContain(
      'forgetLedger: {\n        store: sqlite({\n          path: process.env.BOUNDA_LEDGER_DB ?? "./ledger/forget-ledger.db",\n          location,',
    );
    expect(await readFile(join(target, "README.md"), "utf8")).toContain("pnpm install");
    expect(await readFile(join(target, ".gitignore"), "utf8")).toContain(".bounda/");
    expect(await readFile(join(target, ".gitignore"), "utf8")).toMatch(
      /^data\/\nkeys\/\nledger\/$/m,
    );
    expect(await readFile(join(target, "AGENTS.md"), "utf8")).toContain(
      "node_modules/@bounda-dev/core/docs/",
    );
    expect(await readFile(join(target, "AGENTS.md"), "utf8")).toContain(
      "lives in small modules under `app/`, and",
    );
    expect(await readFile(join(target, "AGENTS.md"), "utf8")).not.toContain("Next.js");
    await expect(readFile(join(target, "CLAUDE.md"), "utf8")).rejects.toThrow();
  });

  it("uses the PostgreSQL layer when asked", async () => {
    const target = await directory();
    const report = await scaffoldProject({
      templateRoot,
      options: {
        directory: target,
        name: "shop",
        runtime: "node",
        framework: "none",
        database: "postgresql",
        packageManager: "npm",
        install: true,
        git: true,
      },
      versions,
    });
    expect(report.files).toContain(".env.example");
    expect(await readFile(join(target, ".env.example"), "utf8")).toContain("5432/shop");
    expect(await readFile(join(target, ".env.example"), "utf8")).toMatch(
      /^FORGET_LEDGER_URL=postgres:\/\/postgres:postgres@localhost:5432\/shop_ledger$/m,
    );
    expect(await readFile(join(target, ".env"), "utf8")).toMatch(
      /^FORGET_LEDGER_URL=postgres:\/\/postgres:postgres@localhost:5432\/shop_ledger$/m,
    );
    expect(await readFile(join(target, ".env.example"), "utf8")).not.toMatch(
      /^BOUNDA_MASTER_KEY=/m,
    );
    expect(await readFile(join(target, ".env"), "utf8")).toMatch(
      /^BOUNDA_MASTER_KEY=[A-Za-z0-9+/]{43}=$/m,
    );
    expect(await readFile(join(target, "bounda.config.ts"), "utf8")).toContain(
      "@bounda-dev/postgresql",
    );
    expect(await readFile(join(target, "bounda.config.ts"), "utf8")).toContain(
      "forgetLedger: { store: postgresql({ url: ledger, location }) }",
    );
    expect(await readFile(join(target, "bounda.config.ts"), "utf8")).toContain(
      'const location = "eu";',
    );
    expect(JSON.parse(await readFile(join(target, "package.json"), "utf8")).dependencies).toEqual({
      "@bounda-dev/core": "^0.1.0-alpha.0",
      "@bounda-dev/postgresql": "^0.1.0-alpha.0",
    });
  });

  it("says in a PostgreSQL project's README how to start its three databases, and nothing of them in a SQLite one's", async () => {
    for (const framework of ["none", "react-router", "nextjs"] as const) {
      const readmeOn = async (database: "sqlite" | "postgresql") => {
        const target = await directory();
        const { files } = await scaffoldProject({
          templateRoot,
          options: {
            directory: target,
            name: "shop",
            runtime: "node",
            framework,
            database,
            packageManager: "npm",
            install: true,
            git: true,
          },
          versions,
        });
        return { target, files, readme: await readFile(join(target, "README.md"), "utf8") };
      };
      const postgresql = await readmeOn("postgresql");
      expect(postgresql.files).toContain("compose.yaml");
      // Before the first command that needs them.
      expect(postgresql.readme).toMatch(
        framework === "none"
          ? /\nnpm test\ndocker compose up --wait .*\nnpm start /
          : /\nnpm test .*\ndocker compose up --wait .*\nnpm run dev /,
      );
      expect(postgresql.readme).toContain("three PostgreSQL databases: `shop`, `shop_keys`");
      expect(postgresql.readme).toContain("`shop_ledger`");
      expect(postgresql.readme).not.toContain("{{");
      // Data of its own, though another project was created under the same name.
      const volumeOf = async ({ target }: { readonly target: string }) =>
        /name: (bounda-postgres-[0-9a-f]{12})$/m.exec(
          await readFile(join(target, "compose.yaml"), "utf8"),
        )?.[1];
      expect(await volumeOf(postgresql)).toBeDefined();
      expect(await volumeOf(postgresql)).not.toBe(await volumeOf(await readmeOn("postgresql")));
      const sqlite = await readmeOn("sqlite");
      expect(sqlite.files).not.toContain("compose.yaml");
      expect(sqlite.readme).not.toMatch(/postgres|docker|compose|\{\{/i);
    }
  });

  it("lays React Router and its Node files over the base and the database", async () => {
    const target = await directory();
    const report = await scaffoldProject({
      templateRoot,
      options: {
        directory: target,
        name: "shop",
        runtime: "node",
        framework: "react-router",
        database: "sqlite",
        packageManager: "pnpm",
        install: true,
        git: true,
      },
      versions,
    });
    expect(report.files).toEqual([
      ".env",
      ".gitignore",
      "AGENTS.md",
      "README.md",
      "app/app.css",
      "app/domain/order/commands/place-order.ts",
      "app/domain/order/order-placed.ts",
      "app/entry.server.tsx",
      "app/read/orders/projections/bounda/personal-data-forgotten.ts",
      "app/read/orders/projections/order/order-placed.ts",
      "app/read/orders/queries/list-orders.ts",
      "app/read/orders/view.ts",
      "app/root.tsx",
      "app/routes.ts",
      "app/routes/home.tsx",
      "bounda.config.ts",
      "bounda.personal-data.ts",
      "package.json",
      "public/favicon.ico",
      "public/favicon.svg",
      "react-router.config.ts",
      "tests/orders.test.ts",
      "tsconfig.json",
      "vite.config.ts",
      "vitest.config.ts",
    ]);
    const manifest = JSON.parse(await readFile(join(target, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    expect(manifest.scripts.dev).toBe("react-router dev");
    expect(manifest.scripts.typecheck).toBe(
      "react-router typegen && tsc --noEmit -p tsconfig.json",
    );
    expect(manifest.dependencies).toMatchObject({
      "@bounda-dev/react-router": "^0.1.0-alpha.0",
      "@bounda-dev/sqlite": "^0.1.0-alpha.0",
      "react-router": "^8",
      react: "^19",
      isbot: "^5",
    });
    expect(manifest.devDependencies).toMatchObject({
      "@react-router/dev": "^8",
      "@types/react": "^19",
      "@types/react-dom": "^19.1",
      vite: "^8",
    });
    expect(await readFile(join(target, ".gitignore"), "utf8")).toContain(".react-router/");
    expect(await readFile(join(target, "README.md"), "utf8")).toContain("pnpm dev");
  });

  it("lays Next.js over the base, with Bounda's modules beside the routes", async () => {
    const target = await directory();
    const report = await scaffoldProject({
      templateRoot,
      options: {
        directory: target,
        name: "shop",
        runtime: "node",
        framework: "nextjs",
        database: "sqlite",
        packageManager: "pnpm",
        install: true,
        git: true,
      },
      versions,
    });
    expect(report.files).toEqual([
      ".env",
      ".gitignore",
      "AGENTS.md",
      "README.md",
      "app/actions.ts",
      "app/globals.css",
      "app/layout.tsx",
      "app/order-form.tsx",
      "app/page.tsx",
      "bounda.config.ts",
      "bounda.personal-data.ts",
      "domain/order/commands/place-order.ts",
      "domain/order/order-placed.ts",
      "lib/bounda.ts",
      "next.config.ts",
      "package.json",
      "public/favicon.ico",
      "public/favicon.svg",
      "read/orders/projections/bounda/personal-data-forgotten.ts",
      "read/orders/projections/order/order-placed.ts",
      "read/orders/queries/list-orders.ts",
      "read/orders/view.ts",
      "tests/orders.test.ts",
      "tsconfig.json",
      "vitest.config.ts",
    ]);
    const manifest = JSON.parse(await readFile(join(target, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    expect(manifest.scripts).toMatchObject({
      prepare: "bounda generate --app-dir . && next typegen",
      generate: "bounda generate --app-dir . && next typegen",
      dev: "next dev",
      build: "next build",
      start: "next start",
    });
    expect(manifest.dependencies).toEqual({
      "@bounda-dev/core": "^0.1.0-alpha.0",
      "@bounda-dev/nextjs": "^0.1.0-alpha.0",
      "@bounda-dev/sqlite": "^0.1.0-alpha.0",
      next: "^16",
      react: "^19",
      "react-dom": "^19",
    });
    expect(await readFile(join(target, "AGENTS.md"), "utf8")).toContain(
      "lives in small modules under `domain/` and `read/`,",
    );
    expect(await readFile(join(target, "AGENTS.md"), "utf8")).toContain("the\nroutes of Next.js");
    const gitignore = await readFile(join(target, ".gitignore"), "utf8");
    expect(gitignore).toContain(".next/");
    expect(gitignore).toContain(".env*");
    // Of the root alone: an aggregate or a route may be called `ledger` or `data`.
    expect(gitignore).toMatch(/^\/data\/\n\/keys\/\n\/ledger\/$/m);
  });

  it("gives Vercel what wakes the app to Next.js on PostgreSQL alone, whose README says how to deploy it", async () => {
    const scaffolded = async (
      framework: CreateOptions["framework"],
      database: CreateOptions["database"],
    ) => {
      const target = await directory();
      const { files } = await scaffoldProject({
        templateRoot,
        options: {
          directory: target,
          name: "shop",
          runtime: "node",
          framework,
          database,
          packageManager: "npm",
          install: true,
          git: true,
        },
        versions,
      });
      return { target, files, readme: await readFile(join(target, "README.md"), "utf8") };
    };
    const route = "app/api/bounda/route.ts";
    const forVercel = [".vercelignore", route, "vercel.json"];

    const { target, files, readme } = await scaffolded("nextjs", "postgresql");
    expect(files).toEqual(expect.arrayContaining(forVercel));
    expect(JSON.parse(await readFile(join(target, "vercel.json"), "utf8"))).toMatchObject({
      framework: "nextjs",
      // Frankfurt, under the `location` bounda.config.ts declares: Vercel's default is not.
      regions: ["fra1"],
      functions: { [route]: { experimentalTriggers: [{ type: "queue/v2beta", topic: "bounda" }] } },
    });
    // `vercel` would upload the master key of development.
    expect(await readFile(join(target, ".vercelignore"), "utf8")).toMatch(/^\.env\*$/m);
    const deploying = readme.slice(readme.indexOf("## Deploy to Vercel"));
    const config = await readFile(join(target, "bounda.config.ts"), "utf8");
    expect(config).toContain('const location = "eu";');
    const variables = new Set(config.match(/\b(?:[A-Z_]+_URL|BOUNDA_MASTER_KEY)\b/g));
    expect(variables.size).toBe(4);
    for (const variable of variables) expect(deploying).toContain(`\`${variable}\``);

    for (const [framework, database] of [
      ["nextjs", "sqlite"],
      ["react-router", "postgresql"],
      ["none", "postgresql"],
    ] as const) {
      const other = await scaffolded(framework, database);
      expect(other.files.filter((file) => forVercel.includes(file))).toEqual([]);
      expect(other.readme).not.toContain("Vercel");
    }
  });

  it.each(["react-router", "nextjs"] as const)(
    "writes the favicon of %s byte for byte",
    async (framework) => {
      const target = await directory();
      await scaffoldProject({
        templateRoot,
        options: {
          directory: target,
          name: "shop",
          runtime: "node",
          framework,
          database: "sqlite",
          packageManager: "npm",
          install: true,
          git: true,
        },
        versions,
      });
      const [written, original] = await Promise.all([
        readFile(join(target, "public/favicon.ico")),
        readFile(join(templateRoot, framework, "public/favicon.ico")),
      ]);
      expect(written.equals(original)).toBe(true);
    },
  );

  it("lays the Worker over the base and the Durable Object's storage", async () => {
    const target = await directory();
    const report = await scaffoldProject({
      templateRoot,
      options: {
        directory: target,
        name: "edge",
        runtime: "cloudflare",
        framework: "none",
        database: "durable-object",
        packageManager: "npm",
        install: true,
        git: true,
      },
      versions,
    });
    expect(report.files).toEqual([
      ".dev.vars",
      ".dev.vars.example",
      ".gitignore",
      "AGENTS.md",
      "README.md",
      "app/domain/order/commands/place-order.ts",
      "app/domain/order/order-placed.ts",
      "app/read/orders/projections/bounda/personal-data-forgotten.ts",
      "app/read/orders/projections/order/order-placed.ts",
      "app/read/orders/queries/list-orders.ts",
      "app/read/orders/view.ts",
      "bounda.config.ts",
      "bounda.personal-data.ts",
      "package.json",
      "public/index.html",
      "src/worker.ts",
      "tests/api.test.ts",
      "tests/orders.test.ts",
      "tsconfig.json",
      "vitest.config.ts",
      "wrangler.jsonc",
    ]);
    const manifest = JSON.parse(await readFile(join(target, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    expect(manifest.scripts).toMatchObject({
      generate: "bounda generate && wrangler types",
      build: "bounda generate",
      dev: "bounda generate && wrangler types && wrangler dev",
      deploy: "bounda generate && wrangler deploy",
      test: "bounda generate && vitest run",
    });
    expect(manifest.scripts).not.toHaveProperty("prepare");
    expect(manifest.dependencies).toEqual({
      "@bounda-dev/cloudflare": "^0.1.0-alpha.0",
      "@bounda-dev/core": "^0.1.0-alpha.0",
    });
    expect(manifest.devDependencies).toEqual({
      "@bounda-dev/cli": "^0.1.0-alpha.0",
      "@cloudflare/vitest-plugin": "^1.2",
      "@types/node": "^26",
      typescript: "^7",
      vite: "^8",
      vitest: "^5",
      wrangler: "^4",
    });
    expect(await readFile(join(target, "vitest.config.ts"), "utf8")).toContain("cloudflareTest");
    expect(await readFile(join(target, "bounda.config.ts"), "utf8")).toContain(
      `cloudflare({ jurisdiction: "eu" })`,
    );
    expect(await readFile(join(target, "wrangler.jsonc"), "utf8")).toContain('"name": "edge"');
    expect(await readFile(join(target, "wrangler.jsonc"), "utf8")).toContain(
      '"assets": { "directory": "./public" }',
    );
    expect(await readFile(join(target, "wrangler.jsonc"), "utf8")).toContain(
      '"upload_source_maps": true',
    );
    expect(await readFile(join(target, ".gitignore"), "utf8")).toContain(".wrangler/");
    expect(await readFile(join(target, "README.md"), "utf8")).toContain("npm run deploy");
  });

  it("lays React Router and its Cloudflare files over the base and the Durable Object's storage", async () => {
    const target = await directory();
    const report = await scaffoldProject({
      templateRoot,
      options: {
        directory: target,
        name: "web-edge",
        runtime: "cloudflare",
        framework: "react-router",
        database: "durable-object",
        packageManager: "npm",
        install: true,
        git: true,
      },
      versions,
    });
    expect(report.files).toEqual([
      ".dev.vars",
      ".dev.vars.example",
      ".gitignore",
      "AGENTS.md",
      "README.md",
      "app/app.css",
      "app/domain/order/commands/place-order.ts",
      "app/domain/order/order-placed.ts",
      "app/entry.server.tsx",
      "app/read/orders/projections/bounda/personal-data-forgotten.ts",
      "app/read/orders/projections/order/order-placed.ts",
      "app/read/orders/queries/list-orders.ts",
      "app/read/orders/view.ts",
      "app/root.tsx",
      "app/routes.ts",
      "app/routes/home.tsx",
      "bounda.config.ts",
      "bounda.personal-data.ts",
      "package.json",
      "public/favicon.ico",
      "public/favicon.svg",
      "react-router.config.ts",
      "tests/orders.test.ts",
      "tests/store.test.ts",
      "tsconfig.json",
      "vite.config.ts",
      "vitest.config.ts",
      "workers/app.ts",
      "wrangler.jsonc",
    ]);
    const manifest = JSON.parse(await readFile(join(target, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    expect(manifest.scripts).toMatchObject({
      generate: "bounda generate && wrangler types && react-router typegen",
      dev: "react-router dev",
      build: "react-router build",
      deploy: "react-router build && wrangler deploy",
      test: "bounda generate && vitest run",
    });
    expect(manifest.scripts).not.toHaveProperty("prepare");
    expect(manifest.dependencies).toEqual({
      "@bounda-dev/cloudflare": "^0.1.0-alpha.0",
      "@bounda-dev/core": "^0.1.0-alpha.0",
      "@bounda-dev/react-router": "^0.1.0-alpha.0",
      isbot: "^5",
      react: "^19",
      "react-dom": "^19",
      "react-router": "^8",
    });
    expect(manifest.devDependencies).toEqual({
      "@bounda-dev/cli": "^0.1.0-alpha.0",
      "@cloudflare/vite-plugin": "^1.63",
      "@cloudflare/vitest-plugin": "^1.2",
      "@react-router/dev": "^8",
      "@types/node": "^26",
      "@types/react": "^19",
      "@types/react-dom": "^19.1",
      typescript: "^7",
      vite: "^8",
      vitest: "^5",
      wrangler: "^4",
    });
    expect(await readFile(join(target, "vite.config.ts"), "utf8")).toContain(
      'cloudflare({ viteEnvironment: { name: "ssr" } })',
    );
    expect(await readFile(join(target, "vitest.config.ts"), "utf8")).toContain("cloudflareTest");
    expect(await readFile(join(target, "bounda.config.ts"), "utf8")).toContain(
      `cloudflare({ jurisdiction: "eu" })`,
    );
    const wrangler = await readFile(join(target, "wrangler.jsonc"), "utf8");
    expect(wrangler).toContain('"name": "web-edge"');
    expect(wrangler).toContain('"main": "./workers/app.ts"');
    expect(await readFile(join(target, "app/root.tsx"), "utf8")).toContain(
      'boundaMiddleware({ tenant: () => "default" })',
    );
    const gitignore = await readFile(join(target, ".gitignore"), "utf8");
    expect(gitignore).toContain(".react-router/");
    expect(gitignore).toContain(".wrangler/");
    expect(await readFile(join(target, "README.md"), "utf8")).toContain("npm run deploy");
  });

  it("allows the install scripts of a Cloudflare project's tools for pnpm, and for nothing else", async () => {
    const filesFor = async (options: Pick<CreateOptions, "runtime" | "packageManager">) => {
      const target = await directory();
      const { files } = await scaffoldProject({
        templateRoot,
        options: {
          directory: target,
          name: "shop",
          framework: "none",
          database: options.runtime === "cloudflare" ? "durable-object" : "sqlite",
          install: true,
          git: true,
          ...options,
        },
        versions,
      });
      return files;
    };
    expect(await filesFor({ runtime: "cloudflare", packageManager: "pnpm" })).toContain(
      "pnpm-workspace.yaml",
    );
    for (const packageManager of ["npm", "yarn", "bun"] as const) {
      expect(await filesFor({ runtime: "cloudflare", packageManager })).not.toContain(
        "pnpm-workspace.yaml",
      );
    }
    expect(await filesFor({ runtime: "node", packageManager: "pnpm" })).not.toContain(
      "pnpm-workspace.yaml",
    );
  });

  it("leaves the pnpm settings to the workspace a Cloudflare project belongs to", async () => {
    const workspace = await directory();
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, "pnpm-workspace.yaml"), "packages:\n  - apps/*\n");
    const { files } = await scaffoldProject({
      templateRoot,
      options: {
        directory: join(workspace, "apps/shop"),
        name: "shop",
        runtime: "cloudflare",
        framework: "none",
        database: "durable-object",
        packageManager: "pnpm",
        install: true,
        git: true,
      },
      versions,
    });
    expect(files).not.toContain("pnpm-workspace.yaml");
  });

  it("gives React Router on Cloudflare the shared root.tsx, but for the tenant its middleware names", async () => {
    const root = (layer: string) => readFile(join(templateRoot, layer, "app/root.tsx"), "utf8");
    const middleware = /\n(?:\/\/.*\n)*export const middleware[\s\S]*?\];\n/;
    const [shared, cloudflare] = await Promise.all([
      root("react-router"),
      root("cloudflare-react-router"),
    ]);
    expect(shared.match(middleware)?.[0]).toContain("[boundaMiddleware()]");
    expect(cloudflare.match(middleware)?.[0]).toContain(
      'boundaMiddleware({ tenant: () => "default" })',
    );
    expect(cloudflare.replace(middleware, "\n")).toBe(shared.replace(middleware, "\n"));
  });

  it.each([
    ["node", "none", "sqlite"],
    ["node", "none", "postgresql"],
    ["node", "react-router", "sqlite"],
    ["node", "react-router", "postgresql"],
    ["node", "nextjs", "sqlite"],
    ["node", "nextjs", "postgresql"],
    ["cloudflare", "none", "durable-object"],
    ["cloudflare", "react-router", "durable-object"],
  ] as const)(
    "lists what its tools expect beside them, which yarn 1 does not install: %s, %s, %s",
    async (runtime, framework, database) => {
      const target = await directory();
      await scaffoldProject({
        templateRoot,
        options: {
          directory: target,
          name: "shop",
          runtime,
          framework,
          database,
          packageManager: "yarn",
          install: true,
          git: true,
        },
        versions,
      });
      const listed = Object.keys(await dependenciesIn(join(target, "package.json")));
      const missing: string[] = [];
      for (const name of listed.filter((name) => !name.startsWith("@bounda-dev/"))) {
        for (const peer of await requiredPeersOf(name)) {
          if (!listed.includes(peer)) missing.push(`${peer}, for ${name}`);
        }
      }
      expect(missing).toEqual([]);
    },
  );

  it("spells every command in the README for the package manager", async () => {
    const target = await directory();
    await scaffoldProject({
      templateRoot,
      options: {
        directory: target,
        name: "shop",
        runtime: "node",
        framework: "none",
        database: "sqlite",
        packageManager: "bun",
        install: true,
        git: true,
      },
      versions,
    });
    const readme = await readFile(join(target, "README.md"), "utf8");
    expect(readme).toContain("bun install");
    expect(readme).toContain("bun run test");
    expect(readme).toContain("bun run start");
    expect(readme).toContain("bun run dev");
    expect(readme).toContain("bun run generate");
    expect(readme).not.toMatch(/bun test/);
  });

  it("accepts an empty directory and refuses a non-empty one", async () => {
    const target = await directory();
    await mkdir(target, { recursive: true });
    const options = {
      directory: target,
      name: "shop",
      runtime: "node" as const,
      framework: "none" as const,
      database: "sqlite" as const,
      packageManager: "pnpm" as const,
      install: true,
      git: true,
    };
    await expect(scaffoldProject({ templateRoot, options, versions })).resolves.toBeTruthy();
    await writeFile(join(target, "extra.txt"), "x");
    await expect(scaffoldProject({ templateRoot, options, versions })).rejects.toThrow(
      /exists and is not empty/,
    );
  });

  it("writes a master key the config reads: random for each project, or the one given", async () => {
    const options = {
      name: "shop",
      runtime: "node",
      framework: "none",
      database: "sqlite",
      packageManager: "pnpm",
      install: true,
      git: true,
    } as const;
    const keyOf = async (target: string) =>
      /^BOUNDA_MASTER_KEY=(.*)$/m.exec(await readFile(join(target, ".env"), "utf8"))?.[1];
    const first = await directory();
    const second = await directory();
    await scaffoldProject({ templateRoot, options: { ...options, directory: first }, versions });
    await scaffoldProject({ templateRoot, options: { ...options, directory: second }, versions });
    expect(await keyOf(first)).toMatch(/^[A-Za-z0-9+/]{43}=$/);
    expect(await keyOf(first)).not.toBe(await keyOf(second));
    expect(await readFile(join(first, "bounda.config.ts"), "utf8")).toContain(
      'masterKey({ from: "BOUNDA_MASTER_KEY", location })',
    );
    expect(await readFile(join(first, ".gitignore"), "utf8")).toMatch(/^\.env$/m);

    const given = await directory();
    await scaffoldProject({
      templateRoot,
      options: { ...options, directory: given, runtime: "cloudflare", database: "durable-object" },
      versions,
      masterKey: "given-key",
    });
    expect(await readFile(join(given, ".dev.vars"), "utf8")).toMatch(
      /^BOUNDA_MASTER_KEY=given-key$/m,
    );
    expect(await readFile(join(given, ".dev.vars"), "utf8")).toMatch(
      /^BOUNDA_ERROR_TEXT=include$/m,
    );
    expect(await readFile(join(given, ".dev.vars.example"), "utf8")).toMatch(
      /^BOUNDA_MASTER_KEY=$/m,
    );
    expect(await readFile(join(given, ".gitignore"), "utf8")).toMatch(/^\.dev\.vars\*$/m);
    expect(await readFile(join(given, "bounda.config.ts"), "utf8")).toContain(
      'masterKey({ from: "BOUNDA_MASTER_KEY", location: "eu" })',
    );
  });
});
