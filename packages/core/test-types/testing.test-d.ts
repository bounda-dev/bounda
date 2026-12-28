import type {
  BoundaApp,
  BoundaClient,
  CreateAppArgs,
  Logger,
  PersonalDataExport,
  Reproduction,
  Witness,
} from "@bounda-dev/core";
import type { Adapter } from "@bounda-dev/core/adapter";
import type { BootArgs } from "@bounda-dev/core/node";
import type { AppTestPorts } from "@bounda-dev/core/register";
import {
  type CreateTestAppArgs,
  type checkStoredSamples,
  type createTestApp,
  createWitness,
  type ExpectForgottenOptions,
  type ExpectForgottenTarget,
  type ExpectRedactedTarget,
  type ExpectRestrictedAsk,
  type ExpectRestrictedOptions,
  type ExpectRestrictedUnderSeveralLaws,
  expectForgotten,
  expectRedacted,
  expectRestricted,
  type expectTenantForgotten,
  type ForgottenValueFound,
  type NotForgottenError,
  type SeededEvent,
  type SeededMarks,
  type StoredSampleProblem,
  type Witness as TestingWitness,
} from "@bounda-dev/core/testing";
import { describe, expectTypeOf, it } from "vitest";
import type { registry } from "./fixtures/order-app/.bounda/registry.ts";
import type { TestPorts } from "./fixtures/order-app/.bounda/types.ts";

type Args = CreateTestAppArgs<typeof registry>;
type Ports = NonNullable<Args["ports"]>;

const inventory = { reserve: async () => {} };

describe("createTestApp reproduction", () => {
  it("takes what captureReproduction returns, and the JSON a file of it is imported as", () => {
    type Captured = Awaited<ReturnType<BoundaApp<typeof registry>["captureReproduction"]>>;
    expectTypeOf<Captured["reproduction"]>().toEqualTypeOf<Reproduction>();
    expectTypeOf<Captured["reproduction"]>().toExtend<Args["reproduction"]>();
    expectTypeOf<{ readonly format: string; readonly version: number }>().toExtend<
      Args["reproduction"]
    >();
    expectTypeOf<Captured["outcome"]["status"]>().toEqualTypeOf<
      "repeats" | "unconfirmed" | "ports" | "differs"
    >();
  });
});

describe("createTestApp ports", () => {
  it("are the TestPorts the project registers", () => {
    expectTypeOf<AppTestPorts>().toEqualTypeOf<TestPorts>();
    expectTypeOf<Ports>().toEqualTypeOf<TestPorts>();
  });

  it("take an implementation name or a double of the port, and require none", () => {
    const none: Ports = {};
    const some: Ports = { order: {} };
    const named: Ports = { order: { inventory: "memory", reminders: "fake" } };
    const double: Ports = { order: { inventory } };
    const readModel: Ports = { orderSummary: { rates: async () => 1 } };
    void [none, some, named, double, readModel];
  });

  it("reject a misspelt name, a value of another type, or an unknown port", () => {
    const misspelt: Ports = {
      // @ts-expect-error "memroy" is not an implementation of inventory
      order: { inventory: "memroy" },
    };
    const wrong: Ports = {
      // @ts-expect-error a number is not an Inventory
      order: { inventory: 1 },
    };
    const unknown: Ports = {
      // @ts-expect-error order has no sms port
      order: { sms: "fake" },
    };
    void [misspelt, wrong, unknown];
  });

  it("are no longer accepted under config", () => {
    const config: NonNullable<Args["config"]> = {
      // @ts-expect-error createTestApp takes ports as its own option
      ports: { order: { inventory: "fake" } },
    };
    void config;
  });
});

describe("the tenant of an app", () => {
  it("is an optional name for createTestApp, and for createApp one a host may not have", () => {
    expectTypeOf<Pick<Args, "tenant">>().toEqualTypeOf<{ readonly tenant?: string }>();
    expectTypeOf<Pick<CreateAppArgs<typeof registry>, "tenant">>().toEqualTypeOf<{
      readonly tenant?: string | undefined;
    }>();
  });
});

describe("createTestApp's app", () => {
  it("binds to who acts with as, typed from the registry", () => {
    type App = Awaited<ReturnType<typeof createTestApp<typeof registry>>>["app"];
    expectTypeOf<ReturnType<App["as"]>>().toEqualTypeOf<BoundaClient<typeof registry>>();
    expectTypeOf<ReturnType<App["as"]>["commands"]>().toEqualTypeOf<App["commands"]>();
  });
});

describe("expectForgotten", () => {
  it("takes the app createTestApp returns, or an adapter, and a person's id", () => {
    type Created = Awaited<ReturnType<typeof createTestApp<typeof registry>>>;
    expectTypeOf<Created["app"]>().toExtend<ExpectForgottenTarget>();
    expectTypeOf<Adapter>().toExtend<ExpectForgottenTarget>();
    expectTypeOf(expectForgotten).parameter(1).toEqualTypeOf<string>();
    expectTypeOf(expectForgotten).returns.toEqualTypeOf<Promise<void>>();
  });

  it("refuses what is neither", () => {
    // @ts-expect-error a string is no app
    void expectForgotten("app", "c-1");
    // @ts-expect-error an object without forget is no app
    void expectForgotten({ commands: {} }, "c-1");
  });

  it("looks for more values, an export taken before and more places", () => {
    expectTypeOf<ExpectForgottenOptions>().toEqualTypeOf<{
      readonly values?: readonly unknown[];
      readonly before?: PersonalDataExport<never>;
      readonly places?: Readonly<Record<string, unknown>>;
      readonly categories?: readonly (
        | "default"
        | "delivery"
        | "invoices"
        | "dietary"
        | "loyalty"
      )[];
    }>();
    // @ts-expect-error a category bounda.personal-data.ts does not declare
    const misspelled: ExpectForgottenOptions = { categories: ["deliveries"] };
    void misspelled;
    // @ts-expect-error before is an export, not a list of values
    const wrong: ExpectForgottenOptions = { before: ["ana@example.com"] };
    void wrong;
  });

  it("rejects with what it found, place by place", () => {
    expectTypeOf<NotForgottenError["found"]>().toEqualTypeOf<readonly ForgottenValueFound[]>();
    expectTypeOf<ForgottenValueFound>().toEqualTypeOf<{
      readonly value: string;
      readonly store: string;
      readonly row: string;
      readonly field: string;
    }>();
    expectTypeOf<NotForgottenError>().toExtend<Error>();
  });
});

describe("expectRestricted", () => {
  it("takes the app, a person's id and, under one law, options or none, as before laws", () => {
    type Created = Awaited<ReturnType<typeof createTestApp<typeof registry>>>;
    expectTypeOf<Created["app"]>().toExtend<Parameters<typeof expectRestricted>[0]>();
    expectTypeOf(expectRestricted).parameter(1).toEqualTypeOf<string>();
    expectTypeOf(expectRestricted).returns.toEqualTypeOf<Promise<void>>();
    expectTypeOf<ExpectRestrictedAsk>().toEqualTypeOf<[options?: ExpectRestrictedOptions]>();
    expectTypeOf<ExpectRestrictedOptions>().toEqualTypeOf<{
      readonly places?: Readonly<Record<string, unknown>>;
      readonly values?: readonly unknown[];
      readonly laws?: readonly ["gdpr"];
    }>();
    expectTypeOf<ExpectRestrictedUnderSeveralLaws["laws"]>().toEqualTypeOf<readonly ["gdpr"]>();
    const client = {} as BoundaClient;
    void expectRestricted(client, "ana");
    void expectRestricted(client, "ana", { places: {} });
    void expectRestricted(client, "ana", { values: ["a"], laws: ["gdpr"] });
    // @ts-expect-error: a law Bounda does not admit
    void expectRestricted(client, "ana", { laws: ["pipeda"] });
    // @ts-expect-error: no law is none to ask under
    void expectRestricted(client, "ana", { laws: [] });
  });
});

describe("a witness", () => {
  it("is what createWitness returns, the same type from core and from its testing entry", () => {
    expectTypeOf(createWitness).returns.toEqualTypeOf<Witness>();
    expectTypeOf<TestingWitness>().toEqualTypeOf<Witness>();
    expectTypeOf<Witness["logger"]>().toEqualTypeOf<(logger: Logger, like?: object) => Logger>();
    expectTypeOf<Witness["watch"]>().toEqualTypeOf<(target: object, like?: object) => void>();
  });

  it("is an option of createApp and boot, for tests", () => {
    expectTypeOf<CreateAppArgs<typeof registry>["witness"]>().toEqualTypeOf<Witness | undefined>();
    expectTypeOf<BootArgs<typeof registry>["witness"]>().toEqualTypeOf<Witness | undefined>();
  });

  it("stands for the apps it watched in every expectation", () => {
    expectTypeOf<Witness>().toExtend<ExpectForgottenTarget>();
    expectTypeOf<Witness>().toExtend<ExpectRedactedTarget>();
    expectTypeOf<Witness>().toExtend<Parameters<typeof expectTenantForgotten>[0]>();
    expectTypeOf<BoundaClient<typeof registry>>().toExtend<ExpectRedactedTarget>();
    // @ts-expect-error an object that neither forgets nor watches is no target
    void expectRedacted({ commands: {} }, "c-1");
  });
});

describe("createTestApp events", () => {
  it("take stored history, with the schema version, timestamp and metadata optional", () => {
    expectTypeOf<Args["events"]>().toEqualTypeOf<readonly SeededEvent[] | undefined>();
    expectTypeOf<{
      aggregateType: "order";
      aggregateId: "o-1";
      type: "OrderPlaced";
      payload: { amount: number };
    }>().toExtend<SeededEvent>();
    expectTypeOf<SeededEvent["schemaVersion"]>().toEqualTypeOf<number | undefined>();
    expectTypeOf<SeededEvent["timestamp"]>().toEqualTypeOf<Date | undefined>();
  });

  it("leave out the schema version of a payload's shape, which metadata does not set", () => {
    expectTypeOf<NonNullable<SeededEvent["metadata"]>>().not.toHaveProperty("schemaVersion");
    expectTypeOf<NonNullable<SeededEvent["metadata"]>>().toHaveProperty("actor");
  });

  it("take the marks the storing version gave, the person they name and whether it began, all optional", () => {
    expectTypeOf<SeededEvent["marks"]>().toEqualTypeOf<SeededMarks | null | undefined>();
    expectTypeOf<SeededEvent["person"]>().toEqualTypeOf<string | undefined>();
    expectTypeOf<SeededEvent["begins"]>().toEqualTypeOf<boolean | undefined>();
    expectTypeOf<SeededMarks>().toEqualTypeOf<{
      readonly person?: string | null;
      readonly fields: readonly string[];
      readonly categories?: Readonly<Record<string, string>>;
    }>();
    expectTypeOf<{ fields: ["email"] }>().toExtend<SeededMarks>();
  });
});

describe("checkStoredSamples", () => {
  it("takes the project's registry and a parsed file, and returns the problems it found", () => {
    type Args = Parameters<typeof checkStoredSamples>[0];
    expectTypeOf<Args["samples"]>().toBeUnknown();
    expectTypeOf<typeof registry>().toExtend<Args["registry"]>();
    expectTypeOf<ReturnType<typeof checkStoredSamples>>().toEqualTypeOf<
      readonly StoredSampleProblem[]
    >();
  });

  it("names the kind, the version and the reason of each problem", () => {
    expectTypeOf<StoredSampleProblem["kind"]>().toEqualTypeOf<
      "event" | "processState" | "scheduledCommand"
    >();
    expectTypeOf<StoredSampleProblem["reason"]>().toEqualTypeOf<
      "unknown" | "ahead" | "upcast" | "schema"
    >();
    expectTypeOf<StoredSampleProblem["schemaVersion"]>().toBeNumber();
    expectTypeOf<StoredSampleProblem["path"]>().toEqualTypeOf<string | undefined>();
  });
});
