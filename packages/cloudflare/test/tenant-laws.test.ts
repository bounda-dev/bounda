import { env } from "cloudflare:workers";
import type { Config } from "@bounda-dev/core/config";
import { describe, expect, it } from "vitest";
import { cloudflare } from "../src/definition.ts";
import { connect, createWorker, durableObjectTenantKeys, tenantStub } from "../src/index.ts";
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

  it("shares its stores with every tenant, which a Worker judges under all the app's laws", () => {
    const storage = cloudflare({ jurisdiction: "eu", binding: "LAWS_STORE" });
    const tenantKeys = durableObjectTenantKeys({
      storage,
      jurisdiction: "us",
      safeguard: { gdpr: "standard-contractual-clauses" } as never,
    });
    const personalData = { tenantKeys, laws: () => ["gdpr"] as const };
    expect(() =>
      createWorker({
        config: { storage, runtime: { personalData } },
        tenantOf: () => "acme-es",
        registry: twoLawsRegistry,
      }),
    ).toThrow(/lgpd/);
  });
});
