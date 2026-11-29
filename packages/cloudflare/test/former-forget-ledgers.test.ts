import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { ForgetLedgerEntry } from "@bounda-dev/core/adapter";
import { describe, expect, it } from "vitest";
import { connect } from "../src/client.ts";
import { KV_LIST_DELAY_MS, kvForgetLedger } from "../src/forget-ledger.ts";
import { durableObjectForgetLedger } from "../src/keeper-stores.ts";
import type { quietRegistry } from "./app.ts";
import { clock } from "./clock.ts";
import { logs } from "./logs.ts";
import { ledgerMovedConfig } from "./test-worker.ts";

const formerKv = (tenant: string) =>
  kvForgetLedger({ binding: "FORMER_LEDGER" }).create({ env, tenant });
const formerKeeper = (tenant: string) =>
  durableObjectForgetLedger({
    storage: ledgerMovedConfig.storage,
    binding: "FORMER_LEDGER_KEEPER",
  }).create({ env, tenant });

const entryOf = (personId: string): ForgetLedgerEntry => ({
  personId,
  eventId: `${personId}-e`,
  categories: null,
  forgottenAt: "2026-02-01T00:00:00.000Z",
  reason: "requested",
});

const stubOf = (tenant: string) =>
  env.LEDGER_MOVED_STORE.get(env.LEDGER_MOVED_STORE.idFromName(tenant));

describe("the entries a tenant's forget ledger kept in the stores its configuration names among formerForgetLedgers", () => {
  it("are cleared, in KV and in a keeper, behind the tenant's fence, once its object told its recipients, each clear recorded", async () => {
    const tenant = "former-ledgers-forgotten";
    for (const open of [formerKv, formerKeeper]) {
      await (await open(tenant)).append([entryOf("ada")]);
      await (await open("former-ledgers-other")).append([entryOf("bob")]);
    }
    logs.info.length = 0;
    const store = connect<typeof quietRegistry>(stubOf(tenant));
    await store.forgetTenant(tenant, { despiteLegalObligations: true });
    // Until KV lists every entry written before the forgetting, nothing is cleared.
    await runInDurableObject(stubOf(tenant), (instance) => instance.alarm());
    expect(await (await formerKv(tenant)).read({ limit: 10 })).toHaveLength(1);
    clock.advance(KV_LIST_DELAY_MS);
    await runInDurableObject(stubOf(tenant), (instance) => instance.alarm());
    for (const open of [formerKv, formerKeeper]) {
      const own = await open(tenant);
      expect(await own.read({ limit: 10 })).toEqual([]);
      expect(await own.fence.read()).toMatchObject({ state: "forgotten", tenant });
      expect(await (await open("former-ledgers-other")).read({ limit: 10 })).toEqual([
        entryOf("bob"),
      ]);
    }
    const clears = logs.info.flatMap(([message, fields]) =>
      message === "personal data accessed" &&
      (fields as { operation: string }).operation === "clearForgetLedger"
        ? [[(fields as { outcome: string }).outcome, (fields as { detail: unknown }).detail]]
        : [],
    );
    expect(clears).toEqual([
      ["ok", { namedBy: tenant, former: false }],
      ["ok", { namedBy: tenant, former: true }],
      ["ok", { namedBy: tenant, former: true }],
    ]);
    expect((await store.status()).forgottenTenant).toMatchObject({ forgetLedgerCleared: true });
  });
});
