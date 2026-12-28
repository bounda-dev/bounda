import { env } from "cloudflare:workers";
import type {
  BoundaClient,
  CreateAppArgs,
  DataLocation,
  DeadLetter,
  DispatchResult,
  PartialSafeguard,
  PersonalDataExportOptions,
  PrivacyLaw,
  Registry,
  ScheduledDispatch,
  StoredDispatch,
  StoredEvent,
  StoreSafeguard,
} from "@bounda-dev/core";
import type { VersionedTenantKeyRecord } from "@bounda-dev/core/adapter";
import type { ForgetLedgerDefinition, TenantKeyStoreDefinition } from "@bounda-dev/core/config";
import type { CreateTestAppArgs } from "@bounda-dev/core/testing";
import { describe, expectTypeOf, it } from "vitest";
import { type BoundaStub, connect } from "../src/client.ts";
import { type CloudflareDefinition, cloudflare } from "../src/definition.ts";
import {
  type BoundaKeeperClass,
  type BoundaKeeperMethods,
  type BoundaObjectMethods,
  createBoundaKeeper,
  type DEFAULT_KEEPER_BINDING,
  type DurableObjectKeeperOptions,
  durableObjectForgetLedger,
  durableObjectTenantKeys,
  type KvPlacementOptions,
  kvTenantKeys,
  type RpcOutcome,
} from "../src/index.ts";
import type { ReproductionStub } from "../src/reproduction.ts";
import type { SamplesStub } from "../src/samples.ts";
import {
  type BoundaNamespaceArgs,
  boundaNamespace,
  type TenantStubArgs,
  tenantStub,
} from "../src/tenant-stub.ts";
import type { CreateWorkerArgs } from "../src/worker.ts";
import type { regionRegistry, registry } from "./app.ts";
import type { Store } from "./test-worker.ts";

describe("connect", () => {
  it("types commands and queries from the registry, as app.commands and app.queries are", () => {
    const store = connect<typeof registry>(env.STORE.get(env.STORE.newUniqueId()));
    expectTypeOf(store).toEqualTypeOf<BoundaClient<typeof registry>>();
    expectTypeOf(store.commands.placeOrder).parameter(0).toEqualTypeOf<{
      orderId: string;
      total: number;
      customer: string;
      note?: string | undefined;
    }>();
    expectTypeOf<ReturnType<typeof store.commands.payOrder>>().toEqualTypeOf<
      Promise<DispatchResult>
    >();
    expectTypeOf(store.queries.getOrder).parameter(0).toEqualTypeOf<{ orderId: string }>();
    expectTypeOf(store.deadLetters.list).returns.resolves.toEqualTypeOf<readonly DeadLetter[]>();
    expectTypeOf(store.events.read).returns.resolves.toEqualTypeOf<readonly StoredEvent[]>();
    // @ts-expect-error there is no such command
    void store.commands.shipOrder;
    // Never called: each call is an RPC to the object, and one still in flight when the file ends
    // fails the run once workerd is torn down.
    const calls = () => {
      expectTypeOf(
        store.commands.payOrder({ orderId: "o-1" }),
      ).resolves.toEqualTypeOf<StoredDispatch>();
      expectTypeOf(
        store.commands.payOrder({ orderId: "o-1" }, { delay: "1h" }),
      ).resolves.toEqualTypeOf<ScheduledDispatch>();
      // @ts-expect-error total must be a number
      void store.commands.placeOrder({ orderId: "o-1", total: "42", customer: "ada" });
      // @ts-expect-error not a consistency
      void connect(env.STORE.get(env.STORE.newUniqueId()), { consistency: "eventually" });
    };
    void calls;
  });
});

describe("the object's export methods", () => {
  it("take, under one law, the actor and the options or neither, as before laws", () => {
    type Asked = [personId: string, actor?: string, options?: PersonalDataExportOptions];
    expectTypeOf<Parameters<BoundaObjectMethods["exportPersonalData"]>>().toEqualTypeOf<Asked>();
    expectTypeOf<Parameters<BoundaObjectMethods["streamPersonalData"]>>().toEqualTypeOf<Asked>();
    const stub = env.STORE.get(env.STORE.newUniqueId());
    expectTypeOf(stub.exportPersonalData).toBeCallableWith("ana");
    expectTypeOf(stub.exportPersonalData).toBeCallableWith("ana", "support");
    expectTypeOf(stub.streamPersonalData).toBeCallableWith("ana", undefined, { laws: ["gdpr"] });
    // Never called: the object would export.
    const refused = () =>
      // @ts-expect-error: a law Bounda does not admit
      stub.exportPersonalData("ana", undefined, { laws: ["pipeda"] });
    expectTypeOf(refused).toBeFunction();
    expectTypeOf(stub).toExtend<BoundaStub>();
  });
});

describe("tenantStub", () => {
  it("types the stub as the object's class when given one, and as what connect takes otherwise", () => {
    const config = { storage: cloudflare() };
    const typed = () => tenantStub<InstanceType<typeof Store>>({ config, env, tenant: "a" });
    expectTypeOf<ReturnType<typeof typed>>().toEqualTypeOf<
      DurableObjectStub<InstanceType<typeof Store>>
    >();
    expectTypeOf<ReturnType<typeof typed>>().toExtend<BoundaStub>();
    const untyped = () => tenantStub({ config, env, tenant: "a" });
    expectTypeOf<ReturnType<typeof untyped>>().toEqualTypeOf<
      DurableObjectStub & BoundaStub & SamplesStub & ReproductionStub
    >();
    expectTypeOf<ReturnType<typeof typed>>().toExtend<SamplesStub>();
    expectTypeOf<ReturnType<typeof typed>>().toExtend<ReproductionStub>();
  });

  it("takes, as boundaNamespace and createWorker do, the laws the app is under by name, as its registry declares them", () => {
    type Named = readonly PrivacyLaw[] | undefined;
    expectTypeOf<BoundaNamespaceArgs["laws"]>().toEqualTypeOf<Named>();
    expectTypeOf<TenantStubArgs["laws"]>().toEqualTypeOf<Named>();
    expectTypeOf<CreateWorkerArgs["laws"]>().toEqualTypeOf<Named>();
    expectTypeOf<NonNullable<Registry["personalData"]>["laws"]>().toExtend<
      NonNullable<BoundaNamespaceArgs["laws"]>
    >();
    const config = { storage: cloudflare() };
    // @ts-expect-error a law Bounda does not admit
    void (() => boundaNamespace({ config, env, laws: ["pipeda"] }));
  });
});

/**
 * A registry whose only implementation that exports `create` is a read model's.
 */
const readModelRegistry = {
  aggregates: {},
  readModels: {
    summary: {
      view: { fields: () => ({}) },
      projections: {},
      queries: {},
      literals: {},
      ports: { rates: { live: { create: () => async () => 1 } } },
    },
  },
} satisfies Registry;

describe("the env implementations receive on Cloudflare", () => {
  it("is the Worker's Cloudflare.Env, required once an implementation exports create", () => {
    expectTypeOf<
      NonNullable<CreateAppArgs<typeof regionRegistry>["env"]>
    >().toEqualTypeOf<Cloudflare.Env>();
    const app = {} as typeof regionRegistry;
    // @ts-expect-error region is built by create, which needs the bindings Cloudflare.Env promises
    const withoutEnv: CreateTestAppArgs<typeof regionRegistry> = { registry: app };
    const withEnv: CreateTestAppArgs<typeof regionRegistry> = { registry: app, env };
    void [withoutEnv, withEnv];
  });

  it("is required too when only a read model's implementation exports create", () => {
    // @ts-expect-error rates is built by create, which needs the bindings Cloudflare.Env promises
    const withoutEnv: CreateTestAppArgs<typeof readModelRegistry> = { registry: readModelRegistry };
    const withEnv: CreateTestAppArgs<typeof readModelRegistry> = {
      registry: readModelRegistry,
      env,
    };
    void [withoutEnv, withEnv];
  });

  it("stays optional for a registry whose implementations need none", () => {
    const withoutEnv: CreateTestAppArgs<typeof registry> = { registry: {} as typeof registry };
    void withoutEnv;
  });
});

describe("jurisdiction", () => {
  it("is a location core maps to its legal regime, every Durable Object jurisdiction included", () => {
    expectTypeOf<DurableObjectJurisdiction>().toExtend<DataLocation>();
    expectTypeOf(cloudflare({ jurisdiction: "fedramp-high" }).location).toEqualTypeOf<
      DataLocation | undefined
    >();
  });
});

describe("the keeper", () => {
  it("gives tenant key stores and forget ledgers of the app's storage, and a class to bind", () => {
    const storage = cloudflare({ jurisdiction: "eu" });
    expectTypeOf(durableObjectTenantKeys({ storage })).toEqualTypeOf<TenantKeyStoreDefinition>();
    expectTypeOf(
      durableObjectForgetLedger({ storage, binding: "KEEPER" }),
    ).toEqualTypeOf<ForgetLedgerDefinition>();
    expectTypeOf<DurableObjectKeeperOptions>().toEqualTypeOf<
      {
        readonly storage: CloudflareDefinition;
        readonly binding?: string;
      } & (
        | {
            readonly jurisdiction?: never;
            readonly safeguard?: never;
          }
        | {
            readonly jurisdiction: "eu";
            readonly safeguard?: never;
          }
        | {
            readonly jurisdiction: "us" | "fedramp" | "fedramp-high";
            readonly safeguard?:
              | "data-privacy-framework"
              | Exclude<StoreSafeguard, PartialSafeguard>;
          }
      )
    >();
    expectTypeOf(
      durableObjectTenantKeys({
        storage,
        jurisdiction: "us",
        safeguard: "data-privacy-framework",
      }),
    ).toEqualTypeOf<TenantKeyStoreDefinition>();
    const unnamed = () =>
      // @ts-expect-error adequacy alone does not say Cloudflare is on the Data Privacy Framework List
      durableObjectTenantKeys({ storage, jurisdiction: "fedramp", safeguard: "adequacy" });
    void unnamed;
    const another = () =>
      // @ts-expect-error the decision for another country
      durableObjectForgetLedger({ storage, jurisdiction: "us", safeguard: "pipeda" });
    void another;
    const within = () =>
      // @ts-expect-error data moves to the European Economic Area without a safeguard
      durableObjectForgetLedger({ storage, jurisdiction: "eu", safeguard: "certification" });
    void within;
    expectTypeOf(
      durableObjectForgetLedger({ storage, jurisdiction: "eu" }),
    ).toEqualTypeOf<ForgetLedgerDefinition>();
    const unplaced = () =>
      // @ts-expect-error a safeguard allows keeping the keepers in a jurisdiction, so it names one
      durableObjectTenantKeys({ storage, safeguard: "certification" });
    void unplaced;
    const derogated = () =>
      // @ts-expect-error a derogation covers occasional transfers alone, never a store
      durableObjectForgetLedger({ storage, jurisdiction: "us", safeguard: "derogation" });
    void derogated;
    expectTypeOf(
      kvTenantKeys({
        binding: "KEYS",
        location: "global",
        safeguard: "standard-contractual-clauses",
      }),
    ).toEqualTypeOf<TenantKeyStoreDefinition>();
    const kvWithoutSafeguard = () =>
      // @ts-expect-error Workers KV holds to no jurisdiction: a location takes its safeguard
      kvTenantKeys({ binding: "KEYS", location: "global" });
    void kvWithoutSafeguard;
    const kvInJurisdiction = () =>
      // @ts-expect-error Workers KV keeps what it holds anywhere: its only location is "global"
      kvTenantKeys({ binding: "KEYS", location: "eu", safeguard: "certification" });
    void kvInJurisdiction;
    const kvAdequate = () =>
      // @ts-expect-error no adequacy decision covers anywhere in the world
      kvTenantKeys({ binding: "KEYS", location: "global", safeguard: "data-privacy-framework" });
    void kvAdequate;
    expectTypeOf<KvPlacementOptions>().toEqualTypeOf<
      | { readonly location?: never; readonly safeguard?: never }
      | {
          readonly location: "global";
          readonly safeguard: Exclude<StoreSafeguard, PartialSafeguard>;
        }
    >();
    const elsewhere = () =>
      // @ts-expect-error the keeper shares the jurisdiction of the app's cloudflare(), not another adapter's
      durableObjectTenantKeys({ storage: { kind: "bounda-adapter", name: "sqlite", options: {} } });
    void elsewhere;
    expectTypeOf(
      createBoundaKeeper({ config: { storage }, registry: {} as Registry }),
    ).toEqualTypeOf<BoundaKeeperClass>();
    expectTypeOf<ReturnType<BoundaKeeperMethods["getTenantKeys"]>>().toEqualTypeOf<
      Promise<RpcOutcome<VersionedTenantKeyRecord | null>>
    >();
    expectTypeOf<BoundaKeeperMethods["clearLedger"]>().toEqualTypeOf<
      (tenant: string) => Promise<RpcOutcome<null>>
    >();
    expectTypeOf<typeof DEFAULT_KEEPER_BINDING>().toEqualTypeOf<"KEEPER">();
  });
});
