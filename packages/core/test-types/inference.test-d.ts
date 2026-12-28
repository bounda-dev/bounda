import type {
  AcceptPersonalDataChangesAccess,
  AccessOutcome,
  AfterOptions,
  Registry as AnyRegistry,
  AppLag,
  AppLawStatements,
  AppliedAgainCounts,
  ApplyAgainAccess,
  AppRegistry,
  AppStatus,
  AuditModule,
  AutomatedDecision,
  AutomatedDecisionGround,
  AutomatedDecisions,
  AutomatedDecisionsOf,
  BoundaApp,
  BoundaClient,
  CallOutcome,
  CancelledCommand,
  CatchUpReadModelsArgs,
  CategoryRetentionStatus,
  CausationContext,
  CcpaAutomatedDecision,
  CcpaCategory,
  CcpaExport,
  CcpaRecipient,
  CcpaRecipientCategory,
  CcpaRecord,
  CcpaStore,
  CheckActorFunction,
  Clock,
  CommandHandlerArgs,
  CommandInvoker,
  CommandMetadata,
  CommandPayloadArgs,
  CommandPersonalFunction,
  CommandsFacade,
  Consistency,
  CountryCode,
  CreateArgs,
  CreateImplementation,
  CriminalDataAuthority,
  CriminalOffenceData,
  DeadLetter,
  DeadLetterAccess,
  DeadLetterKind,
  DeadLetterRetentionStatus,
  DeadLettersPurgeAccess,
  DecidedDispatch,
  DeclaredErasureExemption,
  DeclaredRecipientLaws,
  DisclosedPersonRecipient,
  DispatchOptions,
  DispatchResult,
  DomainError,
  DurationInput,
  EmptyPayload,
  EnvSection,
  ErasureExemption,
  EventMetadata,
  EventPayloadArgs,
  ExportedAnswer,
  ExportedAutomatedDecision,
  ExportedCategories,
  ExportedCategory,
  ExportedData,
  ExportedDeadLetter,
  ExportedErasureExemption,
  ExportedEvent,
  ExportedRedaction,
  ExportedRestricted,
  ExportedRight,
  ExportedRow,
  ExportedScheduledCommand,
  ExportedStore,
  ExportedSubscriberFailure,
  ExportedWithheld,
  ExportOutcome,
  FadpAutomatedDecision,
  FadpCategory,
  FadpExport,
  FadpRecipient,
  FadpRecipientCategory,
  FadpRecord,
  FadpStore,
  Field,
  FieldFilter,
  FieldsArgs,
  FieldTypes,
  FieldTypesOf,
  FieldTypesOfRow,
  ForgetAccess,
  ForgetAgainAccess,
  ForgetLedgerClearAccess,
  ForgetLedgerExpiryAccess,
  ForgetLedgerLag,
  ForgetLedgerPruneAccess,
  ForgetLedgerReconciliationStatus,
  ForgetOptions,
  ForgetsPersonalData,
  ForgetTenantAccess,
  ForgottenTenantStatus,
  GdprAutomatedDecision,
  GdprCategory,
  GdprExport,
  GdprRecipient,
  GdprRecipientCategory,
  GdprRecord,
  GdprSpecialCategories,
  GdprStore,
  GdprWithholding,
  HasPersonalFields,
  HostLogOfArgs,
  HostRejection,
  HostRejectionReason,
  ImplementationModule,
  IncludeRestrictedOptions,
  Instant,
  InventoryAutomatedDecision,
  InventoryCategory,
  InventoryFinding,
  IsUnreadableFunction,
  KeyRotationStatus,
  LawStatements,
  LegalBasis,
  LgpdAutomatedDecision,
  LgpdCategory,
  LgpdExport,
  LgpdRecipient,
  LgpdRecipientCategory,
  LgpdRecord,
  LgpdStore,
  LiftedRestriction,
  Logger,
  LookupField,
  NotifiedRecipient,
  NotPersonalFunction,
  NotPersonalSchema,
  ObjectionPendingCategory,
  OnHostRejection,
  OnHostRejectionArgs,
  OnPersonalDataAccess,
  OnPersonalDataAccessArgs,
  OrderableField,
  PayloadArgs,
  PayloadInputOf,
  PersonalCategoryName,
  PersonalDataAccess,
  PersonalDataBackfillLag,
  PersonalDataCategories,
  PersonalDataCategoriesOf,
  PersonalDataCategory,
  PersonalDataExport,
  PersonalDataExportAsk,
  PersonalDataExportHeader,
  PersonalDataExportLaws,
  PersonalDataExportOptions,
  PersonalDataExportPart,
  PersonalDataExportUnderSeveralLaws,
  PersonalDataForgottenEvent,
  PersonalDataForgottenPayload,
  PersonalDataForgottenReason,
  PersonalDataInventory,
  PersonalDataInventoryArgs,
  PersonalDataInventoryLaws,
  PersonalDataKind,
  PersonalDataLaws,
  PersonalDataModule,
  PersonalDataRedactedEvent,
  PersonalDataRedactedPayload,
  PersonalDataRight,
  PersonalDataSource,
  PersonalFunction,
  PersonalOptions,
  PersonFunction,
  PersonRecipient,
  PolicyModule,
  PrivacyLaw,
  ProcessCorrelation,
  ProcessingRestrictedEvent,
  ProcessingRestrictedPayload,
  ProcessingRestriction,
  ProcessingRestrictionLiftAnnouncedEvent,
  ProcessingRestrictionLiftAnnouncedPayload,
  ProcessingRestrictionLiftedEvent,
  ProcessingRestrictionLiftedPayload,
  ProcessModule,
  ProcessStateArgs,
  ProcessStateEventType,
  ProcessStatus,
  QueriesFacade,
  QueryOptions,
  RangeFilter,
  ReactionDispatchResult,
  ReactionForgetFunction,
  ReadClient,
  ReadEventsArgs,
  RecipientKind,
  RecipientStatus,
  ReconciliationAccess,
  RecordHostRejection,
  RedactAccess,
  RedactedEvent,
  RedactedFields,
  RedactionTarget,
  RedactOptions,
  RejectedDispatch,
  RejectFunction,
  RejectionCodeOf,
  RemovedDeadLetter,
  RemoveStaleTenantKeysArgs,
  ResealAccess,
  ResealStatus,
  ResealStep,
  RestoreDeclaration,
  RestoredOptions,
  RestrictAccess,
  RestrictedAccess,
  RestrictedProcessingAccess,
  RestrictionBasis,
  RestrictionGround,
  RestrictOptions,
  RetentionInput,
  RetentionStatus,
  RetiredPersonalCategoriesOf,
  RetiredPersonalCategoryName,
  RetireTenantKeysAccess,
  RowOf,
  ScheduledDispatch,
  SchemaStatus,
  SealedField,
  SetFilter,
  SpecialCategoryCondition,
  SpecialCategoryData,
  SpecialCategoryKind,
  SpecificPurpose,
  StatusLag,
  StoredDispatch,
  StoredEvent,
  SubscriberFailing,
  SubscriberFailure,
  SubscriberFailureRetentionStatus,
  SubscriberFailureStatus,
  SubscriberFailures,
  SubscriberFailuresPurgeAccess,
  SubscriberLag,
  Table,
  TenantKeyCopyAccess,
  TransferSafeguard,
  UkGdprAutomatedDecision,
  UkGdprCategory,
  UkGdprExport,
  UkGdprRecipient,
  UkGdprRecipientCategory,
  UkGdprRecord,
  UkGdprStore,
  UndisclosedPersonRecipient,
  UnreadablePartsFunction,
  UnreadableRetentionStatus,
  UnreadableSchemaStatus,
  UnreadableStatus,
  UnreadableSubscriberLag,
  UnrestrictAccess,
  UnrestrictedOptions,
  UnrestrictOptions,
  Where,
  WithholdingReason,
} from "@bounda-dev/core";
import {
  CRIMINAL_DATA_AUTHORITIES,
  checkActor,
  ERASURE_EXEMPTIONS,
  fieldBuilder,
  forgetLedgerPruneLogOf,
  hostLogOf,
  idempotencyKeyFor,
  isUnreadable,
  MAX_ACCESS_PERSONS,
  MAX_ACTOR_LENGTH,
  PERSONAL_DATA_EXPORT_VERSION,
  PERSONAL_DATA_FORGOTTEN_REASONS,
  PERSONAL_DATA_INVENTORY_VERSION,
  PERSONAL_DATA_KINDS,
  PRIVACY_LAWS,
  personalDataExportJson,
  removeStaleTenantKeys,
  SPECIAL_CATEGORY_CONDITIONS,
  SPECIAL_CATEGORY_KINDS,
  SPECIFIC_PURPOSES,
  unreadableParts,
} from "@bounda-dev/core";
import {
  type Adapter,
  type ForgetLedger,
  type ForgetLedgerMark,
  forgottenReasonOf,
  type SchemaScopeName,
  type SchemaVersion,
  type StoredSubscriberFailure,
} from "@bounda-dev/core/adapter";
import type { ProjectConfig } from "@bounda-dev/core/config";
import { describe, expectTypeOf, it } from "vitest";
import type { input as ZodInput, output as ZodOutput, ZodString } from "zod";
import type { registry } from "./fixtures/order-app/.bounda/registry.ts";
import type {
  Audit,
  Commands,
  CustomerDirectoryFieldTypes,
  CustomerDirectoryForgetting,
  CustomerDirectoryRow,
  OrderSummaryRow as GeneratedOrderSummaryRow,
  OrderSummaryFieldTypes,
  OrderSummaryForgetting,
  PersonalCategory,
  PersonalData,
  PersonalDataDeclaration,
  Queries,
} from "./fixtures/order-app/.bounda/types.ts";
import type { Event as CustomerRegistered } from "./fixtures/order-app/app/domain/customer/+types/customer-registered.ts";
import type { Command as RegisterCustomer } from "./fixtures/order-app/app/domain/customer/commands/+types/register-customer.ts";
import type { Event as OrderPlaced } from "./fixtures/order-app/app/domain/order/+types/order-placed.ts";
import type { Command as CancelOrder } from "./fixtures/order-app/app/domain/order/commands/+types/cancel-order.ts";
import type { Command as PayOrder } from "./fixtures/order-app/app/domain/order/commands/+types/pay-order.ts";
import type { Command as PlaceOrder } from "./fixtures/order-app/app/domain/order/commands/+types/place-order.ts";
import type { Policy as ArchiveOnOrderCreated } from "./fixtures/order-app/app/domain/order/policies/+types/archive-on-order-created.ts";
import type { Policy as AuditSettlement } from "./fixtures/order-app/app/domain/order/policies/+types/audit-settlement.ts";
import type { Policy as NotifyOnOrderPlaced } from "./fixtures/order-app/app/domain/order/policies/+types/notify-on-order-placed.ts";
import type { Policy as SendReceipt } from "./fixtures/order-app/app/domain/order/policies/+types/send-receipt-on-order-paid.ts";
import type { Policy as AuditOnPersonalDataForgotten } from "./fixtures/order-app/app/domain/order/policies/bounda/+types/audit-on-personal-data-forgotten.ts";
import type { Policy as AuditOnProcessingRestrictionLifted } from "./fixtures/order-app/app/domain/order/policies/bounda/+types/audit-on-processing-restriction-lifted.ts";
import type { Policy as GreetOnCustomerRegistered } from "./fixtures/order-app/app/domain/order/policies/customer/+types/greet-on-customer-registered.ts";
import type { Process as AtNextReminder } from "./fixtures/order-app/app/domain/order/processes/order-payment/+types/at-next-reminder.ts";
import type { Process as AtTimeout } from "./fixtures/order-app/app/domain/order/processes/order-payment/+types/at-timeout.ts";
import type { Process as OrderPayment } from "./fixtures/order-app/app/domain/order/processes/order-payment/+types/index.ts";
import type { Process as OnOrderCreated } from "./fixtures/order-app/app/domain/order/processes/order-payment/+types/on-order-created.ts";
import type { Process as OnOrderPaid } from "./fixtures/order-app/app/domain/order/processes/order-payment/+types/on-order-paid.ts";
import type { Process as OnCustomerRegistered } from "./fixtures/order-app/app/domain/order/processes/order-payment/customer/+types/on-customer-registered.ts";
import type { Projection as ProjectCustomerRegistered } from "./fixtures/order-app/app/read/customer-directory/projections/customer/+types/customer-registered.ts";
import type { Projection as ProjectOrderCreated } from "./fixtures/order-app/app/read/customer-directory/projections/order/+types/order-created.ts";
import type { Projection as ProjectOrderSubmitted } from "./fixtures/order-app/app/read/customer-directory/projections/order/+types/order-submitted.ts";
import type { Query as GetCustomer } from "./fixtures/order-app/app/read/customer-directory/queries/+types/get-customer.ts";
import type { Projection as ProjectForgotten } from "./fixtures/order-app/app/read/order-summary/projections/bounda/+types/personal-data-forgotten.ts";
import type { Projection as ProjectRestricted } from "./fixtures/order-app/app/read/order-summary/projections/bounda/+types/processing-restricted.ts";
import type { Projection as ProjectOrderClosed } from "./fixtures/order-app/app/read/order-summary/projections/order/+types/order-closed.ts";
import type { Projection as ProjectOrderPaid } from "./fixtures/order-app/app/read/order-summary/projections/order/+types/order-paid.ts";
import type { Query as CustomerOverview } from "./fixtures/order-app/app/read/order-summary/queries/+types/customer-overview.ts";
import type { Query as GetOrder } from "./fixtures/order-app/app/read/order-summary/queries/+types/get-order.ts";
import type { Query as ListUnpaidOrders } from "./fixtures/order-app/app/read/order-summary/queries/+types/list-unpaid-orders.ts";
import type * as audit from "./fixtures/order-app/bounda.audit.ts";
import type { registry as inferredRegistry } from "./fixtures/order-app-inferred/.bounda/registry.ts";

type Registry = typeof registry;

declare const app: BoundaApp<Registry>;

declare const commands: Commands;
declare const reactionCommands: SendReceipt.HandlerArgs["commands"];
declare const options: DispatchOptions;
type OrderStatus = "new" | "placed" | "paid" | "cancelled";

interface OrderSummaryRow {
  readonly orderId: string;
  readonly customerId: string;
  readonly status: string;
  readonly total: number;
  readonly paidAt?: Date;
}

describe("payload inference", () => {
  it("keeps enums and nested arrays exact", () => {
    expectTypeOf<PayOrder.HandlerArgs["command"]["payload"]["method"]>().toEqualTypeOf<
      "card" | "transfer"
    >();
    expectTypeOf<PlaceOrder.HandlerArgs["command"]["payload"]["lines"][number]>().toEqualTypeOf<{
      sku: string;
      quantity: number;
      unitPrice: number;
    }>();
  });

  it("types the command itself", () => {
    expectTypeOf<PlaceOrder.HandlerArgs["command"]["type"]>().toEqualTypeOf<"PlaceOrder">();
    expectTypeOf<PlaceOrder.HandlerArgs["command"]["aggregateId"]>().toEqualTypeOf<string>();
  });

  it("reads who acts from the command's metadata, when anyone was named", () => {
    expectTypeOf<PlaceOrder.HandlerArgs["command"]["metadata"]>().toEqualTypeOf<CommandMetadata>();
    expectTypeOf<CommandMetadata["actor"]>().toEqualTypeOf<string | undefined>();
  });
});

describe("state inference", () => {
  it("comes from state.ts with its declared unions plus identity and version", () => {
    expectTypeOf<PlaceOrder.HandlerArgs["state"]["status"]>().toEqualTypeOf<OrderStatus>();
    expectTypeOf<PlaceOrder.HandlerArgs["state"]["total"]>().toEqualTypeOf<number>();
    expectTypeOf<PlaceOrder.HandlerArgs["state"]["id"]>().toEqualTypeOf<string>();
    expectTypeOf<PlaceOrder.HandlerArgs["state"]["version"]>().toEqualTypeOf<number>();
  });

  it("reaches evolve as well", () => {
    expectTypeOf<OrderPlaced.EvolveArgs["state"]["status"]>().toEqualTypeOf<OrderStatus>();
    expectTypeOf<
      OrderPlaced.EvolveArgs["event"]["payload"]["customerId"]
    >().toEqualTypeOf<string>();
    expectTypeOf<OrderPlaced.EvolveArgs["event"]["type"]>().toEqualTypeOf<"OrderPlaced">();
    expectTypeOf<CustomerRegistered.EvolveArgs["state"]["active"]>().toEqualTypeOf<boolean>();
  });
});

describe("event builders", () => {
  it("offer only the events of the handler's own aggregate", () => {
    expectTypeOf<keyof PlaceOrder.HandlerArgs["events"]>().toEqualTypeOf<
      "orderPlaced" | "orderPaid" | "orderCancelled"
    >();
    expectTypeOf<PlaceOrder.HandlerArgs["events"]>().not.toHaveProperty("customerRegistered");
  });

  it("take the payload when the event has one and nothing otherwise", () => {
    expectTypeOf<PlaceOrder.HandlerArgs["events"]["orderPaid"]>().parameter(0).toEqualTypeOf<{
      method: "card" | "transfer";
      reference: string;
    }>();
    expectTypeOf<PlaceOrder.HandlerArgs["events"]["orderCancelled"]>().parameters.toEqualTypeOf<
      []
    >();
    expectTypeOf<
      ReturnType<PlaceOrder.HandlerArgs["events"]["orderCancelled"]>["type"]
    >().toEqualTypeOf<"OrderCancelled">();
  });
  it("take what the payload schema takes as input, which validation turns into its output", () => {
    const shipped = {
      payload: ({ z }: PayloadArgs) =>
        z.object({ at: z.string().transform(Number), carrier: z.string().default("post") }),
      evolve: () => ({}),
    };
    type Events = { readonly shipped: typeof shipped };
    type Shipped = CommandHandlerArgs<
      "Ship",
      EmptyPayload,
      object,
      Events,
      object
    >["events"]["shipped"];
    expectTypeOf<Shipped>()
      .parameter(0)
      .toEqualTypeOf<{ at: string; carrier?: string | undefined }>();
    expectTypeOf<ReturnType<Shipped>["payload"]>().toEqualTypeOf<{
      at: string;
      carrier?: string | undefined;
    }>();
  });
});

describe("ports", () => {
  type Inventory = import("./fixtures/order-app/app/domain/order/inventory.ts").Inventory;
  type Reminders = import("./fixtures/order-app/app/domain/order/reminders.ts").Reminders;
  type InventoryFake =
    typeof import("./fixtures/order-app/app/domain/order/infrastructure/inventory/fake.ts");
  type InventoryHttp =
    typeof import("./fixtures/order-app/app/domain/order/infrastructure/inventory/http.ts");
  type RemindersFake =
    typeof import("./fixtures/order-app/app/domain/order/infrastructure/reminders/fake.ts");

  it("are typed by the interface each port's module exports", () => {
    expectTypeOf<PlaceOrder.HandlerArgs["inventory"]>().toEqualTypeOf<Inventory>();
    expectTypeOf<PlaceOrder.HandlerArgs["inventory"]["reserve"]>().toEqualTypeOf<
      (skus: readonly string[]) => Promise<void>
    >();
    expectTypeOf<CancelOrder.HandlerArgs["auditLog"]["record"]>().toEqualTypeOf<
      (entry: string) => void
    >();
  });

  it("reach every handler of the aggregate: its commands, policies and processes", () => {
    expectTypeOf<PayOrder.HandlerArgs["inventory"]>().toEqualTypeOf<Inventory>();
    expectTypeOf<PayOrder.HandlerArgs["mailer"]["send"]>().toEqualTypeOf<
      (to: string, message: string) => Promise<void>
    >();
    expectTypeOf<NotifyOnOrderPlaced.HandlerArgs["mailer"]["send"]>().toEqualTypeOf<
      (to: string, message: string) => Promise<void>
    >();
    expectTypeOf<NotifyOnOrderPlaced.HandlerArgs["event"]["type"]>().toEqualTypeOf<"OrderPlaced">();
    expectTypeOf<SendReceipt.HandlerArgs["mailer"]>().toHaveProperty("send");
    expectTypeOf<GreetOnCustomerRegistered.HandlerArgs["auditLog"]>().toHaveProperty("record");
    expectTypeOf<OnOrderPaid.HandlerArgs["inventory"]>().toEqualTypeOf<Inventory>();
    expectTypeOf<OnCustomerRegistered.HandlerArgs["inventory"]>().toEqualTypeOf<Inventory>();
    expectTypeOf<AtTimeout.DeadlineArgs["inventory"]>().toEqualTypeOf<Inventory>();
    expectTypeOf<AtNextReminder.DeadlineArgs["inventory"]>().toEqualTypeOf<Inventory>();
  });

  it("stay within their aggregate", () => {
    expectTypeOf<RegisterCustomer.HandlerArgs>().not.toHaveProperty("inventory");
    expectTypeOf<RegisterCustomer.HandlerArgs>().not.toHaveProperty("mailer");
  });

  it("may be a callable interface", () => {
    expectTypeOf<AtTimeout.DeadlineArgs["reminders"]>().toEqualTypeOf<Reminders>();
    expectTypeOf<OnOrderPaid.HandlerArgs["reminders"]>().toEqualTypeOf<
      (orderId: string) => Promise<void>
    >();
  });

  it("type an implementation by the port it satisfies, without +types of its own", () => {
    expectTypeOf<InventoryFake["default"]>().toExtend<Inventory>();
    expectTypeOf<RemindersFake["default"]>().toExtend<Reminders>();
  });

  it("type create by the port, with the host's environment, the tenant, the logger and the clock", () => {
    expectTypeOf<InventoryHttp["create"]>().toEqualTypeOf<CreateImplementation<Inventory>>();
    expectTypeOf<Parameters<InventoryHttp["create"]>[0]>().toEqualTypeOf<CreateArgs>();
    expectTypeOf<CreateArgs["env"]>().toEqualTypeOf<Readonly<Record<string, string | undefined>>>();
    expectTypeOf<Pick<CreateArgs, "tenant">>().toEqualTypeOf<{ readonly tenant: string }>();
    expectTypeOf<CreateArgs["logger"]>().toEqualTypeOf<Logger>();
    expectTypeOf<CreateArgs["clock"]>().toEqualTypeOf<Clock>();
    expectTypeOf<ReturnType<InventoryHttp["create"]>>().toEqualTypeOf<
      Inventory | Promise<Inventory>
    >();
  });

  it("type a clock's waits, taking one that may let the process go, and a clock that ignores it", () => {
    expectTypeOf<Parameters<Clock["after"]>[2]>().toEqualTypeOf<AfterOptions | undefined>();
    expectTypeOf<AfterOptions>().toEqualTypeOf<{ readonly background?: boolean }>();
    expectTypeOf<{
      now(): Date;
      after(milliseconds: number, callback: () => void): () => void;
    }>().toExtend<Clock>();
  });

  it("reach a read model's query handlers, and neither its repository nor its projections", () => {
    type Rates = import("./fixtures/order-app/app/read/order-summary/rates.ts").Rates;
    expectTypeOf<CustomerOverview.HandlerArgs["rates"]>().toEqualTypeOf<Rates>();
    expectTypeOf<CustomerOverview.RepositoryArgs>().not.toHaveProperty("rates");
    expectTypeOf<ProjectOrderPaid.Args>().not.toHaveProperty("rates");
    expectTypeOf<PlaceOrder.HandlerArgs>().not.toHaveProperty("rates");
  });

  it("carries the state fingerprint the generator computed for every aggregate", () => {
    expectTypeOf<Registry["aggregates"]["order"]["stateFingerprint"]>().toBeString();
    expectTypeOf<Registry["aggregates"]["customer"]["stateFingerprint"]>().toBeString();
    expectTypeOf<Registry["aggregates"]["order"]["stateFingerprint"]>().not.toEqualTypeOf<
      string | undefined
    >();
  });

  it("carries what the generator read of on, formerly and merged beside the modules, as written", () => {
    expectTypeOf<
      Registry["aggregates"]["order"]["literals"]["upcasts"]["orderPlaced"]
    >().toEqualTypeOf<{
      readonly formerly: readonly ["OrderCreated"];
      readonly merged: readonly ["OrderSubmitted"];
    }>();
    expectTypeOf<
      Registry["aggregates"]["order"]["literals"]["upcasts"]["orderNoteAdded"]["merged"]
    >().toEqualTypeOf<null>();
    expectTypeOf<
      Registry["aggregates"]["order"]["literals"]["policies"]["auditSettlement"]["on"]
    >().toEqualTypeOf<readonly ["OrderPaid", "OrderCancelled"]>();
    expectTypeOf<
      Registry["readModels"]["customerDirectory"]["literals"]["projections"]["order"]["orderSubmitted"]["on"]
    >().toEqualTypeOf<"OrderPlaced">();
    expectTypeOf<
      NonNullable<AnyRegistry["aggregates"][string]["literals"]>["policies"]
    >().toEqualTypeOf<
      Readonly<Record<string, { readonly on: string | readonly string[] | null }>> | undefined
    >();
    expectTypeOf<{ readonly on: 1 }>().not.toExtend<
      NonNullable<NonNullable<AnyRegistry["aggregates"][string]["literals"]>["policies"]>[string]
    >();
    expectTypeOf<{ readonly formerly: "OrderCreated"; readonly merged: null }>().not.toExtend<
      NonNullable<NonNullable<AnyRegistry["aggregates"][string]["literals"]>["upcasts"]>[string]
    >();
  });

  it("leave the aggregate's other modules out of the registry and the events", () => {
    expectTypeOf<Registry["aggregates"]["order"]["events"]>().not.toHaveProperty("money");
    expectTypeOf<PlaceOrder.HandlerArgs["events"]>().not.toHaveProperty("money");
    expectTypeOf<PlaceOrder.HandlerArgs>().not.toHaveProperty("money");
  });

  it("leave env optional for createApp and createTestApp when no host registers one", () => {
    expectTypeOf<EnvSection>().toEqualTypeOf<{
      readonly env?: Readonly<Record<string, string | undefined>>;
    }>();
    // inventory/http.ts exports create, and an empty object is still a valid environment.
    expectTypeOf<EnvSection<typeof registry>>().toEqualTypeOf<{
      readonly env?: Readonly<Record<string, string | undefined>>;
    }>();
  });

  it("accept an implementation module with a default export or with a create, sync or async", () => {
    const withDefault = {
      default: { reserve: async () => {} },
    } satisfies ImplementationModule<Inventory>;
    const withCreate = {
      create: () => ({ reserve: async () => {} }),
    } satisfies ImplementationModule<Inventory>;
    const withAsyncCreate = {
      create: async ({ env }: CreateArgs) => {
        const url = env.INVENTORY_URL;
        return { reserve: async () => void url };
      },
    } satisfies ImplementationModule<Inventory>;
    const byTenant = {
      create: ({ env, tenant }: CreateArgs) => {
        const key = env[`INVENTORY_KEY_${tenant.toUpperCase()}`];
        return { reserve: async () => void key };
      },
    } satisfies ImplementationModule<Inventory>;
    void [withDefault, withCreate, withAsyncCreate, byTenant];
  });
});

describe("rejections", () => {
  it("give reject the codes the command declares, returning the error to return or throw", () => {
    expectTypeOf<PayOrder.HandlerArgs["reject"]>().toEqualTypeOf<RejectFunction<"NotPlaced">>();
    expectTypeOf<PayOrder.HandlerArgs["reject"]>().parameter(0).toEqualTypeOf<"NotPlaced">();
    expectTypeOf<PayOrder.HandlerArgs["reject"]>().returns.toEqualTypeOf<
      DomainError<"NotPlaced">
    >();
    expectTypeOf<DomainError<"NotPlaced">["rejected"]>().toEqualTypeOf<"NotPlaced">();
    expectTypeOf<PlaceOrder.HandlerArgs["reject"]>().toEqualTypeOf<
      RejectFunction<"AlreadyPlaced">
    >();
    expectTypeOf<
      RejectionCodeOf<typeof import("./fixtures/order-app/app/domain/order/commands/pay-order.ts")>
    >().toEqualTypeOf<"NotPlaced">();
  });

  it("give reject only to a command that declares rejections", () => {
    expectTypeOf<CancelOrder.HandlerArgs>().not.toHaveProperty("reject");
    expectTypeOf<RegisterCustomer.HandlerArgs>().not.toHaveProperty("reject");
    expectTypeOf<
      RejectionCodeOf<
        typeof import("./fixtures/order-app/app/domain/order/commands/cancel-order.ts")
      >
    >().toBeNever();
  });

  it("give rejections the command and the state the handler saw", () => {
    expectTypeOf<PayOrder.RejectionsArgs["state"]>().toEqualTypeOf<PayOrder.HandlerArgs["state"]>();
    expectTypeOf<PayOrder.RejectionsArgs["command"]>().toEqualTypeOf<
      PayOrder.HandlerArgs["command"]
    >();
    expectTypeOf<PayOrder.RejectionsArgs>().not.toHaveProperty("events");
  });
});

describe("idempotency keys", () => {
  it("reach every handler that can call the outside world", () => {
    expectTypeOf<PlaceOrder.HandlerArgs["idempotencyKey"]>().toEqualTypeOf<string>();
    expectTypeOf<PayOrder.HandlerArgs["idempotencyKey"]>().toEqualTypeOf<string>();
    expectTypeOf<SendReceipt.HandlerArgs["idempotencyKey"]>().toEqualTypeOf<string>();
    expectTypeOf<NotifyOnOrderPlaced.HandlerArgs["idempotencyKey"]>().toEqualTypeOf<string>();
    expectTypeOf<OnOrderPaid.HandlerArgs["idempotencyKey"]>().toEqualTypeOf<string>();
    expectTypeOf<AtTimeout.DeadlineArgs["idempotencyKey"]>().toEqualTypeOf<string>();
    expectTypeOf<AtNextReminder.DeadlineArgs["idempotencyKey"]>().toEqualTypeOf<string>();
    expectTypeOf<SendReceipt.HandlerArgs["signal"]>().toEqualTypeOf<AbortSignal>();
    expectTypeOf<NotifyOnOrderPlaced.HandlerArgs["signal"]>().toEqualTypeOf<AbortSignal>();
    expectTypeOf<OnOrderPaid.HandlerArgs["signal"]>().toEqualTypeOf<AbortSignal>();
    expectTypeOf<AtTimeout.DeadlineArgs["signal"]>().toEqualTypeOf<AbortSignal>();
    expectTypeOf<AtNextReminder.DeadlineArgs["signal"]>().toEqualTypeOf<AbortSignal>();
    expectTypeOf<PlaceOrder.HandlerArgs["signal"]>().toEqualTypeOf<AbortSignal>();
    expectTypeOf<PayOrder.HandlerArgs["signal"]>().toEqualTypeOf<AbortSignal>();
  });

  it("lets policies and processes forget a person with their run, and no command handler", () => {
    expectTypeOf<ReactionForgetFunction>().toEqualTypeOf<
      (personId: string, options?: ForgetOptions) => Promise<void>
    >();
    expectTypeOf<SendReceipt.HandlerArgs["forget"]>().toEqualTypeOf<ReactionForgetFunction>();
    expectTypeOf<
      NotifyOnOrderPlaced.HandlerArgs["forget"]
    >().toEqualTypeOf<ReactionForgetFunction>();
    expectTypeOf<
      AuditOnPersonalDataForgotten.HandlerArgs["forget"]
    >().toEqualTypeOf<ReactionForgetFunction>();
    expectTypeOf<OnOrderPaid.HandlerArgs["forget"]>().toEqualTypeOf<ReactionForgetFunction>();
    expectTypeOf<AtTimeout.DeadlineArgs["forget"]>().toEqualTypeOf<ReactionForgetFunction>();
    expectTypeOf<AtNextReminder.DeadlineArgs["forget"]>().toEqualTypeOf<ReactionForgetFunction>();
    expectTypeOf<PlaceOrder.HandlerArgs>().not.toHaveProperty("forget");
    expectTypeOf<PayOrder.HandlerArgs>().not.toHaveProperty("forget");
  });

  it("derive one per effect from the key a handler receives", () => {
    expectTypeOf(idempotencyKeyFor).toEqualTypeOf<
      (idempotencyKey: string, effect: string) => string
    >();
    expectTypeOf(idempotencyKeyFor)
      .parameter(0)
      .toEqualTypeOf<SendReceipt.HandlerArgs["idempotencyKey"]>();
  });
});

describe("policies", () => {
  it("receive the stored event of the file name and the full commands facade", () => {
    expectTypeOf<SendReceipt.HandlerArgs["event"]>().toEqualTypeOf<
      StoredEvent<"OrderPaid", { method: "card" | "transfer"; reference: string }>
    >();
    expectTypeOf<SendReceipt.HandlerArgs["commands"]>().toHaveProperty("payOrder");
    expectTypeOf<SendReceipt.HandlerArgs["commands"]>().toHaveProperty("registerCustomer");
  });

  it("read the event's cause, and the command that wrote it when one did", () => {
    type Metadata = SendReceipt.HandlerArgs["event"]["metadata"];
    expectTypeOf<Metadata["causationId"]>().toEqualTypeOf<string>();
    expectTypeOf<Metadata["commandId"]>().toEqualTypeOf<string | undefined>();
  });

  it("read who acted on the event, when anyone was named", () => {
    type Metadata = SendReceipt.HandlerArgs["event"]["metadata"];
    expectTypeOf<Metadata["actor"]>().toEqualTypeOf<string | undefined>();
    expectTypeOf<CausationContext["actor"]>().toEqualTypeOf<string | undefined>();
  });

  it("get each command's decision, typed like app.commands but without a position", () => {
    const payment = { orderId: "o-1", method: "card", reference: "r-1" } as const;
    expectTypeOf<ReturnType<SendReceipt.HandlerArgs["commands"]["payOrder"]>>().toEqualTypeOf<
      Promise<ReactionDispatchResult<"NotPlaced">>
    >();
    expectTypeOf<Parameters<SendReceipt.HandlerArgs["commands"]["payOrder"]>>().toEqualTypeOf<
      Parameters<Commands["payOrder"]>
    >();
    expectTypeOf<ReturnType<OnOrderPaid.HandlerArgs["commands"]["payOrder"]>>().toEqualTypeOf<
      Promise<ReactionDispatchResult<"NotPlaced">>
    >();
    expectTypeOf<ReturnType<AtNextReminder.DeadlineArgs["commands"]["payOrder"]>>().toEqualTypeOf<
      Promise<ReactionDispatchResult<"NotPlaced">>
    >();
    expectTypeOf<DecidedDispatch>().toEqualTypeOf<{
      readonly rejected: false;
      readonly scheduled: false;
      readonly aggregateType: string;
      readonly aggregateId: string;
      readonly version: number;
      readonly eventIds: readonly string[];
      readonly eventTypes: readonly string[];
    }>();
    expectTypeOf<DecidedDispatch>().not.toHaveProperty("position");
    expectTypeOf<StoredDispatch>().toHaveProperty("position");
    expectTypeOf(reactionCommands.payOrder(payment)).resolves.toEqualTypeOf<
      DecidedDispatch | RejectedDispatch<"NotPlaced">
    >();
    expectTypeOf(reactionCommands.payOrder(payment, { delay: "1h" })).resolves.toEqualTypeOf<
      ScheduledDispatch & { readonly rejected: false }
    >();
    expectTypeOf(reactionCommands.payOrder(payment, options)).resolves.toEqualTypeOf<
      ReactionDispatchResult<"NotPlaced">
    >();
    expectTypeOf(
      reactionCommands.cancelOrder({ orderId: "o-1", reason: "r" }),
    ).resolves.toEqualTypeOf<DecidedDispatch>();
  });

  it("get a rejection as a value, with the codes the command declares", () => {
    type Paid = Awaited<ReturnType<SendReceipt.HandlerArgs["commands"]["payOrder"]>>;
    expectTypeOf<Paid["rejected"]>().toEqualTypeOf<false | "NotPlaced">();
    expectTypeOf<Extract<Paid, { rejected: "NotPlaced" }>>().toEqualTypeOf<{
      readonly rejected: "NotPlaced";
      readonly message: string;
      readonly aggregateType: string;
      readonly aggregateId: string;
    }>();
    expectTypeOf<Extract<Paid, { rejected: "NotPlaced" }>>().not.toHaveProperty("eventIds");
    expectTypeOf<Extract<Paid, { scheduled: true }>>().branded.toEqualTypeOf<{
      readonly rejected: false;
      readonly scheduled: true;
      readonly aggregateType: string;
      readonly aggregateId: string;
      readonly executeAt: string;
    }>();
  });

  it("get rejected: false only from a command without rejections", () => {
    type Cancelled = Awaited<ReturnType<SendReceipt.HandlerArgs["commands"]["cancelOrder"]>>;
    expectTypeOf<Cancelled["rejected"]>().toEqualTypeOf<false>();
  });
});

describe("personal data", () => {
  type CustomerRegisteredModule =
    typeof import("./fixtures/order-app/app/domain/customer/customer-registered.ts");
  type OrderPlacedModule = typeof import("./fixtures/order-app/app/domain/order/order-placed.ts");
  type OrderPaidModule = typeof import("./fixtures/order-app/app/domain/order/order-paid.ts");

  it("gives an event's and a command's payload the marks, and a query's none", () => {
    expectTypeOf<CustomerRegistered.PayloadArgs>().toEqualTypeOf<EventPayloadArgs>();
    expectTypeOf<EventPayloadArgs["personal"]>().toEqualTypeOf<PersonalFunction>();
    expectTypeOf<EventPayloadArgs["person"]>().toEqualTypeOf<PersonFunction>();
    expectTypeOf<RegisterCustomer.PayloadArgs>().toEqualTypeOf<CommandPayloadArgs>();
    expectTypeOf<CommandPayloadArgs["personal"]>().toEqualTypeOf<CommandPersonalFunction>();
    expectTypeOf<CommandPayloadArgs["person"]>().toEqualTypeOf<PersonFunction>();
    expectTypeOf<GetOrder.PayloadArgs>().toEqualTypeOf<PayloadArgs>();
    expectTypeOf<PayloadArgs>().not.toHaveProperty("personal");
  });

  it("hands a command's handler its personal fields as its schema gives them, never null", () => {
    type RegisterCustomerModule =
      typeof import("./fixtures/order-app/app/domain/customer/commands/register-customer.ts");
    expectTypeOf<RegisterCustomer.HandlerArgs["command"]["payload"]>().toEqualTypeOf<{
      customerId: string;
      email: string;
    }>();
    expectTypeOf<PayloadInputOf<RegisterCustomerModule>>().toEqualTypeOf<{
      customerId: string;
      email: string;
    }>();
  });

  it("writes a personal field as its schema takes it and reads it as that or null", () => {
    expectTypeOf<RegisterCustomer.HandlerArgs["events"]["customerRegistered"]>()
      .parameter(0)
      .toEqualTypeOf<{ email: string }>();
    expectTypeOf<CustomerRegistered.EvolveArgs["event"]["payload"]["email"]>().toEqualTypeOf<
      string | null
    >();
    expectTypeOf<ProjectCustomerRegistered.Args["event"]["payload"]["email"]>().toEqualTypeOf<
      string | null
    >();
    expectTypeOf<PlaceOrder.HandlerArgs["events"]["orderPlaced"]>().parameter(0).toMatchTypeOf<{
      customerId: string;
      note?: string | undefined;
    }>();
    expectTypeOf<OrderPlaced.EvolveArgs["event"]["payload"]["note"]>().toEqualTypeOf<
      string | null | undefined
    >();
  });

  it("leaves the person field's type as it is", () => {
    expectTypeOf<
      OrderPlaced.EvolveArgs["event"]["payload"]["customerId"]
    >().toEqualTypeOf<string>();
    expectTypeOf<PlaceOrder.HandlerArgs["events"]["orderPlaced"]>()
      .parameter(0)
      .toHaveProperty("customerId")
      .toEqualTypeOf<string>();
  });

  it("tells the modules with personal fields apart, wrapped or not", () => {
    expectTypeOf<HasPersonalFields<CustomerRegisteredModule>>().toEqualTypeOf<true>();
    expectTypeOf<HasPersonalFields<OrderPlacedModule>>().toEqualTypeOf<true>();
    expectTypeOf<HasPersonalFields<OrderPaidModule>>().toEqualTypeOf<false>();
    expectTypeOf<HasPersonalFields<OrderPaidModule | OrderPlacedModule>>().toEqualTypeOf<boolean>();
    expectTypeOf<HasPersonalFields<{ evolve: () => object }>>().toEqualTypeOf<false>();
  });

  it("marks read-model fields without changing their rows, a person field being a string", () => {
    expectTypeOf(fieldBuilder.string().person()).toEqualTypeOf<
      Field<string, false, "person", "string">
    >();
    expectTypeOf(fieldBuilder.string().optional().personal()).toEqualTypeOf<
      Field<string, true, "personal", "string">
    >();
    expectTypeOf(fieldBuilder.json<{ street: string }>().personal().index()).toEqualTypeOf<
      Field<{ street: string }, false, "personal", "json", true>
    >();
    expectTypeOf(fieldBuilder.string().unique().personal()).toEqualTypeOf<
      Field<string, false, "personal", "string", true>
    >();
    expectTypeOf(fieldBuilder.number().personal({ clear: true })).toEqualTypeOf<
      Field<number, false, "personal", "number", false, true>
    >();
    expectTypeOf(fieldBuilder.number().personal({ clear: false })).toEqualTypeOf<
      Field<number, false, "personal", "number", false, false>
    >();
    expectTypeOf(fieldBuilder.string().mark).toEqualTypeOf<null>();
    expectTypeOf<CustomerDirectoryRow>().toEqualTypeOf<{
      readonly customerId: string;
      readonly email?: string | null;
      readonly tier?: "regular" | "vip";
      readonly newsletter?: boolean;
    }>();
    const view = {
      fields: ({ f }: FieldsArgs) => ({
        customerId: f.string().primaryKey().person(),
        email: f.string().personal(),
      }),
    };
    expectTypeOf<RowOf<typeof view>>().toEqualTypeOf<{
      readonly customerId: string;
      readonly email: string | null;
    }>();
    expectTypeOf<
      ForgetsPersonalData<"customers", never, true, typeof view>
    >().toEqualTypeOf<true>();
    expectTypeOf<
      ForgetsPersonalData<"customers", CustomerRegisteredModule, false, typeof view>
    >().toEqualTypeOf<true>();
    const clearView = {
      fields: ({ f }: FieldsArgs) => ({
        customerId: f.string().primaryKey().person(),
        email: f.string().personal(),
        joined: f.date().personal({ clear: true }),
      }),
    };
    expectTypeOf<RowOf<typeof clearView>>().toEqualTypeOf<{
      readonly customerId: string;
      readonly email: string | null;
      readonly joined: Date;
    }>();
    expectTypeOf<
      ForgetsPersonalData<"customers", never, true, typeof clearView>
    >().toEqualTypeOf<true>();
    expectTypeOf<
      ForgetsPersonalData<"customers", never, false, typeof clearView>
    >().toEqualTypeOf<"Read model customers keeps fields marked .personal({ clear: true }), so it needs a projection of PersonalDataForgotten, such as projections/bounda/personal-data-forgotten.ts">();
    const unidentified = {
      fields: ({ f }: FieldsArgs) => ({
        id: f.string().primaryKey(),
        email: f.string().personal(),
      }),
    };
    expectTypeOf<
      ForgetsPersonalData<"customers", never, true, typeof unidentified>
    >().toEqualTypeOf<"Read model customers has fields marked .personal(), so it needs a field marked .person(): the id of the person they belong to">();
    const twoPersons = {
      fields: ({ f }: FieldsArgs) => ({
        id: f.string().primaryKey().person(),
        customerId: f.string().person(),
      }),
    };
    expectTypeOf<
      ForgetsPersonalData<"customers", never, true, typeof twoPersons>
    >().toEqualTypeOf<"Read model customers marks more than one field with .person(); keep the one that names whose the row is">();
    // A person field alone holds an id, which needs no forgetting.
    const idOnly = { fields: ({ f }: FieldsArgs) => ({ id: f.string().primaryKey().person() }) };
    expectTypeOf<
      ForgetsPersonalData<"customers", never, false, typeof idOnly>
    >().toEqualTypeOf<true>();
  });

  it("types the access log's hook and the records it receives", () => {
    expectTypeOf<Registry["audit"]>().toEqualTypeOf<typeof audit>();
    expectTypeOf<typeof audit.onPersonalDataAccess>().toEqualTypeOf<OnPersonalDataAccess>();
    expectTypeOf<Audit.OnPersonalDataAccess>().toEqualTypeOf<OnPersonalDataAccess>();
    expectTypeOf<Audit.OnHostRejection>().toEqualTypeOf<OnHostRejection>();
    expectTypeOf<OnPersonalDataAccessArgs["access"]>().toEqualTypeOf<PersonalDataAccess>();
    expectTypeOf<OnPersonalDataAccessArgs["tenant"]>().toEqualTypeOf<string>();
    expectTypeOf<OnPersonalDataAccessArgs["logger"]>().toEqualTypeOf<Logger>();
    expectTypeOf<typeof audit.onHostRejection>().toEqualTypeOf<OnHostRejection>();
    expectTypeOf<OnHostRejectionArgs["rejection"]>().toEqualTypeOf<HostRejection>();
    expectTypeOf<OnHostRejectionArgs["logger"]>().toEqualTypeOf<Logger>();
    expectTypeOf<HostRejection>().toEqualTypeOf<{
      readonly at: string;
      readonly tenant: string | null;
      readonly reason: HostRejectionReason;
      readonly target: string | null;
      readonly actor: string | null;
    }>();
    expectTypeOf<HostRejectionReason>().toEqualTypeOf<
      | "no-route"
      | "method-not-allowed"
      | "payload-too-large"
      | "invalid-json"
      | "tenant-unresolved"
      | "actor-unresolved"
      | "actor-invalid"
      | "unknown-command"
      | "unknown-query"
      | "tenant-forgotten"
      | "tenant-frozen"
    >();
    expectTypeOf<AuditModule>().toHaveProperty("onHostRejection");
    expectTypeOf<RecordHostRejection>().returns.toEqualTypeOf<Promise<void>>();
    expectTypeOf<HostLogOfArgs["registry"]>().toEqualTypeOf<AnyRegistry | undefined>();
    // A generated registry without bounda.audit.ts is a registry like any other: all compile.
    const withoutAudit = {} as typeof inferredRegistry;
    const logger = {} as Logger;
    expectTypeOf(() => hostLogOf({ registry: withoutAudit, env: {}, logger })).toBeFunction();
    expectTypeOf(() =>
      removeStaleTenantKeys({
        registry: withoutAudit,
        config: {} as ProjectConfig,
        env: {},
        logger,
      }),
    ).toBeFunction();
    expectTypeOf(() => forgetLedgerPruneLogOf({ registry: withoutAudit, logger })).toBeFunction();
    expectTypeOf<PersonalDataAccess["operation"]>().toEqualTypeOf<
      | "query"
      | "command"
      | "policy"
      | "process"
      | "scheduledCommand"
      | "exportPersonalData"
      | "exportTenant"
      | "deadLetters.list"
      | "deadLetters.get"
      | "deadLetters.retry"
      | "deadLetters.discard"
      | "captureReproduction"
      | "subscriberFailures.list"
      | "subscriberFailures.get"
      | "disclosure"
      | "recipientNotice"
      | "recipientsOf"
      | "forget"
      | "restrict"
      | "unrestrict"
      | "redact"
      | "forgetTenant"
      | "forgetAgain"
      | "applyAgain"
      | "reconciliation"
      | "removeStaleTenantKeys"
      | "removeKeyCopies"
      | "pruneForgetLedger"
      | "expireForgetLedger"
      | "purgeDeadLetters"
      | "purgeSubscriberFailures"
      | "retireTenantKeys"
      | "acceptPersonalDataChanges"
      | "reseal"
      | "clearForgetLedger"
    >();
    expectTypeOf<PersonalDataAccess["actor"]>().toEqualTypeOf<string | null>();
    expectTypeOf<PersonalDataAccess["persons"]>().toEqualTypeOf<readonly string[]>();
    expectTypeOf<PersonalDataAccess["personCount"]>().toEqualTypeOf<number>();
    expectTypeOf<PersonalDataAccess["at"]>().toEqualTypeOf<string>();
    expectTypeOf<PersonalDataAccess["restricted"]>().toEqualTypeOf<RestrictedAccess | null>();
    expectTypeOf<PersonalDataAccess["errorName"]>().toEqualTypeOf<string | null>();
    expectTypeOf<PersonalDataAccess["errorCode"]>().toEqualTypeOf<string | null>();
    expectTypeOf<RestrictedAccess>().toEqualTypeOf<{
      readonly basis: RestrictionBasis;
      readonly persons: readonly string[];
      readonly personCount: number;
    }>();
    expectTypeOf<RestrictedProcessingAccess["restricted"]>().toEqualTypeOf<RestrictedAccess>();
    expectTypeOf<RestrictedProcessingAccess["detail"]>().toEqualTypeOf<{
      readonly handler: string;
    }>();
    expectTypeOf<RestrictedProcessingAccess>().toExtend<PersonalDataAccess>();
    expectTypeOf<Extract<PersonalDataAccess, { operation: "query" }>["detail"]>().toEqualTypeOf<{
      readonly query: string;
      readonly readModel: string;
    }>();
    expectTypeOf<DeadLetter["resolvedAt"]>().toEqualTypeOf<string | undefined>();
    expectTypeOf<DeadLetter["statePerson"]>().toEqualTypeOf<string | undefined>();
    expectTypeOf<DeadLetter["readPersons"]>().toEqualTypeOf<readonly string[] | undefined>();
    expectTypeOf<DeadLetterAccess["operation"]>().toEqualTypeOf<
      "deadLetters.get" | "deadLetters.retry" | "deadLetters.discard" | "captureReproduction"
    >();
    expectTypeOf<DeadLetterAccess["detail"]>().toEqualTypeOf<{ readonly letter: string }>();
    expectTypeOf<
      Extract<PersonalDataAccess, { operation: "deadLetters.list" }>["detail"]
    >().toEqualTypeOf<{ readonly letters: number }>();
    expectTypeOf<
      Extract<PersonalDataAccess, { operation: "subscriberFailures.list" }>["detail"]
    >().toEqualTypeOf<{ readonly failures: number }>();
    expectTypeOf<
      Extract<PersonalDataAccess, { operation: "subscriberFailures.get" }>["detail"]
    >().toEqualTypeOf<{ readonly subscriber: string }>();
    expectTypeOf<
      Extract<PersonalDataAccess, { operation: "exportPersonalData" }>["detail"]
    >().toEqualTypeOf<{
      readonly exportId: string;
      readonly redactions: number;
      readonly events: number;
      readonly scheduledCommands: number;
      readonly deadLetters: number;
      readonly subscriberFailures: number;
      readonly answers: number;
      readonly readModelRows: number;
      readonly recipients: number;
      readonly withheld: number;
      readonly includeWithheld: boolean;
      readonly laws: readonly PrivacyLaw[];
    }>();
    expectTypeOf<
      Extract<PersonalDataAccess, { operation: "disclosure" }>["detail"]
    >().toEqualTypeOf<{
      readonly recipient: string;
      readonly handler: string;
      readonly categories: readonly string[];
    }>();
    expectTypeOf<
      Extract<PersonalDataAccess, { operation: "recipientNotice" }>["detail"]
    >().toEqualTypeOf<{
      readonly recipient: string;
      readonly event: string;
      readonly eventId: string;
      readonly categories: readonly string[];
      readonly superseded: boolean;
    }>();
    expectTypeOf<
      Extract<PersonalDataAccess, { operation: "recipientsOf" }>["detail"]
    >().toEqualTypeOf<{ readonly recipients: number } | null>();
    expectTypeOf<PersonalDataAccess["outcome"]>().toEqualTypeOf<ExportOutcome>();
    expectTypeOf<
      Extract<
        PersonalDataAccess,
        {
          operation:
            | "query"
            | "recipientsOf"
            | "deadLetters.list"
            | "deadLetters.get"
            | "deadLetters.retry"
            | "deadLetters.discard"
            | "captureReproduction"
            | "subscriberFailures.list"
            | "subscriberFailures.get";
        }
      >["outcome"]
    >().toEqualTypeOf<CallOutcome>();
    expectTypeOf<
      Extract<
        PersonalDataAccess,
        {
          operation:
            | "disclosure"
            | "recipientNotice"
            | "command"
            | "policy"
            | "process"
            | "scheduledCommand";
        }
      >["outcome"]
    >().toEqualTypeOf<AccessOutcome>();
    expectTypeOf<
      Extract<
        PersonalDataAccess,
        {
          operation:
            | "forget"
            | "restrict"
            | "unrestrict"
            | "redact"
            | "forgetTenant"
            | "forgetAgain"
            | "applyAgain"
            | "removeStaleTenantKeys"
            | "removeKeyCopies";
        }
      >["outcome"]
    >().toEqualTypeOf<CallOutcome>();
    expectTypeOf<ReconciliationAccess["outcome"]>().toEqualTypeOf<AccessOutcome>();
    expectTypeOf<ForgetAccess["detail"]>().toEqualTypeOf<{
      readonly eventId: string;
      readonly reason: PersonalDataForgottenReason;
      readonly whole: boolean;
      readonly categories: readonly string[];
      readonly retained: readonly string[];
      readonly expired: readonly string[];
      readonly cancelledCommands: number;
      readonly removedDeadLetters: number;
      readonly recipients: number;
      readonly handler: string | null;
    } | null>();
    expectTypeOf<RestrictAccess["detail"]>().toEqualTypeOf<{
      readonly eventId: string | null;
      readonly ground: RestrictionGround;
      readonly categories: readonly string[] | null;
    } | null>();
    expectTypeOf<UnrestrictAccess["detail"]>().toEqualTypeOf<{
      readonly event: "ProcessingRestrictionLifted" | "ProcessingRestrictionLiftAnnounced" | null;
      readonly eventId: string | null;
      readonly ground: RestrictionGround | null;
      readonly categories: readonly string[] | null;
    } | null>();
    expectTypeOf<RedactAccess["detail"]>().toEqualTypeOf<{
      readonly eventId: string | null;
      readonly events: number;
      readonly fields: number;
      readonly categories: readonly string[];
      readonly cancelledCommands: number;
      readonly removedDeadLetters: number;
      readonly recipients: number;
    } | null>();
    expectTypeOf<ForgetLedgerPruneAccess["detail"]>().toEqualTypeOf<{
      readonly before: string;
      readonly entries: number;
      readonly named: boolean;
      readonly former: boolean;
    } | null>();
    expectTypeOf<ForgetLedgerPruneAccess["outcome"]>().toEqualTypeOf<CallOutcome>();
    expectTypeOf<ForgetLedgerExpiryAccess["detail"]>().toEqualTypeOf<{
      readonly entries: number;
      readonly expiresFrom: string | null;
      readonly expiresUntil: string | null;
    } | null>();
    expectTypeOf<ForgetLedgerExpiryAccess["outcome"]>().toEqualTypeOf<CallOutcome>();
    expectTypeOf<DeadLettersPurgeAccess["detail"]>().toEqualTypeOf<{
      readonly letters: number;
    }>();
    expectTypeOf<DeadLettersPurgeAccess["outcome"]>().toEqualTypeOf<AccessOutcome>();
    expectTypeOf<SubscriberFailuresPurgeAccess["detail"]>().toEqualTypeOf<{
      readonly failures: number;
    }>();
    expectTypeOf<RetireTenantKeysAccess["detail"]>().toEqualTypeOf<{
      readonly versions: number;
      readonly files: number;
    } | null>();
    expectTypeOf<RetireTenantKeysAccess["outcome"]>().toEqualTypeOf<CallOutcome>();
    expectTypeOf<AcceptPersonalDataChangesAccess["detail"]>().toEqualTypeOf<{
      readonly categories: readonly string[];
    } | null>();
    expectTypeOf<AcceptPersonalDataChangesAccess["outcome"]>().toEqualTypeOf<CallOutcome>();
    expectTypeOf<ResealAccess["detail"]>().toEqualTypeOf<{
      readonly personKeys: number;
      readonly databaseKeys: number;
    }>();
    expectTypeOf<ResealAccess["outcome"]>().toEqualTypeOf<AccessOutcome>();
    expectTypeOf<ForgetTenantAccess["detail"]>().toEqualTypeOf<{
      readonly eventId: string;
      readonly takenOver: boolean;
      readonly keyCopies: {
        readonly removed: number;
        readonly refused: number;
        readonly unreached: number;
      };
    } | null>();
    expectTypeOf<ForgetAgainAccess["detail"]>().toEqualTypeOf<{
      readonly entries: number;
      readonly forgotten: number;
    }>();
    expectTypeOf<AppliedAgainCounts>().toEqualTypeOf<{
      readonly forgettings: number;
      readonly restrictions: number;
      readonly redactions: number;
      readonly disclosures: number;
    }>();
    expectTypeOf<ApplyAgainAccess["detail"]>().toEqualTypeOf<
      AppliedAgainCounts & {
        readonly entries: number;
        readonly held: number;
        readonly reconciled: number;
        readonly inapplicable: number;
      }
    >();
    expectTypeOf<ReconciliationAccess["detail"]>().toEqualTypeOf<
      AppliedAgainCounts & { readonly intended: number }
    >();
    expectTypeOf<TenantKeyCopyAccess["operation"]>().toEqualTypeOf<
      "removeStaleTenantKeys" | "removeKeyCopies"
    >();
    expectTypeOf<TenantKeyCopyAccess["detail"]>().toEqualTypeOf<{
      readonly namedBy: string | null;
      readonly former: boolean | null;
      readonly despiteLostKeys: boolean;
      readonly despiteForgetting: boolean;
      readonly moved: boolean | null;
      readonly named: "forgotten" | "anew" | "holds" | "differs" | null;
      readonly lost: { readonly versions: number; readonly files: number } | null;
      readonly retired: { readonly versions: number; readonly files: number } | null;
    }>();
    expectTypeOf<ForgetLedgerClearAccess["operation"]>().toEqualTypeOf<"clearForgetLedger">();
    expectTypeOf<ForgetLedgerClearAccess["detail"]>().toEqualTypeOf<{
      readonly namedBy: string;
      readonly former: boolean;
    } | null>();
    expectTypeOf<ForgetLedgerClearAccess["outcome"]>().toEqualTypeOf<"ok" | "failed">();
    expectTypeOf<RemoveStaleTenantKeysArgs["registry"]>().toEqualTypeOf<AnyRegistry | undefined>();

    expectTypeOf<RemoveStaleTenantKeysArgs["logger"]>().toEqualTypeOf<Logger>();
    expectTypeOf<RemoveStaleTenantKeysArgs["actor"]>().toEqualTypeOf<string | undefined>();
    expectTypeOf<AccessOutcome>().toEqualTypeOf<"ok" | "failed">();
    expectTypeOf<CallOutcome>().toEqualTypeOf<"ok" | "failed" | "refused">();
    expectTypeOf<ExportOutcome>().toEqualTypeOf<
      "started" | "ok" | "failed" | "refused" | "cancelled"
    >();
    expectTypeOf<
      Extract<PersonalDataAccess, { operation: "query" }>["unattributed"]
    >().toEqualTypeOf<boolean>();
    expectTypeOf(MAX_ACCESS_PERSONS).toEqualTypeOf<number>();
  });

  it("requires a read model projecting personal fields to handle forgetting", () => {
    expectTypeOf<CustomerDirectoryForgetting>().toEqualTypeOf<true>();
    expectTypeOf<OrderSummaryForgetting>().toEqualTypeOf<true>();
    expectTypeOf<ForgetsPersonalData<"x", OrderPaidModule, false>>().toEqualTypeOf<true>();
    expectTypeOf<
      ForgetsPersonalData<"x", OrderPaidModule | OrderPlacedModule, true>
    >().toEqualTypeOf<true>();
    expectTypeOf<
      ForgetsPersonalData<"orderSummary", OrderPaidModule | OrderPlacedModule, false>
    >().toEqualTypeOf<"Read model orderSummary projects personal data, so it needs fields marked .personal() or a projection of PersonalDataForgotten, such as projections/bounda/personal-data-forgotten.ts">();
  });

  it("types the runtime's event for the projections and policies that handle it", () => {
    expectTypeOf<ProjectForgotten.Args["event"]>().toEqualTypeOf<PersonalDataForgottenEvent>();
    expectTypeOf<
      ProjectForgotten.Args["event"]["payload"]
    >().toEqualTypeOf<PersonalDataForgottenPayload>();
    expectTypeOf<ProjectForgotten.Args["event"]["type"]>().toEqualTypeOf<"PersonalDataForgotten">();
    expectTypeOf<PersonalDataForgottenPayload>().toEqualTypeOf<{
      readonly personId: string;
      readonly reason: PersonalDataForgottenReason;
      readonly whole: boolean;
      readonly categories: readonly (PersonalCategoryName | RetiredPersonalCategoryName)[];
      readonly retained: readonly (PersonalCategoryName | RetiredPersonalCategoryName)[];
      readonly expired: readonly (PersonalCategoryName | RetiredPersonalCategoryName)[];
      readonly fingerprints?: readonly string[];
      readonly cancelledCommands: readonly CancelledCommand[];
      readonly removedDeadLetters: readonly RemovedDeadLetter[];
      readonly recipients?: readonly NotifiedRecipient[];
    }>();
    expectTypeOf<NotifiedRecipient>().toEqualTypeOf<{
      readonly port: string;
      readonly implementation: string;
      readonly categories: readonly (PersonalCategoryName | RetiredPersonalCategoryName)[];
      readonly retained: readonly (PersonalCategoryName | RetiredPersonalCategoryName)[];
      readonly presumed: boolean;
    }>();
    // A retired category is marked and decided on by nothing, and named where what was marked in
    // it before is forgotten, restricted, lifted or told.
    expectTypeOf<PersonalCategoryName>().toEqualTypeOf<
      "default" | "delivery" | "invoices" | "dietary"
    >();
    expectTypeOf<RetiredPersonalCategoryName>().toEqualTypeOf<"loyalty">();
    expectTypeOf<
      RetiredPersonalCategoriesOf<typeof import("./fixtures/order-app/bounda.personal-data.ts")>
    >().toEqualTypeOf<"loyalty">();
    expectTypeOf<NonNullable<ForgetOptions["categories"]>[number]>().toEqualTypeOf<
      "default" | "delivery" | "invoices" | "dietary" | "loyalty"
    >();
    expectTypeOf<NonNullable<UnrestrictOptions["categories"]>[number]>().toEqualTypeOf<
      PersonalCategoryName | "loyalty"
    >();
    expectTypeOf<
      NonNullable<
        Exclude<RestrictOptions, { readonly ground: "objection-pending" }>["categories"]
      >[number]
    >().toEqualTypeOf<PersonalCategoryName | "loyalty">();
    expectTypeOf<PersonalDataForgottenReason>().toEqualTypeOf<
      "requested" | "objection" | "retention"
    >();
    expectTypeOf(PERSONAL_DATA_FORGOTTEN_REASONS).toEqualTypeOf<
      readonly PersonalDataForgottenReason[]
    >();
    expectTypeOf(forgottenReasonOf).toEqualTypeOf<
      (stored: unknown) => PersonalDataForgottenReason
    >();
    expectTypeOf<
      AuditOnPersonalDataForgotten.HandlerArgs["event"]["payload"]["reason"]
    >().toEqualTypeOf<"requested" | "objection" | "retention">();
    expectTypeOf<CancelledCommand>().toEqualTypeOf<{
      readonly commandId: string;
      readonly type: string;
    }>();
    expectTypeOf<RemovedDeadLetter>().toEqualTypeOf<{
      readonly id: string;
      readonly commandType: string;
    }>();
    expectTypeOf<ProjectForgotten.Args["table"]>().toEqualTypeOf<Table<OrderSummaryRow>>();
    expectTypeOf<
      AuditOnPersonalDataForgotten.HandlerArgs["event"]
    >().toEqualTypeOf<PersonalDataForgottenEvent>();
    expectTypeOf<AuditOnPersonalDataForgotten.HandlerArgs["auditLog"]>().toHaveProperty("record");
  });

  it("reports where sealing what was written before the personal data marks stands", () => {
    expectTypeOf<
      Awaited<ReturnType<BoundaClient["getLag"]>>["personalDataBackfill"]
    >().toEqualTypeOf<PersonalDataBackfillLag | null | UnreadableStatus>();
    expectTypeOf<PersonalDataBackfillLag>().toEqualTypeOf<{
      readonly position: number;
      readonly caughtUp: boolean;
    }>();
  });

  it("names the categories bounda.personal-data.ts declares, and checks the declaration", () => {
    expectTypeOf<PersonalCategory>().toEqualTypeOf<"delivery" | "invoices" | "dietary">();
    expectTypeOf<PersonalDataDeclaration>().toEqualTypeOf<true>();
    expectTypeOf<PersonalData.Laws>().toEqualTypeOf<PersonalDataLaws>();
    expectTypeOf<PersonalDataLaws["length"]>().toEqualTypeOf<1 | 2 | 3 | 4 | 5>();
    expectTypeOf<["ccpa", "lgpd", "fadp", "gdpr", "uk-gdpr"]>().toExtend<PersonalDataLaws>();
    expectTypeOf<["gdpr", "lgpd", "gdpr"]>().not.toExtend<PersonalDataLaws>();
    expectTypeOf<Extract<PersonalDataLaws, { readonly length: 1 | 2 }>>().toEqualTypeOf<
      | readonly ["gdpr"]
      | readonly ["uk-gdpr"]
      | readonly ["gdpr", "uk-gdpr"]
      | readonly ["uk-gdpr", "gdpr"]
      | readonly ["fadp"]
      | readonly ["gdpr", "fadp"]
      | readonly ["fadp", "gdpr"]
      | readonly ["uk-gdpr", "fadp"]
      | readonly ["fadp", "uk-gdpr"]
      | readonly ["lgpd"]
      | readonly ["gdpr", "lgpd"]
      | readonly ["lgpd", "gdpr"]
      | readonly ["uk-gdpr", "lgpd"]
      | readonly ["lgpd", "uk-gdpr"]
      | readonly ["fadp", "lgpd"]
      | readonly ["lgpd", "fadp"]
      | readonly ["ccpa"]
      | readonly ["gdpr", "ccpa"]
      | readonly ["ccpa", "gdpr"]
      | readonly ["uk-gdpr", "ccpa"]
      | readonly ["ccpa", "uk-gdpr"]
      | readonly ["fadp", "ccpa"]
      | readonly ["ccpa", "fadp"]
      | readonly ["lgpd", "ccpa"]
      | readonly ["ccpa", "lgpd"]
    >();
    expectTypeOf<PrivacyLaw>().toEqualTypeOf<"gdpr" | "uk-gdpr" | "fadp" | "lgpd" | "ccpa">();
    expectTypeOf(PRIVACY_LAWS).toEqualTypeOf<readonly PrivacyLaw[]>();
    expectTypeOf<
      typeof import("./fixtures/order-app/bounda.personal-data.ts").laws
    >().toEqualTypeOf<["gdpr"]>();
    // By the laws the declaration names. Under the GDPR alone, `PersonalDataCategories` and
    // `AutomatedDecisions` themselves: each value alone, and the form per law is for two laws.
    type Declared = typeof import("./fixtures/order-app/bounda.personal-data.ts");
    type UnderGdpr = { readonly laws: ["gdpr"] };
    expectTypeOf<PersonalData.Categories>().toEqualTypeOf<PersonalDataCategoriesOf<Declared>>();
    expectTypeOf<PersonalData.Categories>().toEqualTypeOf<PersonalDataCategories>();
    expectTypeOf<PersonalData.AutomatedDecisions>().toEqualTypeOf<AutomatedDecisionsOf<Declared>>();
    expectTypeOf<PersonalData.AutomatedDecisions>().toEqualTypeOf<AutomatedDecisions>();
    expectTypeOf<PersonalDataCategoriesOf<UnderGdpr>>().toEqualTypeOf<PersonalDataCategories>();
    expectTypeOf<
      PersonalDataCategoriesOf<{ readonly laws: readonly ["gdpr"] }>
    >().toEqualTypeOf<PersonalDataCategories>();
    expectTypeOf<AutomatedDecisionsOf<UnderGdpr>>().toEqualTypeOf<AutomatedDecisions>();
    // For a module without laws, or with laws whose type does not say which they are, what the
    // GDPR admits: `PersonalDataDeclaration` is what says so.
    expectTypeOf<
      PersonalDataCategoriesOf<{ readonly other: true }>
    >().toEqualTypeOf<PersonalDataCategories>();
    expectTypeOf<
      PersonalDataCategoriesOf<{ readonly laws: PrivacyLaw[] }>
    >().toEqualTypeOf<PersonalDataCategories>();
    expectTypeOf<
      PersonalDataCategoriesOf<{ readonly laws: string[] }>
    >().toEqualTypeOf<PersonalDataCategories>();
    expectTypeOf<
      AutomatedDecisionsOf<{ readonly other: true }>
    >().toEqualTypeOf<AutomatedDecisions>();
    expectTypeOf<
      AutomatedDecisionsOf<{ readonly laws: PrivacyLaw[] }>
    >().toEqualTypeOf<AutomatedDecisions>();
    expectTypeOf<AutomatedDecisionsOf<UnderGdpr, "profile">>().toEqualTypeOf<
      AutomatedDecisions<"profile">
    >();
    // So a hover on the declaration's own types prints what it did before laws.
    type Declarable = Exclude<PersonalData.Categories[string], { readonly holds: undefined }>;
    expectTypeOf<Declarable["basis"]>().toEqualTypeOf<LegalBasis>();
    expectTypeOf<Declarable["special"]>().toEqualTypeOf<SpecialCategoryData | undefined>();
    expectTypeOf<Declarable["criminal"]>().toEqualTypeOf<CriminalOffenceData | undefined>();
    expectTypeOf<Declarable["erasureExemption"]>().toEqualTypeOf<
      DeclaredErasureExemption | undefined
    >();
    expectTypeOf<
      PersonalData.AutomatedDecisions[string]["ground"]
    >().toEqualTypeOf<AutomatedDecisionGround>();
    // The category every value of which is given alone reads as it did before laws.
    expectTypeOf<PersonalDataCategory["basis"]>().toEqualTypeOf<LegalBasis>();
    expectTypeOf((category: PersonalDataCategory): LegalBasis => category.basis).toBeFunction();
    expectTypeOf(
      (category: PersonalDataCategory): SpecialCategoryCondition | undefined =>
        category.special?.condition,
    ).toBeFunction();
    expectTypeOf(
      (decision: AutomatedDecision): AutomatedDecisionGround => decision.ground,
    ).toBeFunction();
    expectTypeOf<PersonalDataCategory["retention"]>().toEqualTypeOf<RetentionInput>();
    expectTypeOf<PersonalDataCategory["purposes"]>().toEqualTypeOf<
      readonly [string, ...string[]]
    >();
    expectTypeOf<PersonalDataCategory["sources"]>().toEqualTypeOf<
      readonly [PersonalDataSource, ...PersonalDataSource[]]
    >();
    expectTypeOf<PersonalDataCategory["holds"][number]>().toEqualTypeOf<PersonalDataKind>();
    expectTypeOf<PersonalDataCategory["special"]>().toEqualTypeOf<
      SpecialCategoryData | undefined
    >();
    expectTypeOf<PersonalDataCategory["criminal"]>().toEqualTypeOf<
      CriminalOffenceData | undefined
    >();
    expectTypeOf<PersonalDataCategory["processedFor"]>().toEqualTypeOf<
      readonly [SpecificPurpose, ...SpecificPurpose[]] | undefined
    >();
    expectTypeOf<PersonalDataCategory["erasureExemption"]>().toEqualTypeOf<
      DeclaredErasureExemption | undefined
    >();
    expectTypeOf<PersonalDataCategory["retired"]>().toEqualTypeOf<true | undefined>();
    expectTypeOf<
      typeof import("./fixtures/order-app/bounda.personal-data.ts").categories.dietary.holds
    >().toEqualTypeOf<"health"[]>();
    expectTypeOf<PersonalDataKind>().toEqualTypeOf<
      | "ethnicity"
      | "beliefs"
      | "political-views"
      | "union-membership"
      | "health"
      | "health-ids"
      | "genetic"
      | "biometric"
      | "biometric-not-identifying"
      | "sexuality"
      | "criminal-records"
      | "administrative-sanctions"
      | "social-assistance"
      | "intimate-life"
      | "government-ids"
      | "credentials"
      | "bank-or-card-numbers"
      | "location"
      | "approximate-location"
      | "citizenship-or-immigration"
      | "private-messages"
      | "neural"
      | "identifiers"
      | "demographics"
      | "finances"
      | "purchases"
      | "online-activity"
      | "photos-or-recordings"
      | "employment"
      | "education"
      | "inferences"
    >();
    expectTypeOf(PERSONAL_DATA_KINDS).toEqualTypeOf<readonly PersonalDataKind[]>();
    expectTypeOf<SpecificPurpose>().toEqualTypeOf<
      | "direct-marketing"
      | "archiving-in-the-public-interest"
      | "scientific-or-historical-research"
      | "statistics"
      | "inferring-characteristics"
    >();
    expectTypeOf(SPECIFIC_PURPOSES).toEqualTypeOf<readonly SpecificPurpose[]>();
    expectTypeOf<ErasureExemption>().toEqualTypeOf<
      | "legal-obligation"
      | "public-task"
      | "public-health"
      | "archiving-research-or-statistics"
      | "legal-claims"
    >();
    expectTypeOf(ERASURE_EXEMPTIONS).toEqualTypeOf<readonly ErasureExemption[]>();
    expectTypeOf<DeclaredErasureExemption>().toEqualTypeOf<
      "public-health" | "archiving-research-or-statistics"
    >();
    expectTypeOf<SpecialCategoryData>().toEqualTypeOf<{
      readonly condition: SpecialCategoryCondition;
    }>();
    expectTypeOf<SpecialCategoryKind>().toEqualTypeOf<
      | "ethnicity"
      | "beliefs"
      | "political-views"
      | "union-membership"
      | "health"
      | "health-ids"
      | "genetic"
      | "biometric"
      | "sexuality"
    >();
    expectTypeOf<SpecialCategoryCondition>().toEqualTypeOf<
      | "explicit-consent"
      | "employment-and-social-protection"
      | "vital-interests"
      | "not-for-profit-body"
      | "made-public"
      | "legal-claims"
      | "substantial-public-interest"
      | "health-or-social-care"
      | "public-health"
      | "archiving-research-or-statistics"
    >();
    expectTypeOf(SPECIAL_CATEGORY_KINDS).toEqualTypeOf<readonly SpecialCategoryKind[]>();
    expectTypeOf(SPECIAL_CATEGORY_CONDITIONS).toEqualTypeOf<readonly SpecialCategoryCondition[]>();
    expectTypeOf<CriminalOffenceData>().toEqualTypeOf<{
      readonly authority: CriminalDataAuthority;
    }>();
    expectTypeOf<CriminalDataAuthority>().toEqualTypeOf<"official-authority" | "law">();
    expectTypeOf(CRIMINAL_DATA_AUTHORITIES).toEqualTypeOf<readonly CriminalDataAuthority[]>();
    expectTypeOf<PersonalDataSource>().toEqualTypeOf<
      | "data-subject"
      | "derived"
      | { readonly kind: "third-party" | "public"; readonly name: string }
    >();
    expectTypeOf<AutomatedDecisions>().toEqualTypeOf<Readonly<Record<string, AutomatedDecision>>>();
    // The app's categories, so a decision's keep their names and an undeclared one is refused.
    expectTypeOf<AutomatedDecision>().toEqualTypeOf<{
      readonly categories: readonly [PersonalCategoryName, ...PersonalCategoryName[]];
      readonly logic: string;
      readonly significance: string;
      readonly consequences: string;
      readonly profiling: boolean;
      readonly ground: AutomatedDecisionGround;
      readonly measures?: string;
    }>();
    expectTypeOf<AutomatedDecision<"profile">["categories"]>().toEqualTypeOf<
      readonly ["profile", ..."profile"[]]
    >();
    expectTypeOf<
      typeof import("./fixtures/order-app/bounda.personal-data.ts")["automatedDecisions"]["substitution"]["categories"]
    >().toEqualTypeOf<["dietary", "delivery"]>();
    expectTypeOf<AutomatedDecisionGround>().toEqualTypeOf<
      "contract" | "law" | "explicit-consent"
    >();
    expectTypeOf<RetentionInput>().toEqualTypeOf<DurationInput | `${number}mo` | `${number}y`>();
    expectTypeOf<LegalBasis>().toEqualTypeOf<
      | "consent"
      | "contract"
      | "legal-obligation"
      | "vital-interests"
      | "public-task"
      | "legitimate-interests"
    >();
    expectTypeOf<Parameters<EventPayloadArgs["personal"]>[1]>().toEqualTypeOf<
      PersonalOptions | undefined
    >();
    expectTypeOf<PersonalOptions>().toEqualTypeOf<{
      readonly category?: "delivery" | "invoices" | "dietary";
      readonly isNot?: readonly PersonalDataKind[];
    }>();
    expectTypeOf<OrderPlaced.EvolveArgs["event"]["payload"]["note"]>().toEqualTypeOf<
      string | null | undefined
    >();
  });

  it("takes in a registry a declaration under any laws, told once whatever their number", () => {
    type Categories = PersonalDataModule["categories"];
    type Decisions = PersonalDataModule["automatedDecisions"];
    type Declared = PersonalDataCategory["retention"];
    // One type for each list of laws would make every app's check grow as the factorial of the laws.
    type Members<Whole> = Whole extends unknown ? [Whole["holds" & keyof Whole]] : never;
    expectTypeOf<Members<Categories[string]>>().toEqualTypeOf<
      [readonly PersonalDataKind[]] | [undefined]
    >();
    expectTypeOf<Categories[string]["retention"]>().toEqualTypeOf<Declared>();
    type Module<Laws> = { readonly laws: Laws };
    expectTypeOf<PersonalDataCategories>().toExtend<Categories>();
    expectTypeOf<PersonalDataCategoriesOf<Module<["lgpd"]>>>().toExtend<Categories>();
    expectTypeOf<PersonalDataCategoriesOf<Module<["fadp"]>>>().toExtend<Categories>();
    expectTypeOf<PersonalDataCategoriesOf<Module<["gdpr", "uk-gdpr"]>>>().toExtend<Categories>();
    expectTypeOf<
      PersonalDataCategoriesOf<Module<["gdpr", "uk-gdpr", "fadp", "lgpd"]>>
    >().toExtend<Categories>();
    expectTypeOf<AutomatedDecisionsOf<Module<["gdpr"]>, string>>().toExtend<Decisions>();
    expectTypeOf<AutomatedDecisionsOf<Module<["lgpd"]>, string>>().toExtend<Decisions>();
    expectTypeOf<PersonalDataCategoriesOf<Module<["ccpa"]>>>().toExtend<Categories>();
    expectTypeOf<AutomatedDecisionsOf<Module<["ccpa"]>, string>>().toExtend<Decisions>();
    expectTypeOf<AutomatedDecisionsOf<Module<["gdpr", "uk-gdpr"]>, string>>().toExtend<Decisions>();
    expectTypeOf<{ readonly a: { readonly retention: "1y" } }>().not.toExtend<Categories>();
    expectTypeOf<{ readonly a: { readonly logic: "A score" } }>().not.toExtend<Decisions>();
  });

  it("lets every client forget a person, answering like a command", () => {
    expectTypeOf<BoundaClient["forget"]>().toEqualTypeOf<
      (personId: string, options?: ForgetOptions) => Promise<StoredDispatch>
    >();
    expectTypeOf<ForgetOptions>().toEqualTypeOf<{
      readonly categories?: readonly (
        | "default"
        | "delivery"
        | "invoices"
        | "dietary"
        | "loyalty"
      )[];
      readonly objection?: boolean;
    }>();
    expectTypeOf<BoundaApp["forget"]>().toEqualTypeOf<BoundaClient["forget"]>();
  });

  it("lets every client export a person's data, their marked fields alone", () => {
    expectTypeOf<BoundaClient["exportPersonalData"]>().toEqualTypeOf<
      (personId: string, options?: PersonalDataExportOptions) => Promise<PersonalDataExport>
    >();
    expectTypeOf<PersonalDataExportOptions>().toEqualTypeOf<{
      readonly includeWithheld?: boolean;
      readonly laws?: readonly ["gdpr"];
    }>();
    expectTypeOf<BoundaApp["exportPersonalData"]>().toEqualTypeOf<
      BoundaClient["exportPersonalData"]
    >();
    // Under one law the export is asked as before laws, and may name its law.
    expectTypeOf<PersonalDataExportAsk>().toEqualTypeOf<[options?: PersonalDataExportOptions]>();
    expectTypeOf<PersonalDataExportLaws>().toEqualTypeOf<readonly ["gdpr"]>();
    expectTypeOf<PersonalDataExportLaws>().toExtend<readonly PrivacyLaw[]>();
    expectTypeOf<PersonalDataExportLaws[0]>().toEqualTypeOf<"gdpr">();
    expectTypeOf<PersonalDataExportLaws["length"]>().toEqualTypeOf<1>();
    expectTypeOf<PersonalDataExportUnderSeveralLaws>().toEqualTypeOf<{
      readonly includeWithheld?: boolean;
      readonly laws: readonly ["gdpr"];
    }>();
    const client = {} as BoundaClient;
    void client.exportPersonalData("ana");
    void client.exportPersonalData("ana", {});
    void client.exportPersonalData("ana", { includeWithheld: true, laws: ["gdpr"] });
    void client.streamPersonalData("ana", { laws: ["gdpr"] });
    // @ts-expect-error: no law is none to ask under
    void client.exportPersonalData("ana", { laws: [] });
    // @ts-expect-error: a law Bounda does not admit
    void client.exportPersonalData("ana", { laws: ["pipeda"] });
    // @ts-expect-error: a law twice
    void client.streamPersonalData("ana", { laws: ["gdpr", "gdpr"] });
    // @ts-expect-error: the laws are a list
    void client.streamPersonalData("ana", { laws: "gdpr" });
    expectTypeOf(PERSONAL_DATA_EXPORT_VERSION).toEqualTypeOf<4>();
    expectTypeOf(PERSONAL_DATA_INVENTORY_VERSION).toEqualTypeOf<4>();
    expectTypeOf<PersonalDataInventory["version"]>().toEqualTypeOf<4>();
    expectTypeOf<PersonalDataInventory["unmarked"]>().toEqualTypeOf<
      readonly {
        readonly kind: "event" | "command" | "process-state" | "read-model";
        readonly name: string;
        readonly field: string;
      }[]
    >();
    expectTypeOf<PersonalDataInventory["records"][number]["withheld"]>().toEqualTypeOf<
      readonly {
        readonly field: string;
        readonly reason: "rights-of-others";
      }[]
    >();
    expectTypeOf<PersonalDataInventory["laws"]>().toEqualTypeOf<{ readonly gdpr: GdprRecord }>();
    // What each law says is in its own types, which `laws` holds for the laws the app is under.
    expectTypeOf<LawStatements>().toEqualTypeOf<{
      readonly gdpr: {
        readonly category: GdprCategory;
        readonly decision: GdprAutomatedDecision;
        readonly recipient: GdprRecipient;
        readonly recipientCategory: GdprRecipientCategory;
        readonly store: GdprStore;
        readonly export: GdprExport;
        readonly record: GdprRecord;
      };
      readonly "uk-gdpr": {
        readonly category: UkGdprCategory;
        readonly decision: UkGdprAutomatedDecision;
        readonly recipient: UkGdprRecipient;
        readonly recipientCategory: UkGdprRecipientCategory;
        readonly store: UkGdprStore;
        readonly export: UkGdprExport;
        readonly record: UkGdprRecord;
      };
      readonly fadp: {
        readonly category: FadpCategory;
        readonly decision: FadpAutomatedDecision;
        readonly recipient: FadpRecipient;
        readonly recipientCategory: FadpRecipientCategory;
        readonly store: FadpStore;
        readonly export: FadpExport;
        readonly record: FadpRecord;
      };
      readonly lgpd: {
        readonly category: LgpdCategory;
        readonly decision: LgpdAutomatedDecision;
        readonly recipient: LgpdRecipient;
        readonly recipientCategory: LgpdRecipientCategory;
        readonly store: LgpdStore;
        readonly export: LgpdExport;
        readonly record: LgpdRecord;
      };
      readonly ccpa: {
        readonly category: CcpaCategory;
        readonly decision: CcpaAutomatedDecision;
        readonly recipient: CcpaRecipient;
        readonly recipientCategory: CcpaRecipientCategory;
        readonly store: CcpaStore;
        readonly export: CcpaExport;
        readonly record: CcpaRecord;
      };
    }>();
    expectTypeOf<AppLawStatements<"store">>().toEqualTypeOf<{ readonly gdpr: GdprStore }>();
    expectTypeOf<GdprRecord>().toEqualTypeOf<{
      readonly article: string;
      readonly withheld: readonly GdprWithholding[];
    }>();
    expectTypeOf<InventoryCategory["laws"]>().toEqualTypeOf<{ readonly gdpr: GdprCategory }>();
    expectTypeOf<InventoryAutomatedDecision["laws"]>().toEqualTypeOf<{
      readonly gdpr: GdprAutomatedDecision;
    }>();
    expectTypeOf<InventoryFinding["askedBy"]>().toEqualTypeOf<readonly "gdpr"[]>();
    // The record is drawn for laws as an export is asked under them, and for every law without.
    expectTypeOf<PersonalDataInventoryArgs["laws"]>().toEqualTypeOf<
      readonly ["gdpr"] | undefined
    >();
    expectTypeOf<PersonalDataInventoryLaws>().toEqualTypeOf<readonly ["gdpr"]>();
    expectTypeOf<PersonalDataInventoryLaws>().toExtend<readonly PrivacyLaw[]>();
    expectTypeOf<Required<PersonalDataInventoryArgs>["laws"]>().toEqualTypeOf<
      PersonalDataInventoryLaws | undefined
    >();
    const drawn = (_: Pick<PersonalDataInventoryArgs, "laws">) => undefined;
    drawn({});
    drawn({ laws: ["gdpr"] });
    // @ts-expect-error: no law is none to draw it for
    drawn({ laws: [] });
    // @ts-expect-error: a law twice
    drawn({ laws: ["gdpr", "gdpr"] });
    // @ts-expect-error: one law alone is no list
    drawn({ laws: "gdpr" });
    // @ts-expect-error: the argument that took one law is gone
    drawn({ law: "gdpr" });
    expectTypeOf<PersonalDataExport>().toEqualTypeOf<{
      readonly version: 4;
      readonly personId: string;
      readonly exportedAt: string;
      readonly position: number;
      readonly categories: Readonly<Record<string, ExportedCategory>>;
      readonly laws: { readonly gdpr: GdprExport };
      readonly automatedDecisions: readonly ExportedAutomatedDecision[];
      readonly restrictions: readonly ProcessingRestriction[];
      readonly recipients: readonly PersonRecipient[];
      readonly stores: readonly ExportedStore[];
      readonly redactions: readonly ExportedRedaction[];
      readonly events: readonly ExportedEvent[];
      readonly scheduledCommands: readonly ExportedScheduledCommand[];
      readonly deadLetters: readonly ExportedDeadLetter[];
      readonly subscriberFailures: readonly ExportedSubscriberFailure[];
      readonly answers: readonly ExportedAnswer[];
      readonly readModels: Readonly<Record<string, readonly ExportedRow[]>>;
    }>();
    expectTypeOf<BoundaClient["streamPersonalData"]>().toEqualTypeOf<
      (
        personId: string,
        options?: PersonalDataExportOptions,
      ) => Promise<AsyncIterable<PersonalDataExportPart>>
    >();
    expectTypeOf<BoundaApp["streamPersonalData"]>().toEqualTypeOf<
      BoundaClient["streamPersonalData"]
    >();
    expectTypeOf<PersonalDataExportHeader>().toEqualTypeOf<{
      readonly version: 4;
      readonly personId: string;
      readonly exportedAt: string;
      readonly position: number;
      readonly categories: Readonly<Record<string, ExportedCategory>>;
      readonly laws: { readonly gdpr: GdprExport };
      readonly automatedDecisions: readonly ExportedAutomatedDecision[];
      readonly restrictions: readonly ProcessingRestriction[];
      readonly recipients: readonly PersonRecipient[];
      readonly stores: readonly ExportedStore[];
      readonly readModels: readonly string[];
    }>();
    expectTypeOf<PersonalDataExportPart>().toEqualTypeOf<
      | { readonly kind: "header"; readonly header: PersonalDataExportHeader }
      | { readonly kind: "redaction"; readonly redaction: ExportedRedaction }
      | { readonly kind: "event"; readonly event: ExportedEvent }
      | { readonly kind: "scheduledCommand"; readonly scheduledCommand: ExportedScheduledCommand }
      | { readonly kind: "deadLetter"; readonly deadLetter: ExportedDeadLetter }
      | {
          readonly kind: "subscriberFailure";
          readonly subscriberFailure: ExportedSubscriberFailure;
        }
      | { readonly kind: "answer"; readonly answer: ExportedAnswer }
      | { readonly kind: "row"; readonly readModel: string; readonly row: ExportedRow }
    >();
    expectTypeOf(personalDataExportJson).toEqualTypeOf<
      (parts: AsyncIterable<PersonalDataExportPart<never>>) => ReadableStream<Uint8Array>
    >();
    // It takes the export's parts whatever laws it was asked under.
    expectTypeOf<PersonalDataExportPart>().toExtend<PersonalDataExportPart<never>>();
    expectTypeOf<PersonalDataExportPart<"uk-gdpr">>().toExtend<PersonalDataExportPart<never>>();
    expectTypeOf<PersonalDataExportPart<"fadp">>().toExtend<PersonalDataExportPart<never>>();
    expectTypeOf<PersonalDataExportPart<"lgpd">>().toExtend<PersonalDataExportPart<never>>();
    expectTypeOf<PersonalDataExportPart<"ccpa">>().toExtend<PersonalDataExportPart<never>>();
    expectTypeOf<ExportedCategory>().toEqualTypeOf<{
      readonly retired: boolean;
      readonly holds: readonly PersonalDataKind[] | null;
      readonly purposes: readonly string[];
      readonly processedFor: readonly SpecificPurpose[];
      readonly sources: readonly PersonalDataSource[];
      readonly retention: string | null;
      readonly held: boolean;
      readonly keptUntil: string | null;
      readonly restrictedUntil: string | null;
      readonly laws: { readonly gdpr: GdprCategory };
    }>();
    expectTypeOf<GdprCategory>().toEqualTypeOf<{
      readonly basis: LegalBasis | null;
      readonly special: GdprSpecialCategories | null;
      readonly criminal: CriminalOffenceData | null;
      readonly erasureExemptions: readonly ExportedErasureExemption[];
    }>();
    expectTypeOf<GdprSpecialCategories>().toEqualTypeOf<{
      readonly kinds: readonly [SpecialCategoryKind, ...SpecialCategoryKind[]];
      readonly condition: SpecialCategoryCondition;
    }>();
    expectTypeOf<GdprExport>().toEqualTypeOf<{
      readonly rights: readonly ExportedRight[];
      readonly withheld: readonly GdprWithholding[];
    }>();
    expectTypeOf<ExportedRight>().toEqualTypeOf<{
      readonly right: PersonalDataRight;
      readonly article: string;
      readonly categories: readonly string[] | null;
    }>();
    expectTypeOf<ExportedErasureExemption>().toEqualTypeOf<{
      readonly exemption: ErasureExemption;
      readonly article: string;
    }>();
    expectTypeOf<PersonalDataRight>().toEqualTypeOf<
      | "access"
      | "rectification"
      | "erasure"
      | "restriction"
      | "portability"
      | "objection"
      | "objection-to-direct-marketing"
      | "objection-to-research-or-statistics"
      | "withdraw-consent"
      | "human-intervention"
      | "complaint"
    >();
    expectTypeOf<ExportedAutomatedDecision["name"]>().toEqualTypeOf<string>();
    expectTypeOf<Omit<ExportedAutomatedDecision, "name" | "laws">>().toEqualTypeOf<
      Omit<AutomatedDecision<string>, "ground">
    >();
    expectTypeOf<ExportedAutomatedDecision["laws"]>().toEqualTypeOf<{
      readonly gdpr: GdprAutomatedDecision;
    }>();
    expectTypeOf<GdprAutomatedDecision>().toEqualTypeOf<{
      readonly ground: AutomatedDecisionGround;
    }>();
    expectTypeOf<ExportedAutomatedDecision["measures"]>().toEqualTypeOf<string | undefined>();
    expectTypeOf<ExportedAnswer>().toEqualTypeOf<{
      readonly idempotencyKey: string | null;
      readonly expiresAt: string;
      readonly outcome: DispatchResult | RejectedDispatch | null;
      readonly restricted: ExportedRestricted;
      readonly withheld: readonly ExportedWithheld[];
    }>();
    expectTypeOf<ExportedWithheld>().toEqualTypeOf<{
      readonly field: string;
      readonly reason: WithholdingReason | "never-disclosed";
    }>();
    expectTypeOf<GdprWithholding>().toEqualTypeOf<{
      readonly reason: WithholdingReason;
      readonly article: string;
    }>();
    expectTypeOf<WithholdingReason>().toEqualTypeOf<"rights-of-others">();
    expectTypeOf<BoundaClient["recipientsOf"]>().toEqualTypeOf<
      (personId: string) => Promise<readonly PersonRecipient[]>
    >();
    expectTypeOf<BoundaClient["getLaws"]>().toEqualTypeOf<() => Promise<readonly ["gdpr"]>>();
    expectTypeOf<PersonRecipient>().toEqualTypeOf<
      DisclosedPersonRecipient | UndisclosedPersonRecipient
    >();
    expectTypeOf<DisclosedPersonRecipient>().toEqualTypeOf<{
      readonly port: string;
      readonly implementation: string;
      readonly name: string;
      readonly country: CountryCode;
      readonly status: "disclosed";
      readonly categories: readonly {
        readonly name: PersonalCategoryName | RetiredPersonalCategoryName;
        readonly laws: { readonly gdpr: GdprRecipientCategory };
      }[];
      readonly firstDisclosedAt: string;
      readonly lastDisclosedAt: string;
      readonly declared: boolean;
      // Left out of what it was disclosed under before the app declared the law.
      readonly laws: { readonly gdpr?: GdprRecipient };
    }>();
    expectTypeOf<UndisclosedPersonRecipient>().toEqualTypeOf<{
      readonly port: string;
      readonly implementation: string;
      readonly name: string;
      readonly country: CountryCode;
      readonly status: "presumed" | "declared";
      readonly categories: readonly {
        readonly name: PersonalCategoryName | RetiredPersonalCategoryName;
        readonly laws: { readonly gdpr: GdprRecipientCategory };
      }[];
      readonly firstDisclosedAt: null;
      readonly lastDisclosedAt: null;
      readonly declared: boolean;
      // What the declaration reads now answers every law the app is under.
      readonly laws: { readonly gdpr: GdprRecipient };
    }>();
    expectTypeOf<DeclaredRecipientLaws>().toEqualTypeOf<{ readonly gdpr: GdprRecipient }>();
    // Its status tells one from the other.
    const listed = {} as PersonRecipient;
    if (listed.status === "disclosed") {
      expectTypeOf(listed).toEqualTypeOf<DisclosedPersonRecipient>();
      expectTypeOf(listed.laws.gdpr).toEqualTypeOf<GdprRecipient | undefined>();
    } else {
      expectTypeOf(listed).toEqualTypeOf<UndisclosedPersonRecipient>();
      expectTypeOf(listed.laws.gdpr).toEqualTypeOf<GdprRecipient>();
    }
    if (listed.status === "declared") expectTypeOf(listed.firstDisclosedAt).toEqualTypeOf<null>();
    // Built by hand, as a test's fake is: one that was not disclosed gives every law and no date.
    const undisclosed = {} as UndisclosedPersonRecipient;
    void ({
      ...undisclosed,
      status: "declared",
      laws: { gdpr: { kind: "processor", transfer: null } },
    } satisfies PersonRecipient);
    // @ts-expect-error one that was not disclosed answers every law the app is under
    void ({ ...undisclosed, laws: {} } satisfies PersonRecipient);
    // @ts-expect-error a disclosed one has its dates, which one presumed does not
    void ({ ...listed, status: "presumed" } satisfies PersonRecipient);
    void (listed.status === "disclosed"
      ? listed
      : ({ ...listed, status: "presumed" } satisfies PersonRecipient));
    void ({
      ...listed,
      status: "presumed",
      laws: undisclosed.laws,
      firstDisclosedAt: null,
      lastDisclosedAt: null,
    } satisfies PersonRecipient);
    const over = {} as Partial<UndisclosedPersonRecipient>;
    void ({ ...undisclosed, ...over } satisfies UndisclosedPersonRecipient);
    // @ts-expect-error what overrides one is of its status
    void ({ ...undisclosed, ...({} as Partial<PersonRecipient>) } satisfies PersonRecipient);
    // Extended as an intersection, or from one of the two: a union has no members to extend.
    type Noted = PersonRecipient & { readonly note: string };
    expectTypeOf<Noted["note"]>().toEqualTypeOf<string>();
    expectTypeOf<
      Extract<Noted, { status: "disclosed" }>["firstDisclosedAt"]
    >().toEqualTypeOf<string>();
    expectTypeOf<GdprRecipientCategory>().toEqualTypeOf<{ readonly basis: LegalBasis | null }>();
    expectTypeOf<RecipientKind>().toEqualTypeOf<"processor" | "joint-controller" | "third-party">();
    expectTypeOf<TransferSafeguard>().toEqualTypeOf<
      | "data-privacy-framework"
      | "pipeda"
      | "appi"
      | "pipa"
      | "standard-contractual-clauses"
      | "binding-corporate-rules"
      | "code-of-conduct"
      | "certification"
      | "derogation"
    >();
    expectTypeOf<"US">().toExtend<CountryCode>();
    expectTypeOf<"XX">().not.toExtend<CountryCode>();
    expectTypeOf<ExportedSubscriberFailure>().toEqualTypeOf<{
      readonly subscriber: string;
      readonly eventId: string;
      readonly eventType: string;
      readonly errorMessage: string | null;
      readonly errorStack?: string | null;
      readonly restricted: ExportedRestricted;
      readonly withheld: readonly ExportedWithheld[];
    }>();
    expectTypeOf<ExportedRestricted>().toEqualTypeOf<readonly string[]>();
    expectTypeOf<ExportedRow>().toEqualTypeOf<{
      readonly key: unknown;
      readonly data: ExportedData;
      readonly categories: ExportedCategories;
      readonly restricted: ExportedRestricted;
      readonly withheld?: readonly ExportedWithheld[];
    }>();
    expectTypeOf<ExportedEvent>().toEqualTypeOf<{
      readonly id: string;
      readonly type: string;
      readonly aggregateType: string;
      readonly aggregateId: string;
      readonly version: number;
      readonly position: number;
      readonly timestamp: string;
      readonly data: ExportedData;
      readonly categories: ExportedCategories;
      readonly restricted: ExportedRestricted;
      readonly redacted: readonly string[];
      readonly withheld?: readonly ExportedWithheld[];
    }>();
    expectTypeOf<ExportedRedaction>().toEqualTypeOf<{
      readonly eventId: string;
      readonly at: string;
      readonly events: readonly { readonly id: string; readonly fields: readonly string[] }[];
    }>();
    expectTypeOf<ExportedScheduledCommand>().toEqualTypeOf<{
      readonly commandId: string;
      readonly type: string;
      readonly executeAt: string;
      readonly scheduledAt?: string;
      readonly data: ExportedData;
      readonly categories: ExportedCategories;
      readonly restricted: ExportedRestricted;
      readonly withheld?: readonly ExportedWithheld[];
    }>();
    expectTypeOf<ExportedDeadLetter>().toEqualTypeOf<{
      readonly id: string;
      readonly kind: DeadLetterKind;
      readonly handler: string;
      readonly errorMessage?: string | null;
      readonly errorStack?: string | null;
      readonly data: ExportedData;
      readonly categories: ExportedCategories;
      readonly restricted: ExportedRestricted;
      readonly withheld: readonly ExportedWithheld[];
    }>();
    expectTypeOf<ExportedData>().toEqualTypeOf<Readonly<Record<string, unknown>>>();
    expectTypeOf<ExportedCategories>().toEqualTypeOf<Readonly<Record<string, string>>>();
    expectTypeOf<ExportedCategory["restrictedUntil"]>().toEqualTypeOf<string | null>();
  });

  it("lets every client restrict a person's processing on a ground of article 18(1) and lift it with a notice, answering like a command", () => {
    expectTypeOf<BoundaClient["restrict"]>().toEqualTypeOf<
      (personId: string, options: RestrictOptions) => Promise<StoredDispatch>
    >();
    expectTypeOf<BoundaClient["unrestrict"]>().toEqualTypeOf<
      (personId: string, options: UnrestrictOptions) => Promise<StoredDispatch>
    >();
    expectTypeOf<BoundaApp["restrict"]>().toEqualTypeOf<BoundaClient["restrict"]>();
    expectTypeOf<BoundaApp["unrestrict"]>().toEqualTypeOf<BoundaClient["unrestrict"]>();
    expectTypeOf<RestrictionGround>().toEqualTypeOf<
      "accuracy-contested" | "unlawful-processing" | "legal-claims" | "objection-pending"
    >();
    expectTypeOf<RestrictionBasis>().toEqualTypeOf<
      "consent" | "legal-claims" | "protection-of-rights" | "public-interest" | "erasure-exemption"
    >();
    // The fixture declares no category on public-task or legitimate-interests: objection-pending
    // holds "default" alone, named.
    expectTypeOf<ObjectionPendingCategory>().toEqualTypeOf<"default">();
    expectTypeOf<RestrictOptions>().toEqualTypeOf<
      | {
          readonly ground: "accuracy-contested" | "unlawful-processing" | "legal-claims";
          readonly categories?: readonly (PersonalCategoryName | RetiredPersonalCategoryName)[];
        }
      | { readonly ground: "objection-pending"; readonly categories: readonly "default"[] }
    >();
    const restrict = (app: BoundaClient) => [
      app.restrict("c-1", { ground: "objection-pending", categories: ["default"] }),
      app.restrict("c-1", { ground: "accuracy-contested" }),
      app.restrict("c-1", { ground: "legal-claims", categories: ["delivery"] }),
      // @ts-expect-error a category no objection under article 21(1) is weighed for
      app.restrict("c-1", { ground: "objection-pending", categories: ["delivery"] }),
      // @ts-expect-error the person as a whole, while the app has categories it is not weighed for
      app.restrict("c-1", { ground: "objection-pending" }),
    ];
    void restrict;
    expectTypeOf<UnrestrictOptions["notice"]>().toEqualTypeOf<DurationInput | "given">();
    expectTypeOf<UnrestrictOptions["ground"]>().toEqualTypeOf<RestrictionGround | undefined>();
    expectTypeOf<ProcessingRestriction>().toEqualTypeOf<{
      readonly ground: RestrictionGround;
      readonly categories: readonly (PersonalCategoryName | RetiredPersonalCategoryName)[] | null;
      readonly since: string;
    }>();
    // @ts-expect-error a restriction needs its ground
    void app.restrict("c-1", {});
    // @ts-expect-error not a ground of article 18(1)
    void app.restrict("c-1", { ground: "annoyed" });
    // @ts-expect-error a lift needs its notice
    void app.unrestrict("c-1", {});
    void app.restrict("c-1", { ground: "legal-claims" });
    void app.unrestrict("c-1", { notice: "7d", ground: "legal-claims" });
    void app.unrestrict("c-1", { notice: "given" });
  });

  it("lets every client redact the fields of a person's events, offering those each event type marks personal", () => {
    expectTypeOf<BoundaApp<Registry>["redact"]>().toEqualTypeOf<
      (personId: string, options: RedactOptions<Registry>) => Promise<StoredDispatch>
    >();
    expectTypeOf<BoundaApp<Registry>["redact"]>().toEqualTypeOf<BoundaClient<Registry>["redact"]>();
    expectTypeOf<RedactOptions<Registry>>().toEqualTypeOf<{
      readonly events: readonly RedactionTarget<Registry>[];
    }>();
    expectTypeOf<RedactionTarget<Registry>>().toEqualTypeOf<
      | RedactedFields<"customer", "CustomerRegistered", "email">
      | RedactedFields<"order", "OrderPlaced", "note">
      | RedactedFields<"order", "OrderCancelled", never>
      | RedactedFields<"order", "OrderPaid", never>
      | RedactedFields<"order", "OrderNoteAdded", string>
      | RedactedFields<"process:order.orderPayment", ProcessStateEventType, "contact">
      | RedactedFields<"process:order.orderRefund", ProcessStateEventType, string>
      | RedactedFields<"invoice", string, string>
    >();
    // The fields an event type marks are offered by name, beside any other.
    expectTypeOf<
      Extract<RedactionTarget<Registry>, { readonly type: "OrderPlaced" }>["fields"][number]
    >().toEqualTypeOf<"note" | (string & {})>();
    expectTypeOf<
      Extract<RedactionTarget<Registry>, { readonly type: "OrderPaid" }>["fields"][number]
    >().toEqualTypeOf<string & {}>();
    expectTypeOf<RedactionTarget<AnyRegistry>>().toEqualTypeOf<RedactedFields>();
    expectTypeOf<RedactedFields>().toEqualTypeOf<{
      readonly aggregateType: string;
      readonly aggregateId: string;
      readonly type: string;
      readonly id: string;
      readonly fields: readonly (string | (string & {}))[];
    }>();
    expectTypeOf<ProcessStateEventType>().toEqualTypeOf<
      "ProcessStarted" | "ProcessHandled" | "ProcessDeadlineReached" | "ProcessTimedOut"
    >();
    expectTypeOf<
      PersonalDataRedactedEvent["payload"]
    >().toEqualTypeOf<PersonalDataRedactedPayload>();
    expectTypeOf<PersonalDataRedactedPayload>().toEqualTypeOf<{
      readonly personId: string;
      readonly events: readonly RedactedEvent[];
      readonly categories: readonly (PersonalCategoryName | RetiredPersonalCategoryName)[];
      readonly cancelledCommands: readonly CancelledCommand[];
      readonly removedDeadLetters: readonly RemovedDeadLetter[];
      readonly recipients?: readonly NotifiedRecipient[];
    }>();
    const placed = { aggregateType: "order", aggregateId: "o-1", id: "e-1" } as const;
    // @ts-expect-error a redaction names the events to reach
    void app.redact("c-1", {});
    // A field the event type marks no more, sealed under an earlier mark, of a type marking nothing
    // now included: the stored event decides, and redact refuses one it holds in the clear.
    void app.redact("c-1", { events: [{ ...placed, type: "OrderPlaced", fields: ["total"] }] });
    void app.redact("c-1", { events: [{ ...placed, type: "OrderPaid", fields: ["reference"] }] });
    // @ts-expect-error an event type the aggregate does not have
    void app.redact("c-1", { events: [{ ...placed, type: "OrderShipped", fields: ["note"] }] });
    const stateless = {
      ...placed,
      aggregateType: "process:order.orderPayment",
      type: "ProcessCompleted",
      fields: ["contact"],
    } as const;
    // @ts-expect-error a lifecycle event that carries no state
    void app.redact("c-1", { events: [stateless] });
    void app.redact("c-1", {
      events: [
        { ...placed, type: "OrderPlaced", fields: ["note"] },
        { ...placed, aggregateType: "customer", type: "CustomerRegistered", fields: ["email"] },
        {
          ...placed,
          aggregateType: "process:order.orderPayment",
          type: "ProcessHandled",
          fields: ["contact"],
        },
      ],
    });
  });

  it("lets a command, a query, a policy and a process name the basis they process restricted data on", () => {
    expectTypeOf<DispatchOptions["processRestricted"]>().toEqualTypeOf<
      RestrictionBasis | undefined
    >();
    expectTypeOf<QueryOptions["includeRestricted"]>().toEqualTypeOf<RestrictionBasis | undefined>();
    expectTypeOf<PolicyModule["restricted"]>().toEqualTypeOf<RestrictionBasis | undefined>();
    expectTypeOf<ProcessModule["restricted"]>().toEqualTypeOf<RestrictionBasis | undefined>();
    expectTypeOf<EventMetadata["restrictionBasis"]>().toEqualTypeOf<RestrictionBasis | undefined>();
    expectTypeOf(app.queries.getOrder).parameter(1).toEqualTypeOf<QueryOptions | undefined>();
    void app.queries.getOrder({ orderId: "o-1" }, { includeRestricted: "legal-claims" });
    // @ts-expect-error not a basis of article 18(2)
    void app.queries.getOrder({ orderId: "o-1" }, { includeRestricted: "curiosity" });
    void app.commands.cancelOrder(
      { orderId: "o-1", reason: "asked" },
      { processRestricted: "consent" },
    );
  });

  it("types the restriction events for the projections and policies that handle them", () => {
    expectTypeOf<ProjectRestricted.Args["event"]>().toEqualTypeOf<ProcessingRestrictedEvent>();
    expectTypeOf<ProjectRestricted.Args["event"]["type"]>().toEqualTypeOf<"ProcessingRestricted">();
    expectTypeOf<
      ProjectRestricted.Args["event"]["payload"]
    >().toEqualTypeOf<ProcessingRestrictedPayload>();
    expectTypeOf<ProcessingRestrictedPayload>().toEqualTypeOf<{
      readonly personId: string;
      readonly ground: RestrictionGround;
      readonly categories: readonly (PersonalCategoryName | RetiredPersonalCategoryName)[] | null;
      readonly callsOff: readonly string[];
      readonly restrictions: readonly ProcessingRestriction[];
      readonly recipients?: readonly NotifiedRecipient[];
    }>();
    expectTypeOf<LiftedRestriction>().toEqualTypeOf<{
      readonly by: string;
      readonly ground: RestrictionGround;
      readonly category: PersonalCategoryName | RetiredPersonalCategoryName | null;
    }>();
    expectTypeOf<ProcessingRestrictionLiftAnnouncedPayload>().toEqualTypeOf<{
      readonly personId: string;
      readonly grounds: readonly RestrictionGround[];
      readonly categories: readonly (PersonalCategoryName | RetiredPersonalCategoryName)[] | null;
      readonly liftsAt: string;
      readonly lifts: readonly LiftedRestriction[];
      readonly replaces: readonly string[];
      readonly recipients?: readonly NotifiedRecipient[];
    }>();
    expectTypeOf<
      ProcessingRestrictionLiftAnnouncedEvent["type"]
    >().toEqualTypeOf<"ProcessingRestrictionLiftAnnounced">();
    expectTypeOf<ProjectRestricted.Args["table"]>().toEqualTypeOf<Table<OrderSummaryRow>>();
    expectTypeOf<
      AuditOnProcessingRestrictionLifted.HandlerArgs["event"]
    >().toEqualTypeOf<ProcessingRestrictionLiftedEvent>();
    expectTypeOf<
      AuditOnProcessingRestrictionLifted.HandlerArgs["event"]["type"]
    >().toEqualTypeOf<"ProcessingRestrictionLifted">();
    expectTypeOf<ProcessingRestrictionLiftedPayload>().toEqualTypeOf<{
      readonly personId: string;
      readonly grounds: readonly RestrictionGround[];
      readonly categories: readonly (PersonalCategoryName | RetiredPersonalCategoryName)[] | null;
      readonly lifts: readonly LiftedRestriction[];
      readonly restrictions: readonly ProcessingRestriction[];
      readonly recipients?: readonly NotifiedRecipient[];
    }>();
    expectTypeOf<AuditOnProcessingRestrictionLifted.HandlerArgs["auditLog"]>().toHaveProperty(
      "record",
    );
  });

  it("hands dead letters out with the error named in the clear and its text opened, null once the person is forgotten", () => {
    expectTypeOf<DeadLetter["person"]>().toEqualTypeOf<string | null>();
    expectTypeOf<DeadLetter["errorName"]>().toEqualTypeOf<string>();
    expectTypeOf<DeadLetter["errorCode"]>().toEqualTypeOf<string | undefined>();
    expectTypeOf<DeadLetter["errorMessage"]>().toEqualTypeOf<string | null>();
    expectTypeOf<DeadLetter["errorStack"]>().toEqualTypeOf<string | null | undefined>();
    expectTypeOf<BoundaClient["deadLetters"]["list"]>().returns.resolves.toEqualTypeOf<
      readonly DeadLetter[]
    >();
    expectTypeOf<
      BoundaClient["deadLetters"]["retry"]
    >().returns.resolves.toEqualTypeOf<DeadLetter>();
  });
});

describe("policies for another aggregate's events", () => {
  it("receive the event of the aggregate their folder names", () => {
    expectTypeOf<GreetOnCustomerRegistered.HandlerArgs["event"]>().toEqualTypeOf<
      StoredEvent<"CustomerRegistered", { email: string | null }>
    >();
    expectTypeOf<GreetOnCustomerRegistered.HandlerArgs["commands"]>().toHaveProperty("payOrder");
  });
});

describe("processes", () => {
  it("expose every event of the app by aggregate, as qualified literals, in config", () => {
    expectTypeOf<keyof OrderPayment.ConfigArgs["events"]>().toEqualTypeOf<"customer" | "order">();
    expectTypeOf<keyof OrderPayment.ConfigArgs["events"]["order"]>().toEqualTypeOf<
      "OrderPlaced" | "OrderPaid" | "OrderCancelled"
    >();
    expectTypeOf<
      OrderPayment.ConfigArgs["events"]["order"]["OrderPaid"]
    >().toEqualTypeOf<"order.OrderPaid">();
    expectTypeOf<
      OrderPayment.ConfigArgs["events"]["customer"]["CustomerRegistered"]
    >().toEqualTypeOf<"customer.CustomerRegistered">();
    expectTypeOf<OrderPayment.ConfigArgs["events"]["order"]>().not.toHaveProperty("OrderPlacd");
  });

  it("type correlate by aggregate and event, from the event to an instance id or null", () => {
    type From = OrderPayment.CorrelateArgs["from"]["customer"]["CustomerRegistered"];
    type Correlator = Parameters<From>[0];
    expectTypeOf<Parameters<Correlator>[0]>().toEqualTypeOf<
      StoredEvent<"CustomerRegistered", { email: string | null }>
    >();
    expectTypeOf<ReturnType<Correlator>>().toEqualTypeOf<string | null>();
    expectTypeOf<ReturnType<From>>().toEqualTypeOf<ProcessCorrelation>();
    expectTypeOf<keyof OrderPayment.CorrelateArgs["from"]>().toEqualTypeOf<"customer" | "order">();
  });

  it("infer the event of a correlate entry without annotating it", () => {
    const correlate = ({ from }: OrderPayment.CorrelateArgs) => [
      from.customer.CustomerRegistered((event) => {
        expectTypeOf(event.payload).toEqualTypeOf<{ email: string | null }>();
        return null;
      }),
    ];
    expectTypeOf(correlate).returns.toEqualTypeOf<ProcessCorrelation[]>();
  });

  it("type a handler for another aggregate's event against that aggregate", () => {
    expectTypeOf<OnCustomerRegistered.HandlerArgs["event"]>().toEqualTypeOf<
      StoredEvent<"CustomerRegistered", { email: string | null }>
    >();
    expectTypeOf<OnCustomerRegistered.HandlerArgs["state"]["reminders"]>().toEqualTypeOf<number>();
  });

  it("type state from the state schema and the event from the file name", () => {
    expectTypeOf<OnOrderPaid.HandlerArgs["state"]["reminders"]>().toEqualTypeOf<number>();
    expectTypeOf<
      OnOrderPaid.HandlerArgs["event"]["payload"]["reference"]
    >().toEqualTypeOf<string>();
    expectTypeOf<AtTimeout.DeadlineArgs["state"]["reminders"]>().toEqualTypeOf<number>();
    expectTypeOf<AtTimeout.DeadlineArgs["aggregateId"]>().toEqualTypeOf<string>();
    expectTypeOf<AtTimeout.DeadlineArgs>().not.toHaveProperty("event");
  });

  it("type deadlines and recorded moments as nullable instants", () => {
    expectTypeOf<
      OnOrderPaid.HandlerArgs["state"]["nextReminder"]
    >().toEqualTypeOf<Instant | null>();
    expectTypeOf<OnOrderPaid.HandlerArgs["state"]["paidAt"]>().toEqualTypeOf<Instant | null>();
    expectTypeOf<AtTimeout.DeadlineArgs["state"]["nextReminder"]>().toEqualTypeOf<Instant | null>();
    expectTypeOf<Instant>().toExtend<string>();
    expectTypeOf<string>().not.toExtend<Instant>();
  });

  it("narrow the deadline that came due in its at- handler, and only that one", () => {
    expectTypeOf<AtNextReminder.DeadlineArgs["state"]["nextReminder"]>().toEqualTypeOf<Instant>();
    expectTypeOf<AtNextReminder.DeadlineArgs["state"]["paidAt"]>().toEqualTypeOf<Instant | null>();
    expectTypeOf<AtNextReminder.DeadlineArgs["state"]["reminders"]>().toEqualTypeOf<number>();
  });

  it("process state: personal() reads as possibly null, person() as declared", () => {
    expectTypeOf<OnOrderPaid.HandlerArgs["state"]["contact"]>().toEqualTypeOf<string | null>();
    expectTypeOf<AtNextReminder.DeadlineArgs["state"]["contact"]>().toEqualTypeOf<string | null>();
    expectTypeOf<OnOrderPaid.HandlerArgs["state"]["customerId"]>().toEqualTypeOf<string | null>();
    expectTypeOf<OrderPayment.StateArgs["personal"]>().toEqualTypeOf<PersonalFunction>();
    expectTypeOf<OrderPayment.StateArgs["person"]>().toEqualTypeOf<PersonFunction>();
  });

  it("give every process handler after(), from a duration to an instant", () => {
    expectTypeOf<OnOrderPaid.HandlerArgs["after"]>().parameter(0).toEqualTypeOf<DurationInput>();
    expectTypeOf<OnOrderPaid.HandlerArgs["after"]>().returns.toEqualTypeOf<Instant>();
    expectTypeOf<AtNextReminder.DeadlineArgs["after"]>().returns.toEqualTypeOf<Instant>();
    expectTypeOf<AtTimeout.DeadlineArgs["after"]>().returns.toEqualTypeOf<Instant>();
    expectTypeOf<OnCustomerRegistered.HandlerArgs["after"]>().returns.toEqualTypeOf<Instant>();
  });

  it("hand the state schema deadline() and instant() next to z", () => {
    expectTypeOf<OrderPayment.StateArgs>().toHaveProperty("z");
    expectTypeOf<OrderPayment.StateArgs>().toHaveProperty("deadline");
    expectTypeOf<OrderPayment.StateArgs>().toHaveProperty("instant");
  });
});

describe("read models", () => {
  it("derive the row type from fields, with optional columns optional", () => {
    expectTypeOf<ProjectOrderPaid.Args["table"]>().toEqualTypeOf<Table<OrderSummaryRow>>();
    expectTypeOf<ProjectOrderPaid.Args["event"]["type"]>().toEqualTypeOf<"OrderPaid">();
    expectTypeOf<ProjectOrderPaid.Args["client"]>().toEqualTypeOf<
      ReadClient<OrderSummaryRow, unknown>
    >();
  });

  it("type repositoryData from what repository returns", () => {
    expectTypeOf<GetOrder.HandlerArgs["repositoryData"]>().toEqualTypeOf<OrderSummaryRow | null>();
    expectTypeOf<ListUnpaidOrders.HandlerArgs["repositoryData"]>().toEqualTypeOf<
      readonly OrderSummaryRow[]
    >();
    expectTypeOf<GetOrder.RepositoryArgs["orderId"]>().toEqualTypeOf<string>();
  });

  it("hand a query's repository and handler the actor of the client that asked", () => {
    expectTypeOf<GetOrder.HandlerArgs["actor"]>().toEqualTypeOf<string | undefined>();
    expectTypeOf<GetOrder.RepositoryArgs["actor"]>().toEqualTypeOf<string | undefined>();
    expectTypeOf<CustomerOverview.HandlerArgs["actor"]>().toEqualTypeOf<string | undefined>();
  });

  it("filter a table by value or by the operators of each field's type", () => {
    type FindMany = Parameters<GetOrder.HandlerArgs["table"]["findMany"]>[0];
    expectTypeOf<NonNullable<FindMany>["where"]>().toEqualTypeOf<
      Where<OrderSummaryRow> | undefined
    >();
    expectTypeOf<Where<OrderSummaryRow>["total"]>().toEqualTypeOf<
      number | RangeFilter<number> | undefined
    >();
    expectTypeOf<Where<OrderSummaryRow>["orderId"]>().toEqualTypeOf<
      string | RangeFilter<string> | undefined
    >();
    expectTypeOf<Where<OrderSummaryRow>["paidAt"]>().toEqualTypeOf<
      Date | null | RangeFilter<Date> | undefined
    >();
    interface Flags {
      readonly status: "placed" | "paid";
      readonly active: boolean;
      readonly archived?: boolean;
      readonly tags: readonly string[];
    }
    expectTypeOf<Where<Flags>["status"]>().toEqualTypeOf<
      "placed" | "paid" | RangeFilter<"placed" | "paid"> | undefined
    >();
    expectTypeOf<Where<Flags>["active"]>().toEqualTypeOf<
      boolean | SetFilter<boolean> | undefined
    >();
    expectTypeOf<Where<Flags>["archived"]>().toEqualTypeOf<
      boolean | null | SetFilter<boolean> | undefined
    >();
    expectTypeOf<Where<Flags>["tags"]>().toEqualTypeOf<readonly string[] | undefined>();
    expectTypeOf<SetFilter<boolean>>().toEqualTypeOf<{
      readonly ne?: boolean | null | undefined;
      readonly in?: readonly boolean[] | undefined;
    }>();
    expectTypeOf<Parameters<Table<Flags>["update"]>[0]>().toEqualTypeOf<Where<Flags>>();
    expectTypeOf<Parameters<Table<Flags>["delete"]>[0]>().toEqualTypeOf<Where<Flags>>();
    expectTypeOf<Parameters<Table<Flags>["findOne"]>[0]>().toEqualTypeOf<Where<Flags>>();
    expectTypeOf<Parameters<Table<Flags>["count"]>[0]>().toEqualTypeOf<Where<Flags> | undefined>();
  });

  it("type a table from how its view stores each field, not from the values alone", () => {
    expectTypeOf<CustomerDirectoryFieldTypes>().toEqualTypeOf<{
      readonly customerId: "string";
      readonly email: "sealed";
      readonly tier: "json";
      readonly newsletter: "boolean";
    }>();
    expectTypeOf<OrderSummaryFieldTypes>().toEqualTypeOf<{
      readonly orderId: "string";
      readonly customerId: "string";
      readonly status: "string";
      readonly total: "number";
      readonly paidAt: "date";
    }>();
    type Customers = Table<CustomerDirectoryRow, CustomerDirectoryFieldTypes>;
    expectTypeOf<GetCustomer.RepositoryArgs["table"]>().toEqualTypeOf<Customers>();
    expectTypeOf<GetCustomer.HandlerArgs["table"]>().toEqualTypeOf<Customers>();
    expectTypeOf<ProjectCustomerRegistered.Args["table"]>().toEqualTypeOf<Customers>();
    expectTypeOf<ProjectOrderPaid.Args["table"]>().toEqualTypeOf<
      Table<GeneratedOrderSummaryRow, OrderSummaryFieldTypes>
    >();
    type CustomerWhere = Where<CustomerDirectoryRow, CustomerDirectoryFieldTypes>;
    expectTypeOf<NonNullable<Parameters<Customers["findMany"]>[0]>["where"]>().toEqualTypeOf<
      CustomerWhere | undefined
    >();
    expectTypeOf<CustomerWhere["tier"]>().toEqualTypeOf<"regular" | "vip" | null | undefined>();
    expectTypeOf<CustomerWhere["newsletter"]>().toEqualTypeOf<
      boolean | null | SetFilter<boolean> | undefined
    >();
    expectTypeOf<CustomerWhere["email"]>().toEqualTypeOf<undefined>();
    expectTypeOf<Where<CustomerDirectoryRow>["tier"]>().toEqualTypeOf<
      "regular" | "vip" | null | RangeFilter<"regular" | "vip"> | undefined
    >();
  });

  it("refuse in the types what the runtime refuses: operators on JSON, a range on a boolean", () => {
    const filter = (table: GetCustomer.RepositoryArgs["table"]) => {
      table.findMany({ where: { tier: "vip", newsletter: { ne: false } } });
      // @ts-expect-error a field sealed at rest without a blind index is never matched
      table.findMany({ where: { email: "ana@example.com" } });
      // @ts-expect-error nor sorted by
      table.findMany({ orderBy: { field: "email", direction: "asc" } });
      table.count({ newsletter: { in: [true] }, customerId: { in: ["c-1"] } });
      table.delete({ tier: null });
      // @ts-expect-error a JSON field takes no range, even one whose values are strings
      table.findMany({ where: { tier: { gt: "regular" } } });
      // @ts-expect-error a JSON field takes no membership
      table.count({ tier: { in: ["vip"] } });
      // @ts-expect-error a JSON field takes no inequality
      table.update({ tier: { ne: "vip" } }, { newsletter: true });
      // @ts-expect-error a boolean has no order to range over
      table.findOne({ newsletter: { gt: false } });
      // @ts-expect-error a boolean has no order to range over
      table.delete({ newsletter: { lte: true } });
      // @ts-expect-error an operator the table does not know
      table.findMany({ where: { customerId: { like: "a%" } } });
    };
    expectTypeOf(filter).toBeFunction();
  });

  it("pick a field's operators by how it is stored, and by its value without a view", () => {
    expectTypeOf<FieldFilter<string, "json">>().toEqualTypeOf<string>();
    expectTypeOf<FieldFilter<number | undefined, "json">>().toEqualTypeOf<
      number | null | undefined
    >();
    expectTypeOf<FieldFilter<boolean, "boolean">>().toEqualTypeOf<boolean | SetFilter<boolean>>();
    expectTypeOf<FieldFilter<Date, "date">>().toEqualTypeOf<Date | RangeFilter<Date>>();
    expectTypeOf<FieldFilter<string>>().toEqualTypeOf<string | RangeFilter<string>>();
    expectTypeOf<FieldFilter<{ a: 1 }>>().toEqualTypeOf<{ a: 1 }>();
    interface Mixed {
      readonly id: string;
      readonly at?: Date;
      readonly on: boolean;
      readonly count: number;
      readonly doc: { readonly a: number };
    }
    expectTypeOf<FieldTypesOfRow<Mixed>>().toEqualTypeOf<{
      readonly id: "string";
      readonly at: "date";
      readonly on: "boolean";
      readonly count: "number";
      readonly doc: "json";
    }>();
    expectTypeOf<Table<Mixed>>().toEqualTypeOf<Table<Mixed, FieldTypesOfRow<Mixed>>>();
    interface Unions {
      readonly key: string | number;
      readonly either: string | { readonly a: number };
    }
    expectTypeOf<FieldTypesOfRow<Unions>>().toEqualTypeOf<{
      readonly key: "string" | "number";
      readonly either: "json";
    }>();
    expectTypeOf<Where<Unions>["key"]>().toEqualTypeOf<
      string | number | RangeFilter<string | number> | undefined
    >();
    expectTypeOf<FieldTypesOfRow<Mixed>>().toExtend<FieldTypes<Mixed>>();
    const view = {
      fields: ({ f }: FieldsArgs) => ({ id: f.string().primaryKey(), doc: f.json<string>() }),
    };
    expectTypeOf<FieldTypesOf<typeof view>>().toEqualTypeOf<{
      readonly id: "string";
      readonly doc: "json";
    }>();
    expectTypeOf<FieldTypesOf<{ fields: string }>>().toBeNever();
  });

  it("let a table typed from its view go where a table typed from its row is expected, unless a field is sealed, which the row's values cannot tell", () => {
    expectTypeOf<Table<GeneratedOrderSummaryRow, OrderSummaryFieldTypes>>().toExtend<
      Table<GeneratedOrderSummaryRow>
    >();
    expectTypeOf<Table<CustomerDirectoryRow, CustomerDirectoryFieldTypes>>().not.toExtend<
      Table<CustomerDirectoryRow>
    >();
  });

  it("match a field sealed at rest only through its blind index, by equality, ne or in, and never sort by it", () => {
    interface Customer {
      readonly customerId: string;
      readonly email: string | null;
      readonly note: string | null;
      readonly joined: Date;
    }
    const view = {
      fields: ({ f }: FieldsArgs) => ({
        customerId: f.string().primaryKey().person(),
        email: f.string().personal().unique(),
        note: f.string().personal(),
        joined: f.date().personal({ clear: true }),
      }),
    };
    type Types = FieldTypesOf<typeof view>;
    expectTypeOf<Types>().toEqualTypeOf<{
      readonly customerId: "string";
      readonly email: "lookup";
      readonly note: "sealed";
      readonly joined: "date";
    }>();
    expectTypeOf<Where<Customer, Types>["email"]>().toEqualTypeOf<
      string | null | SetFilter<string> | undefined
    >();
    expectTypeOf<Where<Customer, Types>["note"]>().toEqualTypeOf<undefined>();
    expectTypeOf<Where<Customer, Types>["joined"]>().toEqualTypeOf<
      Date | RangeFilter<Date> | undefined
    >();
    expectTypeOf<OrderableField<Customer, Types>>().toEqualTypeOf<"customerId" | "joined">();
    expectTypeOf<LookupField<Customer, Types>>().toEqualTypeOf<"email">();
    expectTypeOf<SealedField<Customer, Types>>().toEqualTypeOf<"email" | "note">();
    expectTypeOf<UnrestrictedOptions<Customer, Types>["matching"]>().toEqualTypeOf<
      readonly ("email" | "note")[]
    >();
    expectTypeOf<FieldFilter<string | null, "lookup">>().toEqualTypeOf<
      string | null | SetFilter<string>
    >();
    expectTypeOf<FieldFilter<string | null, "sealed">>().toBeNever();
    const use = async (
      table: Table<Customer, Types>,
      client: ReadClient<Customer, unknown, Types>,
    ) => {
      await table.findOne({ email: "ana@example.com" });
      await table.count({ email: { in: ["a@x", "b@x"] } });
      await table.findMany({
        where: { email: { ne: null } },
        orderBy: { field: "joined", direction: "desc" },
      });
      expectTypeOf(await client.blindIndex("email", "ana@example.com")).toEqualTypeOf<string>();
      expectTypeOf(await client.blindIndexes("email", "ana@example.com")).toEqualTypeOf<
        readonly string[]
      >();
      client.unrestricted("c", { matching: ["email", "note"] });
      // @ts-expect-error a field in the clear is not sealed, so a statement names none of it
      client.unrestricted("c", { matching: ["joined"] });
      // @ts-expect-error nor every index of one
      await client.blindIndexes("note", "x");
      // @ts-expect-error a blind index matches by equality, never by a range
      await table.findOne({ email: { gt: "a" } });
      // @ts-expect-error a field sealed without a blind index is never matched
      await table.findOne({ note: "x" });
      // @ts-expect-error nor sorted by, nor is one with a blind index
      await table.findMany({ orderBy: { field: "email", direction: "asc" } });
      // @ts-expect-error a field without a blind index has none to compute
      await client.blindIndex("note", "x");
      // @ts-expect-error a field in the clear has none either
      await client.blindIndex("joined", new Date());
    };
    expectTypeOf(use).toBeFunction();
  });

  it("type a query's client from its view, blind indexes included", () => {
    expectTypeOf<GetCustomer.RepositoryArgs["client"]>().toEqualTypeOf<
      ReadClient<CustomerDirectoryRow, unknown, CustomerDirectoryFieldTypes>
    >();
    expectTypeOf<ProjectCustomerRegistered.Args["client"]>().toEqualTypeOf<
      ReadClient<CustomerDirectoryRow, unknown, CustomerDirectoryFieldTypes>
    >();
    expectTypeOf<
      Parameters<
        ReadClient<CustomerDirectoryRow, unknown, CustomerDirectoryFieldTypes>["blindIndex"]
      >[0]
    >().toBeNever();
  });

  it("let a query compose other queries through the typed facade", () => {
    expectTypeOf<CustomerOverview.HandlerArgs["queries"]>().toHaveProperty("getOrder");
    expectTypeOf<Queries["customerOverview"]>().returns.toEqualTypeOf<
      Promise<{
        unpaidCount: number;
        outstanding: number;
        outstandingUsd: number;
        lastStatus: string | null;
      }>
    >();
  });
});

describe("facades", () => {
  it("expose every command with its payload and dispatch options", () => {
    expectTypeOf<Commands>().toHaveProperty("placeOrder");
    expectTypeOf<Commands>().toHaveProperty("registerCustomer");
    expectTypeOf<Commands["payOrder"]>().parameter(0).toEqualTypeOf<{
      orderId: string;
      method: "card" | "transfer";
      reference: string;
    }>();
    expectTypeOf<Parameters<Commands["payOrder"]>[1]>().toEqualTypeOf<
      DispatchOptions | undefined
    >();
    expectTypeOf<DispatchOptions["signal"]>().toEqualTypeOf<AbortSignal | undefined>();
    expectTypeOf<DispatchOptions["idempotencyKey"]>().toEqualTypeOf<string | undefined>();
    expectTypeOf<ReturnType<Commands["payOrder"]>>().toEqualTypeOf<Promise<DispatchResult>>();
    expectTypeOf<DispatchResult>().toEqualTypeOf<StoredDispatch | ScheduledDispatch>();
    expectTypeOf<StoredDispatch>().toEqualTypeOf<{
      readonly scheduled: false;
      readonly aggregateType: string;
      readonly aggregateId: string;
      readonly version: number;
      readonly eventIds: readonly string[];
      readonly eventTypes: readonly string[];
      readonly position: number;
    }>();
    expectTypeOf<ScheduledDispatch>().toEqualTypeOf<{
      readonly scheduled: true;
      readonly aggregateType: string;
      readonly aggregateId: string;
      readonly executeAt: string;
    }>();
    expectTypeOf<DispatchResult>().not.toHaveProperty("rejected");
    expectTypeOf<BoundaApp<Registry>["catchUpReadModels"]>()
      .parameter(0)
      .toEqualTypeOf<CatchUpReadModelsArgs | undefined>();
    expectTypeOf<CatchUpReadModelsArgs["through"]>().toEqualTypeOf<DispatchResult | undefined>();
    expectTypeOf<Consistency>().toEqualTypeOf<"read-your-writes" | "eventual">();
  });

  it("type a command's result by whether it has a delay", async () => {
    const payment = { orderId: "o-1", method: "card", reference: "r-1" } as const;
    const signal = new AbortController().signal;
    expectTypeOf(commands.payOrder(payment)).resolves.toEqualTypeOf<StoredDispatch>();
    expectTypeOf(commands.payOrder(payment, { signal })).resolves.toEqualTypeOf<StoredDispatch>();
    expectTypeOf(
      commands.payOrder(payment, { correlationId: "c-1" }),
    ).resolves.toEqualTypeOf<StoredDispatch>();
    expectTypeOf(
      commands.payOrder(payment, { idempotencyKey: "req-1" }),
    ).resolves.toEqualTypeOf<StoredDispatch>();
    expectTypeOf(
      commands.payOrder(payment, { idempotencyKey: "req-1", delay: "1h" }),
    ).resolves.toEqualTypeOf<ScheduledDispatch>();
    expectTypeOf(
      commands.payOrder(payment, { delay: "1h", signal }),
    ).resolves.toEqualTypeOf<ScheduledDispatch>();
    expectTypeOf(commands.payOrder(payment, options)).resolves.toEqualTypeOf<DispatchResult>();
    expectTypeOf((await commands.payOrder(payment)).eventTypes).toEqualTypeOf<readonly string[]>();
  });

  it("type the result of a command without a payload, or with an optional one, the same way", () => {
    interface Bare {
      readonly handler: () => readonly [];
    }
    interface Loose {
      readonly payload?: unknown;
      readonly handler: () => readonly [];
    }
    const bare = {} as CommandInvoker<Bare>;
    const loose = {} as CommandInvoker<Loose>;
    expectTypeOf(bare()).resolves.toEqualTypeOf<StoredDispatch>();
    expectTypeOf(bare({ delay: "1h" })).resolves.toEqualTypeOf<ScheduledDispatch>();
    expectTypeOf(bare(options)).resolves.toEqualTypeOf<DispatchResult>();
    expectTypeOf(loose()).resolves.toEqualTypeOf<StoredDispatch>();
    expectTypeOf(loose(undefined, { delay: "1h" })).resolves.toEqualTypeOf<ScheduledDispatch>();
    expectTypeOf(loose(undefined, options)).resolves.toEqualTypeOf<DispatchResult>();
  });

  it("match the facades derived from the runtime registry", () => {
    expectTypeOf<CommandsFacade<Registry>>().toEqualTypeOf<Commands>();
    expectTypeOf<QueriesFacade<Registry>>().toEqualTypeOf<Queries>();
  });

  it("are the project's through register.d.ts, without a type argument", () => {
    expectTypeOf<AppRegistry>().toEqualTypeOf<Registry>();
    expectTypeOf<BoundaApp["commands"]>().toEqualTypeOf<Commands>();
    expectTypeOf<BoundaApp["queries"]>().toEqualTypeOf<Queries>();
    expectTypeOf<BoundaClient["commands"]>().toEqualTypeOf<Commands>();
    expectTypeOf<BoundaClient["queries"]>().toEqualTypeOf<Queries>();
  });

  it("are what a request sees of the app, wherever it runs", () => {
    expectTypeOf<BoundaApp<Registry>>().toExtend<BoundaClient<Registry>>();
  });

  it("bind a client to who acts with as, which answers a client of the same registry", () => {
    expectTypeOf<BoundaClient["as"]>().toEqualTypeOf<(actor: string) => BoundaClient>();
    expectTypeOf<BoundaApp<Registry>["as"]>().toEqualTypeOf<
      (actor: string) => BoundaClient<Registry>
    >();
    const client = {} as BoundaClient;
    expectTypeOf(client.as("user-1").commands).toEqualTypeOf<Commands>();
    expectTypeOf(client.as("user-1").as("user-2").queries).toEqualTypeOf<Queries>();
    expectTypeOf(MAX_ACTOR_LENGTH).toEqualTypeOf<number>();
    expectTypeOf(checkActor).toEqualTypeOf<CheckActorFunction>();
    // @ts-expect-error an actor is an id, never an object with a name or an email
    void client.as({ id: "user-1", email: "ada@example.com" });
    // @ts-expect-error a bound client has no lifecycle: only the app starts and stops
    void client.as("user-1").stop();
  });

  it("read the global stream by position, every event as it was stored", () => {
    const client = {} as BoundaClient;
    expectTypeOf(client.events.read).parameter(0).toEqualTypeOf<ReadEventsArgs | undefined>();
    expectTypeOf<ReadEventsArgs>().toEqualTypeOf<{
      readonly after?: number;
      readonly limit?: number;
    }>();
    expectTypeOf(client.events.read()).resolves.toEqualTypeOf<readonly StoredEvent[]>();
    expectTypeOf<StoredEvent["payload"]>().toBeUnknown();
    expectTypeOf<StoredEvent["metadata"]>().toEqualTypeOf<EventMetadata>();
    // @ts-expect-error a position is a number
    void client.events.read({ after: "3" });
  });

  it("expose every query with the result type its handler returns", () => {
    expectTypeOf<Queries["getOrder"]>().returns.toEqualTypeOf<Promise<OrderSummaryRow | null>>();
    expectTypeOf<Queries["listUnpaidOrders"]>().returns.toEqualTypeOf<
      Promise<{ orders: readonly OrderSummaryRow[]; outstanding: number }>
    >();
    expectTypeOf<Queries["listUnpaidOrders"]>()
      .parameter(0)
      .toEqualTypeOf<{ customerId: string; limit?: number | undefined }>();
  });

  it("apply defaults before the repository and the handler see the payload", () => {
    expectTypeOf<ListUnpaidOrders.RepositoryArgs["limit"]>().toEqualTypeOf<number>();
    expectTypeOf<
      ListUnpaidOrders.HandlerArgs["query"]["payload"]["limit"]
    >().toEqualTypeOf<number>();
  });
});

describe("operations", () => {
  it("types the status every client reads, without text, and the scopes of the tables", () => {
    expectTypeOf<BoundaClient["status"]>().toEqualTypeOf<() => Promise<AppStatus>>();
    expectTypeOf<BoundaApp["status"]>().toEqualTypeOf<BoundaClient["status"]>();
    // A part whose store cannot be read comes back marked, never as a rejection: narrow on
    // `unreadable`, and `unreadableParts` names every such part.
    expectTypeOf<UnreadableStatus>().toEqualTypeOf<{ readonly unreadable: true }>();
    expectTypeOf<UnreadableRetentionStatus>().toExtend<UnreadableStatus>();
    expectTypeOf(unreadableParts).toEqualTypeOf<UnreadablePartsFunction>();
    expectTypeOf(isUnreadable).toEqualTypeOf<IsUnreadableFunction>();
    expectTypeOf<IsUnreadableFunction>().toEqualTypeOf<
      (part: unknown) => part is UnreadableStatus
    >();
    const found = {} as AppStatus["restoresFound"];
    if (!isUnreadable(found)) expectTypeOf(found).toEqualTypeOf<number>();
    expectTypeOf<UnreadablePartsFunction>().toEqualTypeOf<
      (status: AppStatus) => readonly string[]
    >();
    expectTypeOf<AppStatus["schema"]>().toEqualTypeOf<
      readonly (SchemaStatus | UnreadableSchemaStatus)[]
    >();
    expectTypeOf<UnreadableSchemaStatus>().toEqualTypeOf<{
      readonly database: string;
      readonly unreadable: true;
    }>();
    expectTypeOf<AppStatus["lag"]>().toEqualTypeOf<StatusLag | UnreadableStatus>();
    // Once the tenant is forgotten: whether its database may be deleted.
    expectTypeOf<AppStatus["forgottenTenant"]>().toEqualTypeOf<
      ForgottenTenantStatus | null | UnreadableStatus
    >();
    expectTypeOf<ForgottenTenantStatus>().toEqualTypeOf<{
      readonly recipientsTold: boolean;
      readonly forgetLedgerCleared: boolean | null;
      readonly fileKeysDestroyed: boolean;
    }>();
    // `getLag()` degrades the same way, a subscriber at a time; `maxLag` is `null` while one is
    // unread, so it never reads as caught up.
    expectTypeOf<AppLag>().toEqualTypeOf<{
      readonly lastPosition: number;
      readonly subscribers: readonly (SubscriberLag | UnreadableSubscriberLag)[];
      readonly maxLag: number | null;
      readonly waitingDeadlines: number;
      readonly forgetLedger: ForgetLedgerLag | null;
      readonly personalDataBackfill: PersonalDataBackfillLag | null | UnreadableStatus;
      readonly frozen: boolean;
    }>();
    expectTypeOf<BoundaClient["getLag"]>().toEqualTypeOf<() => Promise<AppLag>>();
    expectTypeOf<StatusLag>().toEqualTypeOf<Omit<AppLag, "personalDataBackfill" | "frozen">>();
    expectTypeOf<UnreadableSubscriberLag>().toEqualTypeOf<{
      readonly subscriber: string;
      readonly failing?: SubscriberFailing;
      readonly unreadable: true;
    }>();
    expectTypeOf<AppStatus["subscriberFailures"]>().toEqualTypeOf<
      readonly SubscriberFailureStatus[] | UnreadableStatus
    >();
    expectTypeOf<AppStatus["recipients"]>().toEqualTypeOf<
      readonly RecipientStatus[] | UnreadableStatus
    >();
    expectTypeOf<AppStatus["files"]>().not.toExtend<UnreadableStatus>();
    expectTypeOf<SchemaStatus>().toEqualTypeOf<{
      readonly database: string;
      readonly scope: string;
      readonly version: number;
      readonly latest: number;
    }>();
    expectTypeOf<SchemaVersion>().toEqualTypeOf<{
      readonly scope: string;
      readonly version: number;
      readonly latest: number;
    }>();
    expectTypeOf<SchemaScopeName>().toEqualTypeOf<
      "storage" | "checkpoints" | "forget-ledger" | "tenant-keys"
    >();
    expectTypeOf<Adapter["schemaVersions"]>().toEqualTypeOf<
      () => Promise<readonly SchemaVersion[]>
    >();
    expectTypeOf<Adapter["migrate"]>().toEqualTypeOf<
      (scopes: readonly SchemaScopeName[]) => Promise<readonly SchemaVersion[]>
    >();
    expectTypeOf<AppStatus["restoresFound"]>().toEqualTypeOf<number | UnreadableStatus>();
    expectTypeOf<AppStatus["keyRotation"]>().toEqualTypeOf<
      KeyRotationStatus | null | UnreadableStatus
    >();
    expectTypeOf<AppStatus["retention"]>().toEqualTypeOf<
      RetentionStatus | null | UnreadableStatus
    >();
    expectTypeOf<
      AppStatus["deadLetterRetention"]
    >().toEqualTypeOf<DeadLetterRetentionStatus | null>();
    expectTypeOf<
      AppStatus["subscriberFailureRetention"]
    >().toEqualTypeOf<SubscriberFailureRetentionStatus | null>();
    expectTypeOf<SubscriberFailureRetentionStatus>().toEqualTypeOf<
      | { readonly retentionMs: number; readonly nextDueAt: string | null; readonly held: number }
      | { readonly retentionMs: number; readonly unreadable: true }
    >();
    expectTypeOf<AppStatus["forgetLedger"]>().toEqualTypeOf<
      ForgetLedgerReconciliationStatus | null | UnreadableStatus
    >();
    // Nothing counted before this instance's first reconciliation.
    expectTypeOf<ForgetLedgerReconciliationStatus["waiting"]>().toEqualTypeOf<number | null>();
    expectTypeOf<ForgetLedgerReconciliationStatus["blocked"]>().toEqualTypeOf<number | null>();
    expectTypeOf<AppStatus["personalDataBackfill"]>().toEqualTypeOf<
      PersonalDataBackfillLag | null | UnreadableStatus
    >();
    expectTypeOf<
      "errorMessage" | "errorStack" extends keyof SubscriberFailureStatus ? true : false
    >().toEqualTypeOf<false>();
    expectTypeOf<SubscriberFailureStatus["current"]>().toEqualTypeOf<boolean | null>();
    expectTypeOf<KeyRotationStatus>().toEqualTypeOf<{
      readonly kid: string;
      readonly previous: readonly string[];
      readonly pending: number;
      readonly completeAt: string | null;
      readonly reseal: ResealStatus | null;
    }>();
    expectTypeOf<ResealStatus>().toEqualTypeOf<{
      readonly step: ResealStep | "complete";
      readonly startedAt: string | null;
      readonly completedAt: string | null;
      readonly superseded: number;
    }>();
    expectTypeOf<RetentionStatus>().toEqualTypeOf<{
      readonly categories: readonly CategoryRetentionStatus[];
      readonly keptBeyond: number;
    }>();
    expectTypeOf<CategoryRetentionStatus>().toEqualTypeOf<{
      readonly category: string;
      readonly retention: string;
      readonly due: number;
      readonly nextDueAt: string | null;
    }>();
  });

  it("opens a subscriber's last failure only through a recorded call", () => {
    expectTypeOf<BoundaClient["subscriberFailures"]>().toEqualTypeOf<SubscriberFailures>();
    expectTypeOf<SubscriberFailures["list"]>().toEqualTypeOf<
      (options?: IncludeRestrictedOptions) => Promise<readonly SubscriberFailure[]>
    >();
    expectTypeOf<SubscriberFailures["get"]>().toEqualTypeOf<
      (subscriber: string, options?: IncludeRestrictedOptions) => Promise<SubscriberFailure | null>
    >();
    expectTypeOf<SubscriberFailure["restricted"]>().toEqualTypeOf<true | undefined>();
    expectTypeOf<IncludeRestrictedOptions>().toEqualTypeOf<{
      readonly includeRestricted?: RestrictionBasis;
    }>();
    expectTypeOf<SubscriberFailure["errorMessage"]>().toEqualTypeOf<string | null>();
    expectTypeOf<SubscriberFailure["errorStack"]>().toEqualTypeOf<string | null | undefined>();
    expectTypeOf<SubscriberFailure["readPersons"]>().toEqualTypeOf<readonly string[] | undefined>();
    expectTypeOf<StoredSubscriberFailure["person"]>().toEqualTypeOf<string | null>();
    expectTypeOf<SubscriberFailure["resolvedAt"]>().toEqualTypeOf<string | null>();
  });

  it("declares a restore on the app, and keeps the ledger's marks outside the database", () => {
    expectTypeOf<BoundaApp["restored"]>().toEqualTypeOf<
      (options?: RestoredOptions) => Promise<RestoreDeclaration>
    >();
    expectTypeOf<RestoredOptions>().toEqualTypeOf<{ readonly again?: boolean }>();
    expectTypeOf<RestoreDeclaration>().toEqualTypeOf<{ readonly counted: boolean }>();
    expectTypeOf<ForgetLedger["readMark"]>().toEqualTypeOf<
      (name: string) => Promise<readonly ForgetLedgerMark[]>
    >();
    expectTypeOf<ForgetLedger["raiseMark"]>().toEqualTypeOf<
      (name: string, mark: ForgetLedgerMark) => Promise<void>
    >();
    expectTypeOf<ForgetLedger["pruneMarks"]>().toEqualTypeOf<
      ((name: string, before: string) => Promise<void>) | undefined
    >();
    expectTypeOf<ForgetLedgerMark>().toEqualTypeOf<{
      readonly value: number;
      readonly raisedAt: string;
      readonly ended?: number;
      readonly endedOwn?: true;
    }>();
  });

  it("clears a forgotten tenant's ledger, which every ledger can", () => {
    expectTypeOf<ForgetLedger["clear"]>().toEqualTypeOf<() => Promise<boolean>>();
    // @ts-expect-error a ledger of your own clears its store's entries and marks too
    const _cannotClear: ForgetLedger = {
      append: async () => undefined,
      read: async () => [],
      readMark: async () => [],
      raiseMark: async () => undefined,
    };
  });

  it("names a process given up as abandoned", () => {
    expectTypeOf<ProcessStatus>().toEqualTypeOf<
      "started" | "completed" | "failed" | "timed_out" | "abandoned"
    >();
  });
});

describe("fields that hold no personal data", () => {
  it("gives notPersonal to an event's and a command's payload and a process's state, not a query's", () => {
    expectTypeOf<EventPayloadArgs["notPersonal"]>().toEqualTypeOf<NotPersonalFunction>();
    expectTypeOf<CommandPayloadArgs["notPersonal"]>().toEqualTypeOf<NotPersonalFunction>();
    expectTypeOf<ProcessStateArgs["notPersonal"]>().toEqualTypeOf<NotPersonalFunction>();
    expectTypeOf<PayloadArgs>().not.toHaveProperty("notPersonal");
  });

  it("validates and reads a field marked notPersonal as its schema does, never null", () => {
    type Sku = NotPersonalSchema<ZodString>;
    expectTypeOf<ZodOutput<Sku>>().toEqualTypeOf<string>();
    expectTypeOf<ZodInput<Sku>>().toEqualTypeOf<string>();
  });

  it("leaves a column marked .notPersonal() typed as it is, and counts it as no mark", () => {
    const view = {
      fields: ({ f }: FieldsArgs) => ({
        day: f.string().primaryKey().notPersonal(),
        note: f.string().optional().notPersonal(),
      }),
      holdsPersonalData: false as const,
    };
    expectTypeOf<RowOf<typeof view>>().toEqualTypeOf<{
      readonly day: string;
      readonly note?: string;
    }>();
    expectTypeOf<ForgetsPersonalData<"totals", never, false, typeof view>>().toEqualTypeOf<true>();
  });
});

describe("reactions typed by what triggers them", () => {
  it("hands a policy and a projection that export on each event it names, told apart by type", () => {
    expectTypeOf<AuditSettlement.HandlerArgs["event"]["type"]>().toEqualTypeOf<
      "OrderPaid" | "OrderCancelled"
    >();
    expectTypeOf<ProjectOrderClosed.Args["event"]["type"]>().toEqualTypeOf<
      "OrderPaid" | "OrderCancelled"
    >();
    type Paid = Extract<AuditSettlement.HandlerArgs["event"], { readonly type: "OrderPaid" }>;
    expectTypeOf<Paid["payload"]["method"]>().toEqualTypeOf<"card" | "transfer">();
    type Cancelled = Extract<ProjectOrderClosed.Args["event"], { readonly type: "OrderCancelled" }>;
    expectTypeOf<Cancelled["aggregateId"]>().toEqualTypeOf<string>();
  });

  it("hands a policy, a projection and a process handler named after a former name the event it became", () => {
    expectTypeOf<ProjectOrderCreated.Args["event"]["type"]>().toEqualTypeOf<"OrderPlaced">();
    expectTypeOf<
      ArchiveOnOrderCreated.HandlerArgs["event"]["type"]
    >().toEqualTypeOf<"OrderPlaced">();
    expectTypeOf<ArchiveOnOrderCreated.HandlerArgs["event"]["payload"]>().toEqualTypeOf<
      NotifyOnOrderPlaced.HandlerArgs["event"]["payload"]
    >();
    expectTypeOf<OnOrderCreated.HandlerArgs["event"]["type"]>().toEqualTypeOf<"OrderPlaced">();
    expectTypeOf<
      OnOrderCreated.HandlerArgs["event"]["payload"]["customerId"]
    >().toEqualTypeOf<string>();
  });

  it("hands a reaction named after a merged name what its on names, which is the event it was merged into", () => {
    expectTypeOf<ProjectOrderSubmitted.Args["event"]["type"]>().toEqualTypeOf<"OrderPlaced">();
    expectTypeOf<ProjectOrderSubmitted.Args["event"]["payload"]>().toEqualTypeOf<
      ProjectOrderCreated.Args["event"]["payload"]
    >();
    expectTypeOf<
      keyof Registry["readModels"]["customerDirectory"]["projections"]["order"]
    >().toEqualTypeOf<"orderCreated" | "orderSubmitted">();
  });

  it("registers them under the names of their files", () => {
    expectTypeOf<keyof Registry["aggregates"]["order"]["policies"]>().toEqualTypeOf<
      | "archiveOnOrderCreated"
      | "auditSettlement"
      | "boundaAuditOnPersonalDataForgotten"
      | "boundaAuditOnProcessingRestrictionLifted"
      | "customerGreetOnCustomerRegistered"
      | "notifyOnOrderPlaced"
      | "sendReceiptOnOrderPaid"
    >();
    expectTypeOf<
      keyof Registry["aggregates"]["order"]["processes"]["orderPayment"]["handlers"]["order"]
    >().toEqualTypeOf<"orderCreated" | "orderPaid">();
    expectTypeOf<
      keyof Registry["readModels"]["orderSummary"]["projections"]["order"]
    >().toEqualTypeOf<"orderClosed" | "orderPaid" | "orderPlaced">();
  });
});
