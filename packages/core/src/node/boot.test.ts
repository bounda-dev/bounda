import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createFixedClock } from "../contracts/clock.ts";
import { ConfigurationError } from "../contracts/errors.ts";
import { createSequentialIdGenerator } from "../contracts/ids.ts";
import { silentLogger } from "../contracts/logger.ts";
import { masterKey } from "../kernel/personal-data/master-key.ts";
import { defineTenantKeyStore } from "../kernel/personal-data/tenant-key-source.ts";
import { errorFields } from "../kernel/shared/error-fields.ts";
import { createRecordingLogger } from "../kernel/test-support.ts";
import { memory } from "../memory/index.ts";
import { createMemoryTenantKeyStore } from "../memory/tenant-key-store.ts";
import type { CreateArgs } from "../modules/port.ts";
import type { Registry } from "../modules/registry.ts";
import { expectForgotten, type NotForgottenError } from "../testing/expect-forgotten.ts";
import { createWitness } from "../testing/witness.ts";
import { boot, bootReader, loadProject } from "./boot.ts";
import { registry } from "./fixtures/project/registry.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "project");
const defaultRoot = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "project-default");

afterEach(() => {
  delete process.env.BOUNDA_ROLE;
  delete process.env.BOUNDA_TEST_MARKER;
  delete process.env.BOUNDA_ERROR_TEXT;
  delete process.env.BOUNDA_TENANT;
});

describe("loadProject", () => {
  it("imports the configuration and the registry without creating an app", async () => {
    const project = await loadProject<typeof registry>({
      root,
      registryPath: "registry.ts",
      logger: silentLogger,
    });
    expect(process.env.BOUNDA_TEST_MARKER).toBe("loaded");
    expect(project.registry).toBe(registry);
    expect(project.config.runtime?.role).toBe("worker");
  });

  it("refuses a registry an older bounda generate wrote, imported or given", async () => {
    const refusal = new ConfigurationError(
      ".bounda/ was written by an older bounda generate: run bounda generate",
    );
    const { literals: _, ...counter } = registry.aggregates.counter;
    const older = { ...registry, aggregates: { counter } } as unknown as Registry;
    const config = { storage: memory() };
    await expect(
      loadProject({ root, loadEnv: false, config, registry: older, logger: silentLogger }),
    ).rejects.toThrow(refusal);
    await expect(
      boot({ root, loadEnv: false, config, registry: older, signals: false, logger: silentLogger }),
    ).rejects.toThrow(refusal);
    const directory = await mkdtemp(join(tmpdir(), "bounda-boot-"));
    try {
      await mkdir(join(directory, ".bounda"));
      await writeFile(
        join(directory, ".bounda/registry.ts"),
        "export const registry = {\n  aggregates: {},\n  readModels: { orders: { view: {}, projections: {}, queries: {} } },\n};\n",
      );
      await expect(
        loadProject({ root: directory, loadEnv: false, config, logger: silentLogger }),
      ).rejects.toThrow(refusal);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("imports the configuration through importConfig once .env is loaded", async () => {
    const seen: (string | undefined)[] = [];
    const project = await loadProject({
      root,
      registry,
      importConfig: async () => {
        seen.push(process.env.BOUNDA_TEST_MARKER);
        return { default: { storage: memory() } };
      },
      logger: silentLogger,
    });
    expect(seen).toEqual(["loaded"]);
    expect(project.config.runtime).toBeUndefined();
  });

  it("explains an imported configuration module without a default export", async () => {
    await expect(
      loadProject({
        root,
        loadEnv: false,
        registry,
        importConfig: async () => ({ config: { storage: memory() } }),
        logger: silentLogger,
      }),
    ).rejects.toThrow(
      new ConfigurationError(
        "The imported configuration module does not export the configuration (default export)",
      ),
    );
  });

  it("takes what it is given instead of importing it", async () => {
    const config = { storage: memory() };
    const project = await loadProject({
      root,
      loadEnv: false,
      registry,
      config,
      logger: silentLogger,
    });
    expect(process.env.BOUNDA_TEST_MARKER).toBeUndefined();
    expect(project).toEqual({
      config,
      projectConfig: config,
      registry,
      tenants: expect.any(Function),
    });
    expect(await project.tenants()).toEqual([]);
    const listed = await loadProject({
      root,
      loadEnv: false,
      registry,
      config,
      tenants: async () => ["acme"],
      logger: silentLogger,
    });
    expect(await listed.tenants()).toEqual(["acme"]);
  });

  it("hands the configuration as exported, and the tenants its tenants export names", async () => {
    const config = ({ tenant }: { readonly tenant: string }) => ({
      storage: memory(),
      runtime: { role: tenant === "acme" ? ("all" as const) : ("worker" as const) },
    });
    const load = (tenants?: unknown) =>
      loadProject({
        root,
        loadEnv: false,
        registry,
        tenant: "acme",
        importConfig: async () =>
          tenants === undefined ? { default: config } : { default: config, tenants },
        logger: silentLogger,
      });
    const project = await load(["acme", "globex"]);
    expect(project.projectConfig).toBe(config);
    expect(project.config.runtime?.role).toBe("all");
    expect(await project.tenants()).toEqual(["acme", "globex"]);
    expect(await (await load(async () => ["initech"])).tenants()).toEqual(["initech"]);
    expect(await (await load(() => [])).tenants()).toEqual([]);
    expect(await (await load()).tenants()).toEqual([]);
    for (const tenants of ["acme", [42], async () => "acme", () => [null], {}]) {
      await expect((await load(tenants)).tenants()).rejects.toThrow(
        new ConfigurationError(
          "The imported configuration module must export tenants as a list of tenant names, or a function that resolves to one",
        ),
      );
    }
    await expect((await load([""])).tenants()).rejects.toBeInstanceOf(ConfigurationError);
    const given = await loadProject({
      root,
      loadEnv: false,
      registry,
      tenants: ["umbrella"],
      importConfig: async () => ({ default: config, tenants: ["acme"] }),
      logger: silentLogger,
    });
    expect(await given.tenants()).toEqual(["umbrella"]);
  });
});

describe("the tenant", () => {
  // A configuration that is a function of the tenant, recording every tenant it was called with.
  const perTenant = () => {
    const tenants: string[] = [];
    return {
      tenants,
      config: ({ tenant }: { readonly tenant: string }) => {
        tenants.push(tenant);
        return {
          storage: memory(),
          runtime: { role: tenant === "acme" ? "all" : "worker" },
        } as const;
      },
    };
  };

  it("calls a configuration that is a function with the tenant named, BOUNDA_TENANT, or the default", async () => {
    const named = perTenant();
    process.env.BOUNDA_TENANT = "globex";
    const project = await loadProject({
      root,
      loadEnv: false,
      registry,
      config: named.config,
      tenant: "acme",
      logger: silentLogger,
    });
    expect(project.tenant).toBe("acme");
    expect(project.config.runtime?.role).toBe("all");
    const fromEnv = await loadProject({
      root,
      loadEnv: false,
      registry,
      config: named.config,
      logger: silentLogger,
    });
    expect(fromEnv.tenant).toBe("globex");
    for (const blank of ["", "  "]) {
      process.env.BOUNDA_TENANT = blank;
      const unnamed = await loadProject({
        root,
        loadEnv: false,
        registry,
        config: named.config,
        logger: silentLogger,
      });
      expect(unnamed.tenant).toBeUndefined();
    }
    expect(named.tenants).toEqual(["acme", "globex", "default", "default"]);
    await expect(
      loadProject({
        root,
        loadEnv: false,
        registry,
        config: named.config,
        tenant: "",
        logger: silentLogger,
      }),
    ).rejects.toThrow(
      "The tenant is named with an empty string, which names none: give it a name, or name none to serve default",
    );
    expect(named.tenants).toHaveLength(4);
  });

  it("refuses a tenant named to a configuration module that is no function of the tenant", async () => {
    const start = (args: Partial<Parameters<typeof boot<typeof registry>>[0]>) =>
      boot({
        root,
        loadEnv: false,
        signals: false,
        logger: silentLogger,
        registry,
        importConfig: async () => ({ default: { storage: memory() } }),
        ...args,
      });
    const message = (where: string) =>
      new ConfigurationError(
        `Tenant acme was named, and ${where} gives every tenant one configuration, and so one database: export a function of the tenant, as in defineConfig(({ tenant }) => ({ storage: postgresql({ url, schema: tenant }) })). If the app serves a single tenant, name none and set BOUNDA_TENANT`,
      );
    await expect(start({ tenant: "acme" })).rejects.toThrow(message("bounda.config.ts"));
    await expect(
      boot({
        root,
        signals: false,
        logger: silentLogger,
        registry,
        tenant: "acme",
        configPath: "./bounda.config.ts",
      }),
    ).rejects.toThrow(message("./bounda.config.ts"));
    const error = await start({ tenant: "acme" }).catch((thrown: unknown) => thrown);
    expect(errorFields({ error }).errorMessage).toContain("Tenant acme was named");
    process.env.BOUNDA_TENANT = "acme";
    const app = await start({});
    expect(app.tenant).toBe("acme");
    await app.stop();
  });

  it("boots the app of a tenant named to a configuration module that is a function of it", async () => {
    const named = perTenant();
    const app = await boot({
      root,
      loadEnv: false,
      signals: false,
      logger: silentLogger,
      registry,
      importConfig: async () => ({ default: named.config }),
      tenant: "acme",
    });
    expect(app.tenant).toBe("acme");
    expect(named.tenants).toEqual(["acme"]);
    await app.stop();
  });

  it("reads BOUNDA_TENANT once .env is loaded, and boots the app for the tenant", async () => {
    const named = perTenant();
    process.env.BOUNDA_TENANT = " acme ";
    const app = await boot({
      root,
      signals: false,
      logger: silentLogger,
      registry,
      importConfig: async () => ({ default: named.config }),
    });
    expect(named.tenants).toEqual(["acme"]);
    expect(app.role).toBe("all");
    expect(await app.status()).toMatchObject({ tenant: { tenant: "acme" } });
    await app.stop();
    const unnamed = await boot({
      root,
      loadEnv: false,
      signals: false,
      logger: silentLogger,
      registry,
      config: { storage: memory() },
      tenant: "globex",
    });
    expect(await unnamed.status()).toMatchObject({ tenant: { tenant: "globex" } });
    await unnamed.stop();
  });
});

describe("bootReader", () => {
  it("loads the project as boot does, reads what its app left, and has nothing that writes", async () => {
    const storage = memory();
    const args = { root, registry, config: { storage }, logger: silentLogger };
    const app = await boot({ ...args, signals: false });
    await app.commands.increment({ counterId: "c-1" });
    await app.stop();
    const before = await storage.inspect();
    const listeners = process.listenerCount("SIGTERM");
    const reader = await bootReader(args);
    expect(process.env.BOUNDA_TEST_MARKER).toBe("loaded");
    expect(process.listenerCount("SIGTERM")).toBe(listeners);
    expect(reader.tenant).toBe("default");
    expect(await reader.events.read()).toMatchObject([{ type: "Incremented" }]);
    expect(await reader.getLag()).toMatchObject({ frozen: false });
    expect(Object.keys(reader)).not.toContain("commands");
    expect(Object.keys(reader.deadLetters)).toEqual(["list", "get", "count"]);
    await reader.stop();
    expect(await storage.inspect()).toEqual(before);
  });

  it("reads .env and the configuration by itself, refusing what boot refuses", async () => {
    const reader = await bootReader({ root, registryPath: "registry.ts" });
    expect(await reader.deadLetters.list()).toEqual([]);
    await reader.stop();
    await expect(
      bootReader({ root, registryPath: "registry.ts", tenant: "acme", logger: silentLogger }),
    ).rejects.toThrow(ConfigurationError);
  });
});

describe("boot", () => {
  it("loads .env, imports the configuration and the registry from the project root", async () => {
    const app = await boot<typeof registry>({
      root,
      registryPath: "registry.ts",
      signals: false,
      logger: silentLogger,
    });
    expect(process.env.BOUNDA_TEST_MARKER).toBe("loaded");
    expect(app.role).toBe("worker");
    await app.commands.increment({ counterId: "c-1" });
    await app.runUntilIdle();
    expect((await app.getLag()).lastPosition).toBe(1);
    await app.stop();
  });

  const omitted = { errorName: "Error" } as const;
  const included = { errorName: "Error", errorMessage: "ana@example.com" } as const;

  it.each([
    [undefined, undefined, undefined, omitted],
    ["include", undefined, "omit", included],
    ["include", undefined, undefined, included],
    [undefined, undefined, "include", included],
    [undefined, "include", "omit", included],
    [undefined, "omit", "include", omitted],
    [undefined, "", "include", included],
    ["omit", "include", undefined, omitted],
  ] as const)(
    "logs error text as errorText %s, then BOUNDA_ERROR_TEXT %j, says over the configuration's %s",
    async (errorText, variable, configured, logged) => {
      if (variable !== undefined) process.env.BOUNDA_ERROR_TEXT = variable;
      const fields: unknown[] = [];
      const withPort = {
        ...registry,
        aggregates: {
          counter: {
            ...registry.aggregates.counter,
            ports: {
              probe: {
                noisy: {
                  create: ({ logger }: CreateArgs) => {
                    logger.warn("probe", { cause: new Error("ana@example.com") });
                    return {};
                  },
                },
              },
            },
          },
        },
      } satisfies Registry;
      const app = await boot({
        root,
        signals: false,
        registry: withPort,
        config: {
          storage: memory(),
          ...(configured === undefined
            ? {}
            : { runtime: { telemetry: { errorText: configured } } }),
        },
        logger: { ...silentLogger, warn: (_message, entry) => void fields.push(entry) },
        ...(errorText === undefined ? {} : { errorText }),
      });
      expect(fields).toEqual([
        {
          cause: !("errorMessage" in logged)
            ? logged
            : { ...logged, errorStack: expect.stringContaining("ana@example.com") },
        },
      ]);
      await app.stop();
    },
  );

  it("reads BOUNDA_ERROR_TEXT once .env is loaded", async () => {
    const project = await mkdtemp(join(tmpdir(), "bounda-boot-"));
    try {
      await writeFile(join(project, ".env"), "BOUNDA_ERROR_TEXT=include\n");
      const app = await boot({
        root: project,
        signals: false,
        registry,
        config: { storage: memory() },
        logger: silentLogger,
      });
      expect(app.config.runtime.telemetry.errorText).toBe("include");
      await app.stop();
    } finally {
      await rm(project, { recursive: true, force: true });
    }
  });

  it("refuses a BOUNDA_ERROR_TEXT it does not know", async () => {
    process.env.BOUNDA_ERROR_TEXT = "verbose";
    await expect(
      boot({
        root,
        signals: false,
        registry,
        config: { storage: memory() },
        logger: silentLogger,
      }),
    ).rejects.toThrow(ConfigurationError);
  });

  it("hands process.env, with .env loaded, to the implementations' create", async () => {
    let marker: string | undefined;
    const withPort = {
      ...registry,
      aggregates: {
        counter: {
          ...registry.aggregates.counter,
          ports: {
            probe: {
              env: {
                create: ({ env }: CreateArgs) => {
                  marker = env.BOUNDA_TEST_MARKER;
                  return {};
                },
              },
            },
          },
        },
      },
    } satisfies Registry;
    const app = await boot({
      root,
      signals: false,
      logger: silentLogger,
      registry: withPort,
      config: { storage: memory() },
    });
    expect(marker).toBe("loaded");
    await app.stop();
  });

  it("never overwrites variables that are already set", async () => {
    process.env.BOUNDA_TEST_MARKER = "preset";
    const app = await boot({
      root,
      signals: false,
      logger: silentLogger,
      registry,
      config: { storage: memory() },
    });
    expect(process.env.BOUNDA_TEST_MARKER).toBe("preset");
    await app.stop();
  });

  it("accepts the configuration and the registry directly and can skip .env", async () => {
    const app = await boot({
      root,
      loadEnv: false,
      signals: false,
      logger: silentLogger,
      registry,
      config: { storage: memory(), runtime: { role: "all" } },
    });
    expect(process.env.BOUNDA_TEST_MARKER).toBeUndefined();
    expect(app.role).toBe("all");
    await app.stop();
  });

  it("hands the whole project to the app, so forgetting its tenant reaches every tenant key store it names", async () => {
    const [old, current] = [createMemoryTenantKeyStore(), createMemoryTenantKeyStore()];
    const [oldKeys, currentKeys] = [
      defineTenantKeyStore(() => old),
      defineTenantKeyStore(() => current),
    ];
    const keyWrapper = masterKey({ from: "BOUNDA_BOOT_MASTER_KEY" });
    process.env.BOUNDA_BOOT_MASTER_KEY = Buffer.from(
      crypto.getRandomValues(new Uint8Array(32)),
    ).toString("base64");
    const storage = memory();
    try {
      const app = await boot({
        root,
        loadEnv: false,
        signals: false,
        logger: silentLogger,
        registry,
        tenant: "acme",
        tenants: ["globex"],
        config: ({ tenant }) => ({
          storage: tenant === "acme" ? storage : memory(),
          runtime: {
            personalData: { keyWrapper, tenantKeys: tenant === "globex" ? oldKeys : currentKeys },
          },
        }),
      });
      try {
        await app.status();
        const held = await current.get("acme");
        if (held === null) throw new Error("no record");
        const { revision: _, ...record } = held;
        await old.put("acme", record, null);
        const { keyCopies } = await app.forgetTenant("acme");
        expect(keyCopies?.removed.map(({ tenant, namedBy }) => [tenant, namedBy])).toEqual([
          ["acme", "globex"],
        ]);
        expect(await old.get("acme")).toBeNull();
      } finally {
        await app.stop();
      }
    } finally {
      delete process.env.BOUNDA_BOOT_MASTER_KEY;
    }
  });

  it("imports the configuration through importConfig instead of configPath", async () => {
    const app = await boot({
      root,
      signals: false,
      logger: silentLogger,
      registry,
      importConfig: async () => ({ default: { storage: memory(), runtime: { role: "all" } } }),
    });
    expect(app.role).toBe("all");
    await app.stop();
  });

  it("explains a missing configuration or registry file", async () => {
    await expect(
      boot({ root, registryPath: "missing.ts", signals: false, logger: silentLogger }),
    ).rejects.toThrow(/Cannot find the registry \(export "registry"\) at .*missing\.ts/);
    await expect(
      boot({ root: join(root, "nowhere"), signals: false, logger: silentLogger }),
    ).rejects.toBeInstanceOf(ConfigurationError);
  });

  it("explains a module without the expected export", async () => {
    await expect(
      boot({ root, registryPath: "bounda.config.ts", signals: false, logger: silentLogger }),
    ).rejects.toThrow(/does not export the registry/);
    await expect(
      boot({ root, configPath: "registry.ts", registry, signals: false, logger: silentLogger }),
    ).rejects.toThrow(/registry\.ts does not export the configuration \(default export\)$/);
  });

  it("removes its signal listeners once the app is stopped", async () => {
    const before = process.listenerCount("SIGTERM");
    const app = await boot<typeof registry>({
      root,
      registryPath: "registry.ts",
      logger: silentLogger,
    });
    expect(process.listenerCount("SIGTERM")).toBe(before + 1);
    expect(process.listenerCount("SIGINT")).toBeGreaterThan(0);
    await app.stop();
    expect(process.listenerCount("SIGTERM")).toBe(before);
    await app.stop();
    expect(process.listenerCount("SIGTERM")).toBe(before);
  });

  it("hands the witness to the app, and logs what it logs itself through it", async () => {
    const witness = createWitness();
    const app = await boot<typeof registry>({
      root,
      registryPath: "registry.ts",
      logger: silentLogger,
      witness,
    });
    await app.as("ana@example.com").commands.increment({ counterId: "c-1" });
    const values = ["ana@example.com", join(root, ".env")];
    const error = (await expectForgotten(app, "c-1", { values }).catch(
      (caught: unknown) => caught,
    )) as NotForgottenError;
    expect(error.found.map(({ store, field }) => `${store} ${field}`)).toEqual(
      expect.arrayContaining([
        "bounda_events metadata.actor",
        "logs fields.path",
        "spans attributes.bounda.actor",
      ]),
    );
    await app.stop();
    await expect(expectForgotten(app, "c-1", { values })).rejects.toThrow("before app.stop()");
  });

  it("reads .bounda/registry.ts by default and reports the environment it loaded", async () => {
    const recording = createRecordingLogger();
    const app = await boot<typeof registry>({
      root: defaultRoot,
      signals: false,
      logger: recording.logger,
    });
    expect(await app.commands.increment({ counterId: "c-1" })).toMatchObject({ version: 1 });
    expect(recording.entries.filter((entry) => entry.message === "environment loaded")).toEqual([]);
    await app.stop();

    const withEnv = createRecordingLogger();
    const other = await boot<typeof registry>({
      root,
      registryPath: "registry.ts",
      signals: false,
      logger: withEnv.logger,
    });
    expect(withEnv.entries).toContainEqual({
      level: "debug",
      message: "environment loaded",
      fields: { path: join(root, ".env") },
    });
    await other.stop();
  });

  it("fails on an .env it cannot read instead of ignoring it", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bounda-boot-"));
    try {
      await mkdir(join(directory, ".env"));
      await expect(
        boot({
          root: directory,
          config: { storage: memory() },
          registry,
          signals: false,
          logger: silentLogger,
        }),
      ).rejects.toThrow(/\.env|EISDIR/);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("names the configuration it could not find", async () => {
    await expect(
      boot({ root: join(root, "nowhere"), signals: false, logger: silentLogger }),
    ).rejects.toThrow(/Cannot find the configuration \(default export\) at .*bounda\.config\.ts/);
  });

  it("passes the id generator through to the app", async () => {
    const app = await boot<typeof registry>({
      root,
      config: { storage: memory() },
      registry,
      ids: createSequentialIdGenerator({ prefix: "fixed" }),
      signals: false,
      logger: silentLogger,
    });
    const result = await app.commands.increment({ counterId: "c-1" });
    expect(result).toMatchObject({ scheduled: false });
    expect((result as { eventIds: readonly string[] }).eventIds[0]).toMatch(/^fixed-\d+$/);
    await app.stop();
  });

  it("leaves the process signals alone when told to", async () => {
    const before = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
    const app = await boot<typeof registry>({
      root,
      registryPath: "registry.ts",
      signals: false,
      logger: silentLogger,
    });
    expect([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")]).toEqual(before);
    await app.stop();
  });

  it("stops the app on SIGTERM", async () => {
    const recording = createRecordingLogger();
    const sigint = process.listenerCount("SIGINT");
    const clock = createFixedClock();
    const app = await boot<typeof registry>({
      root,
      registryPath: "registry.ts",
      logger: recording.logger,
      clock,
    });
    expect(process.listenerCount("SIGINT")).toBe(sigint + 1);
    app.start();
    expect(clock.pending()).toBe(2);
    process.emit("SIGTERM", "SIGTERM");
    expect(clock.pending()).toBe(0);
    expect(process.listenerCount("SIGINT")).toBe(sigint);
    expect(recording.entries).toContainEqual({
      level: "info",
      message: "stopping",
      fields: { signal: "SIGTERM" },
    });
    await app.stop();
    await expect(app.commands.increment({ counterId: "c-after-sigterm" })).resolves.toMatchObject({
      version: 1,
    });
  });

  it("loads .env and stops on SIGTERM with a logger that throws", async () => {
    const failing = (): void => {
      throw new Error("log sink is down");
    };
    const sigint = process.listenerCount("SIGINT");
    const app = await boot<typeof registry>({
      root,
      registryPath: "registry.ts",
      logger: { debug: failing, info: failing, warn: failing, error: failing },
    });
    expect(process.listenerCount("SIGINT")).toBe(sigint + 1);
    process.emit("SIGTERM", "SIGTERM");
    expect(process.listenerCount("SIGINT")).toBe(sigint);
    await app.stop();
  });
});
