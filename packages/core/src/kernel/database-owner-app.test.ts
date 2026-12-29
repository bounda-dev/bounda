import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createNodeSqliteAdapter } from "../adapter/sqlite/node-sqlite.ts";
import type { Tenancy } from "../adapter/storage/tenancy-store.ts";
import type { ProjectConfig } from "../config/types.ts";
import { ConfigurationError } from "../contracts/errors.ts";
import { createApp } from "./app.ts";
import { errorFields } from "./shared/error-fields.ts";

const refusal = (owner: string, tenant: string) =>
  new ConfigurationError(
    `This database belongs to tenant ${owner}, and the app serves ${tenant}: give ${tenant} its own database, as a bounda.config.ts that is a function of the tenant does, or name ${owner} as the app's tenant, in BOUNDA_TENANT or --tenant`,
  );

// One database, and the start of an app without personal data on it.
const database = () => {
  const path = join(mkdtempSync(join(tmpdir(), "bounda-owner-")), "app.db");
  const config = () => ({ storage: createNodeSqliteAdapter(path).adapter });
  const start = async (tenant?: string, project?: ProjectConfig): Promise<void> => {
    const app = await createApp({
      registry: { aggregates: {}, readModels: {} },
      config: config(),
      tenant,
      ...(project === undefined ? {} : { project: { config: project } }),
    });
    await app.stop();
  };
  const owner = async (): Promise<Tenancy | null> => {
    const storage = await config().storage.createStorage();
    try {
      return await storage.tenancy.get();
    } finally {
      await storage.close();
    }
  };
  return { config, start, owner };
};

describe("the tenant a database belongs to, without personal data", () => {
  it("is the first one named, and an app of any other does not start", async () => {
    const { start, owner } = database();
    await start("acme");
    const bound = await owner();
    expect(bound).toMatchObject({ tenant: "acme", forgottenAt: null });
    await expect(start("globex")).rejects.toThrow(refusal("acme", "globex"));
    await expect(start()).rejects.toThrow(refusal("acme", "default"));
    const error = await start("globex").catch((thrown: unknown) => thrown);
    expect(errorFields({ error }).errorMessage).toBe(refusal("acme", "globex").message);
    await start("acme");
    expect(await owner()).toEqual(bound);
  });

  it("is nobody's while no tenant is named, so the first one named takes it over", async () => {
    const { config, start, owner } = database();
    await start();
    await start(undefined, config());
    expect(await owner()).toBeNull();
    await start("acme");
    await expect(start("globex")).rejects.toThrow(refusal("acme", "globex"));
  });

  it("is the default one when the configuration is a function of the tenant, though none is named", async () => {
    const { config, start, owner } = database();
    await start(undefined, config);
    expect(await owner()).toMatchObject({ tenant: "default" });
    await start("default");
    await expect(start("acme")).rejects.toThrow(refusal("default", "acme"));
  });

  it("is one of two that start at once, and only that one starts", async () => {
    const { config } = database();
    const storage = await config().storage.createStorage();
    // Neither sees the other's binding when it looks.
    let looks = 0;
    const adapter = {
      ...config().storage,
      createStorage: async () => ({
        ...storage,
        close: async () => undefined,
        tenancy: {
          ...storage.tenancy,
          get: async () => {
            looks += 1;
            return looks <= 4 ? null : storage.tenancy.get();
          },
        },
      }),
    };
    const start = (tenant: string) =>
      createApp({
        registry: { aggregates: {}, readModels: {} },
        config: { storage: adapter },
        tenant,
      });
    const [acme, globex] = await Promise.allSettled([start("acme"), start("globex")]);
    const owner = (await storage.tenancy.get())?.tenant;
    expect([acme.status, globex.status].sort()).toEqual(["fulfilled", "rejected"]);
    expect(owner).toBe(acme.status === "fulfilled" ? "acme" : "globex");
    for (const started of [acme, globex]) {
      if (started.status === "fulfilled") await started.value.stop();
      else expect(started.reason).toBeInstanceOf(ConfigurationError);
    }
    await storage.close();
  });
});
