import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { type Config, masterKey } from "@bounda-dev/core/config";
import { memory } from "@bounda-dev/core/memory";
import { describe, expect, it } from "vitest";
import { cloudflare } from "../src/definition.ts";
import { connect, createBoundaObject, createWorker, tenantStub } from "../src/index.ts";
import { twoLawsRegistry } from "./app.ts";

const config: Config = { storage: cloudflare({ binding: "LAWS_STORE" }) };

const storeOf = (tenant: string) =>
  connect<typeof twoLawsRegistry>(tenantStub({ config, env, tenant, laws: ["gdpr", "lgpd"] }));

const invoiced = async (tenant: string) => {
  const store = storeOf(tenant);
  const { invoiceCustomer } = store.commands as unknown as {
    readonly invoiceCustomer: (payload: { readonly customerId: string }) => Promise<unknown>;
  };
  await invoiceCustomer({ customerId: "ada" });
  return store;
};

describe("a Durable Object's tenant under fewer laws than the app", () => {
  it("keeps past a forgetting what its own laws keep, each object by its name", async () => {
    const keptOf = async (tenant: string, law: string) => {
      const store = await invoiced(tenant);
      await store.forget("ada");
      const { events } = await store.exportPersonalData("ada", { laws: [law as "gdpr"] });
      const invoice = events.find(({ type }) => type === "CustomerInvoiced");
      return invoice?.data;
    };
    expect(await keptOf("acme-es", "gdpr")).toMatchObject({ taxId: "T-1" });
    expect(await keptOf("acme-br", "lgpd")).not.toMatchObject({ taxId: "T-1" });
    // Nothing is given for it, so it is under every law of the app.
    expect(await keptOf("globex", "lgpd")).toMatchObject({ taxId: "T-1" });
  });

  it("exports under its own laws, and is refused another of the app's", async () => {
    const store = await invoiced("acme-br");
    const under = (law: string) => store.exportPersonalData("ada", { laws: [law as "gdpr"] });
    expect(Object.keys((await under("lgpd")).laws)).toEqual(["lgpd"]);
    await expect(under("gdpr")).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      message: expect.stringContaining("lgpd"),
    });
  });

  it("answers which laws it is under", async () => {
    expect(await storeOf("acme-br").getLaws()).toEqual(["lgpd"]);
    expect(await storeOf("globex").as("dpo").getLaws()).toEqual(["gdpr", "lgpd"]);
  });

  it("does not open on a store one of the app's laws refuses, though its own tenant's do not", async () => {
    const placed = { location: "in", safeguard: { gdpr: "standard-contractual-clauses" } } as never;
    const opened = (kept: Pick<Config, "readModels" | "runtime">) => {
      const Store = createBoundaObject({
        registry: twoLawsRegistry,
        config: {
          ...kept,
          storage: cloudflare({ jurisdiction: "eu", binding: "BARE" }),
          runtime: { personalData: { ...kept.runtime?.personalData, laws: () => ["gdpr"] } },
        },
      });
      return runInDurableObject(env.BARE.get(env.BARE.newUniqueId()), (_bare, state) =>
        new Store(state, env).lag(),
      );
    };
    await expect(opened({ readModels: { search: memory(placed) } })).rejects.toThrow(
      /readModels\.search .*lgpd/,
    );
    await expect(
      opened({
        runtime: {
          personalData: {
            keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY", ...(placed as object) }),
          },
        },
      }),
    ).rejects.toThrow(/keyWrapper .*lgpd/);
  });

  it("shares its stores and the master key with every tenant, so a Worker judges them under all the app's laws", () => {
    const storage = cloudflare({ jurisdiction: "eu", binding: "LAWS_STORE" });
    // What the types refuse: nothing it rests on under the LGPD.
    const placed = { location: "in", safeguard: { gdpr: "standard-contractual-clauses" } } as never;
    const started = (config: Omit<Config, "storage">) => () =>
      createWorker({
        config: {
          ...config,
          storage,
          runtime: { personalData: { ...config.runtime?.personalData, laws: () => ["gdpr"] } },
        },
        tenantOf: () => "acme-es",
        registry: twoLawsRegistry,
      });
    const personalData = (kept: NonNullable<NonNullable<Config["runtime"]>["personalData"]>) =>
      started({ runtime: { personalData: kept } });
    const store = memory(placed);
    expect(personalData({ tenantKeys: store })).toThrow(/tenantKeys .*lgpd/);
    expect(personalData({ forgetLedger: { store } })).toThrow(/forgetLedger\.store .*lgpd/);
    expect(
      personalData({ keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY", ...(placed as object) }) }),
    ).toThrow(/keyWrapper .*lgpd/);
    expect(started({ readModels: { search: store } })).toThrow(/readModels\.search .*lgpd/);
    expect(started({ readModels: { search: memory({ location: "de" }) } })).not.toThrow();
    // Told no laws, it leaves them to each object.
    expect(() =>
      createWorker({
        config: {
          storage,
          readModels: { search: store },
          runtime: { personalData: { tenantKeys: memory({ location: "de" }) } },
        },
        tenantOf: () => "acme-es",
      }),
    ).not.toThrow();
    // Finding an object judges only what its Worker opens itself, under the laws it is told.
    expect(
      tenantStub({
        config: { storage: config.storage, readModels: { search: store } },
        env,
        tenant: "a",
      }).name,
    ).toBe("a");
  });
});
