import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createApp } from "@bounda-dev/core";
import { masterKey } from "@bounda-dev/core/config";
import { memory } from "@bounda-dev/core/memory";
import { beforeEach, describe, expect, it } from "vitest";
import { configForObject } from "../src/bounda-object.ts";
import { connect } from "../src/client.ts";
import { cloudflare } from "../src/definition.ts";
import { kvTenantKeys } from "../src/tenant-keys.ts";
import { regionLog, regionRegistry } from "./app.ts";

beforeEach(() => {
  regionLog.length = 0;
});

describe("an implementation built by create inside a Durable Object", () => {
  it("receives the object's env and name, once, and serves every command", async () => {
    const store = connect<typeof regionRegistry>(
      env.REGION_STORE.get(env.REGION_STORE.idFromName("acme")),
    );
    await store.commands.placeOrder({ orderId: "o-1", total: 1, customer: "ada" });
    await store.commands.placeOrder({ orderId: "o-2", total: 2, customer: "ada" });
    expect(regionLog).toEqual(["eu-test:acme:o-1", "eu-test:acme:o-2"]);
  });

  it("receives the object's id as its tenant when it was reached through an id without a name", async () => {
    const id = env.REGION_STORE.newUniqueId();
    const store = connect<typeof regionRegistry>(env.REGION_STORE.get(id));
    await store.commands.placeOrder({ orderId: "o-1", total: 1, customer: "ada" });
    expect(regionLog).toEqual([`eu-test:${id.toString()}:o-1`]);
  });

  it("is closed through Symbol.asyncDispose when the app stops", async () => {
    const stub = env.BARE.get(env.BARE.newUniqueId());
    await runInDurableObject(stub, async (_instance, state) => {
      const app = await createApp({
        registry: regionRegistry,
        config: configForObject(
          {
            storage: cloudflare(),
            runtime: {
              personalData: {
                keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY" }),
                tenantKeys: kvTenantKeys({ binding: "TENANT_KEYS" }),
                forgetLedger: { store: memory() },
              },
            },
          },
          state.storage,
        ),
        env,
      });
      await app.commands.placeOrder({ orderId: "o-1", total: 1, customer: "ada" });
      await app.stop();
    });
    expect(regionLog).toEqual(["eu-test:default:o-1", "closed"]);
  });
});
