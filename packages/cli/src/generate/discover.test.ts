import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { discoverProject } from "./discover.ts";
import type { ProjectModel } from "./model.ts";
import { ConventionError } from "./problems.ts";

const fixtureRoot = resolve(import.meta.dirname, "../../../core/test-types/fixtures/order-app");

const temporaryRoots: string[] = [];

// A module at an aggregate's root is an event only when it exports an event's function, and an
// upcast module holds a chain, so that is what one gets unless the test gives the content.
const contentOf = (file: string): string => {
  const module = /^[^/]+\/domain\/[^/]+\/([^/]+)\.ts$/.exec(file)?.[1];
  if (module?.endsWith(".upcast") === true) {
    return "export const upcasts = [(payload) => payload];\n";
  }
  return module === undefined || module === "state"
    ? "export {};\n"
    : "export const evolve = () => ({});\n";
};

const project = async (
  files: readonly (string | readonly [file: string, content: string])[],
): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "bounda-discover-"));
  temporaryRoots.push(root);
  for (const entry of files) {
    const [file, content] = typeof entry === "string" ? [entry, contentOf(entry)] : entry;
    const path = join(root, file);
    if (file.endsWith("/")) {
      await mkdir(path, { recursive: true });
      continue;
    }
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
  }
  return root;
};

// A path under the root with `/` on every platform, as the expectations are written.
const fromRoot = (root: string, path: string): string => relative(root, path).split(sep).join("/");

const problemsOf = async (root: string): Promise<readonly string[]> => {
  try {
    await discoverProject({ root });
  } catch (error) {
    if (error instanceof ConventionError) {
      return error.problems.map((problem) => `${fromRoot(root, problem.path)}: ${problem.message}`);
    }
    throw error;
  }
  return [];
};

afterAll(async () => {
  await Promise.all(temporaryRoots.map((root) => rm(root, { recursive: true, force: true })));
});

const relativePaths = (model: ProjectModel): Record<string, unknown> => ({
  aggregates: model.aggregates.map((aggregate) => ({
    name: aggregate.name,
    state: aggregate.state?.relativePath ?? null,
    events: aggregate.events.map((event) => [
      event.key,
      event.typeName,
      event.relativePath,
      event.upcasts?.relativePath ?? null,
    ]),
    upcasts: [...aggregate.events, ...aggregate.retired].flatMap((event) =>
      event.upcasts === null
        ? []
        : [
            [
              event.key,
              event.upcasts.chain,
              event.upcasts.formerly,
              event.upcasts.merged,
              event.upcasts.relativePath,
            ],
          ],
    ),
    retired: aggregate.retired.map((event) => [event.key, event.relativePath]),
    ports: aggregate.ports.map((port) => ({
      key: port.key,
      typeName: port.typeName,
      path: port.relativePath,
      implementations: port.implementations.map((implementation) => [
        implementation.name,
        implementation.relativePath,
      ]),
    })),
    commands: aggregate.commands.map((command) => [
      command.key,
      command.typeName,
      command.relativePath,
      command.upcasts?.relativePath ?? null,
    ]),
    policies: aggregate.policies.map((policy) => [
      policy.key,
      policy.triggerKeys,
      policy.relativePath,
    ]),
    processes: aggregate.processes.map((process) => ({
      key: process.key,
      typeName: process.typeName,
      path: process.relativePath,
      handlers: process.handlers.map((handler) => [
        handler.eventKey,
        handler.triggerKey,
        handler.relativePath,
      ]),
      deadlines: process.deadlines.map((deadline) => [deadline.field, deadline.relativePath]),
      stateUpcasts: process.stateUpcasts?.relativePath ?? null,
    })),
  })),
  readModels: model.readModels.map((readModel) => ({
    name: readModel.name,
    view: readModel.view.relativePath,
    ports: readModel.ports.map((port) => [
      port.key,
      port.relativePath,
      port.implementations.map((implementation) => implementation.relativePath),
    ]),
    projections: readModel.projections.map((projection) => [
      projection.eventKey,
      projection.triggerKeys,
      projection.relativePath,
    ]),
    queries: readModel.queries.map((query) => [query.key, query.typeName, query.relativePath]),
  })),
});

describe("discoverProject on the order-app fixture", () => {
  it("finds every module by convention, in a stable order", async () => {
    const model = await discoverProject({ root: fixtureRoot });
    expect(model.root).toBe(fixtureRoot);
    expect(model.appDir).toBe("app");
    expect(model.audit).toEqual({
      path: join(fixtureRoot, "bounda.audit.ts"),
      relativePath: "bounda.audit.ts",
    });
    expect(model.personalData).toEqual({
      path: join(fixtureRoot, "bounda.personal-data.ts"),
      relativePath: "bounda.personal-data.ts",
    });
    expect(relativePaths(model)).toEqual({
      aggregates: [
        {
          name: "customer",
          state: "app/domain/customer/state.ts",
          events: [
            [
              "customerRegistered",
              "CustomerRegistered",
              "app/domain/customer/customer-registered.ts",
              null,
            ],
          ],
          upcasts: [],
          retired: [],
          ports: [],
          commands: [
            [
              "registerCustomer",
              "RegisterCustomer",
              "app/domain/customer/commands/register-customer.ts",
              null,
            ],
          ],
          policies: [],
          processes: [],
        },
        {
          name: "order",
          state: "app/domain/order/state.ts",
          events: [
            ["orderCancelled", "OrderCancelled", "app/domain/order/order-cancelled.ts", null],
            ["orderPaid", "OrderPaid", "app/domain/order/order-paid.ts", null],
            [
              "orderPlaced",
              "OrderPlaced",
              "app/domain/order/order-placed.ts",
              "app/domain/order/order-placed.upcast.ts",
            ],
          ],
          upcasts: [
            [
              "orderPlaced",
              true,
              ["OrderCreated"],
              ["OrderSubmitted"],
              "app/domain/order/order-placed.upcast.ts",
            ],
            [
              "orderNoteAdded",
              false,
              ["OrderCommented"],
              [],
              "app/domain/order/order-note-added.upcast.ts",
            ],
          ],
          retired: [["orderNoteAdded", "app/domain/order/order-note-added.ts"]],
          ports: [
            {
              key: "auditLog",
              typeName: "AuditLog",
              path: "app/domain/order/audit-log.ts",
              implementations: [["memory", "app/domain/order/infrastructure/audit-log/memory.ts"]],
            },
            {
              key: "contacts",
              typeName: "Contacts",
              path: "app/domain/order/contacts.ts",
              implementations: [["memory", "app/domain/order/infrastructure/contacts/memory.ts"]],
            },
            {
              key: "inventory",
              typeName: "Inventory",
              path: "app/domain/order/inventory.ts",
              implementations: [
                ["fake", "app/domain/order/infrastructure/inventory/fake.ts"],
                ["http", "app/domain/order/infrastructure/inventory/http.ts"],
                ["memory", "app/domain/order/infrastructure/inventory/memory.ts"],
              ],
            },
            {
              key: "mailer",
              typeName: "Mailer",
              path: "app/domain/order/mailer.ts",
              implementations: [
                ["memory", "app/domain/order/infrastructure/mailer/memory.ts"],
                ["postmark", "app/domain/order/infrastructure/mailer/postmark.ts"],
              ],
            },
            {
              key: "reminders",
              typeName: "Reminders",
              path: "app/domain/order/reminders.ts",
              implementations: [["fake", "app/domain/order/infrastructure/reminders/fake.ts"]],
            },
          ],
          commands: [
            ["cancelOrder", "CancelOrder", "app/domain/order/commands/cancel-order.ts", null],
            [
              "payOrder",
              "PayOrder",
              "app/domain/order/commands/pay-order.ts",
              "app/domain/order/commands/pay-order.upcast.ts",
            ],
            ["placeOrder", "PlaceOrder", "app/domain/order/commands/place-order.ts", null],
          ],
          policies: [
            [
              "archiveOnOrderCreated",
              ["orderPlaced"],
              "app/domain/order/policies/archive-on-order-created.ts",
            ],
            [
              "auditSettlement",
              ["orderPaid", "orderCancelled"],
              "app/domain/order/policies/audit-settlement.ts",
            ],
            [
              "boundaAuditOnPersonalDataForgotten",
              ["personalDataForgotten"],
              "app/domain/order/policies/bounda/audit-on-personal-data-forgotten.ts",
            ],
            [
              "boundaAuditOnProcessingRestrictionLifted",
              ["processingRestrictionLifted"],
              "app/domain/order/policies/bounda/audit-on-processing-restriction-lifted.ts",
            ],
            [
              "customerGreetOnCustomerRegistered",
              ["customerRegistered"],
              "app/domain/order/policies/customer/greet-on-customer-registered.ts",
            ],
            [
              "notifyOnOrderPlaced",
              ["orderPlaced"],
              "app/domain/order/policies/notify-on-order-placed.ts",
            ],
            [
              "sendReceiptOnOrderPaid",
              ["orderPaid"],
              "app/domain/order/policies/send-receipt-on-order-paid.ts",
            ],
          ],
          processes: [
            {
              key: "orderPayment",
              typeName: "OrderPayment",
              path: "app/domain/order/processes/order-payment/index.ts",
              handlers: [
                [
                  "orderCreated",
                  "orderPlaced",
                  "app/domain/order/processes/order-payment/on-order-created.ts",
                ],
                [
                  "orderPaid",
                  "orderPaid",
                  "app/domain/order/processes/order-payment/on-order-paid.ts",
                ],
                [
                  "customerRegistered",
                  "customerRegistered",
                  "app/domain/order/processes/order-payment/customer/on-customer-registered.ts",
                ],
              ],
              deadlines: [
                ["nextReminder", "app/domain/order/processes/order-payment/at-next-reminder.ts"],
                ["timeout", "app/domain/order/processes/order-payment/at-timeout.ts"],
              ],
              stateUpcasts: "app/domain/order/processes/order-payment/state.upcast.ts",
            },
          ],
        },
      ],
      readModels: [
        {
          name: "customerDirectory",
          view: "app/read/customer-directory/view.ts",
          ports: [],
          projections: [
            [
              "personalDataForgotten",
              ["personalDataForgotten"],
              "app/read/customer-directory/projections/bounda/personal-data-forgotten.ts",
            ],
            [
              "customerRegistered",
              ["customerRegistered"],
              "app/read/customer-directory/projections/customer/customer-registered.ts",
            ],
            [
              "orderCreated",
              ["orderPlaced"],
              "app/read/customer-directory/projections/order/order-created.ts",
            ],
            [
              "orderSubmitted",
              ["orderPlaced"],
              "app/read/customer-directory/projections/order/order-submitted.ts",
            ],
          ],
          queries: [
            ["getCustomer", "GetCustomer", "app/read/customer-directory/queries/get-customer.ts"],
          ],
        },
        {
          name: "orderSummary",
          view: "app/read/order-summary/view.ts",
          ports: [
            [
              "rates",
              "app/read/order-summary/rates.ts",
              ["app/read/order-summary/infrastructure/rates/fixed.ts"],
            ],
          ],
          projections: [
            [
              "personalDataForgotten",
              ["personalDataForgotten"],
              "app/read/order-summary/projections/bounda/personal-data-forgotten.ts",
            ],
            [
              "processingRestricted",
              ["processingRestricted"],
              "app/read/order-summary/projections/bounda/processing-restricted.ts",
            ],
            [
              "orderClosed",
              ["orderPaid", "orderCancelled"],
              "app/read/order-summary/projections/order/order-closed.ts",
            ],
            ["orderPaid", ["orderPaid"], "app/read/order-summary/projections/order/order-paid.ts"],
            [
              "orderPlaced",
              ["orderPlaced"],
              "app/read/order-summary/projections/order/order-placed.ts",
            ],
          ],
          queries: [
            [
              "customerOverview",
              "CustomerOverview",
              "app/read/order-summary/queries/customer-overview.ts",
            ],
            ["getOrder", "GetOrder", "app/read/order-summary/queries/get-order.ts"],
            [
              "listUnpaidOrders",
              "ListUnpaidOrders",
              "app/read/order-summary/queries/list-unpaid-orders.ts",
            ],
          ],
        },
      ],
    });
  });

  it("takes the runtime's events in projections/bounda and policies/bounda, and only those", async () => {
    const root = await project([
      "app/domain/order/order-placed.ts",
      "app/domain/order/policies/bounda/audit-on-personal-data-forgotten.ts",
      "app/domain/order/policies/bounda/audit-on-personal-data-lost.ts",
      "app/read/summary/view.ts",
      "app/read/summary/projections/bounda/personal-data-forgotten.ts",
      "app/read/summary/projections/bounda/personal-data-lost.ts",
    ]);
    expect(await problemsOf(root)).toEqual([
      'app/read/summary/projections/bounda/personal-data-lost.ts: "PersonalDataLost" is not an event the runtime emits; it emits PersonalDataForgotten, PersonalDataRedacted, ProcessingRestricted, ProcessingRestrictionLiftAnnounced, ProcessingRestrictionLifted',
    ]);
    const valid = await project([
      "app/domain/order/order-placed.ts",
      "app/domain/order/policies/bounda/audit-on-personal-data-forgotten.ts",
      "app/domain/order/policies/bounda/audit-on-personal-data-lost.ts",
      "app/read/summary/view.ts",
      "app/read/summary/projections/bounda/personal-data-forgotten.ts",
    ]);
    const model = await discoverProject({ root: valid });
    expect(model.aggregates[0]?.policies).toMatchObject([
      {
        key: "boundaAuditOnPersonalDataForgotten",
        source: "bounda",
        triggerKeys: ["personalDataForgotten"],
      },
      { key: "boundaAuditOnPersonalDataLost", source: "bounda", triggerKeys: [] },
    ]);
    expect(model.warnings.map((warning) => warning.message)).toEqual([
      'app/domain/order/policies/bounda/audit-on-personal-data-lost.ts: its name ends with no event of "bounda" after "-on-" and it exports no "on", so boot refuses it; is the event misspelled?',
    ]);
    expect(model.readModels[0]?.projections).toMatchObject([
      {
        aggregate: "bounda",
        eventKey: "personalDataForgotten",
        triggerKeys: ["personalDataForgotten"],
      },
    ]);
  });

  it("refuses an aggregate named after the runtime's own", async () => {
    const root = await project([
      "app/domain/bounda/forgotten.ts",
      "app/domain/order/order-placed.ts",
    ]);
    expect(await problemsOf(root)).toEqual([
      'app/domain/bounda: "bounda" is the runtime\'s own aggregate; give yours another name',
    ]);
  });

  it("refuses an event named after the runtime's own", async () => {
    const root = await project([
      "app/domain/order/order-placed.ts",
      "app/domain/order/scheduled-command-failed.ts",
    ]);
    expect(await problemsOf(root)).toEqual([
      'app/domain/order/scheduled-command-failed.ts: "ScheduledCommandFailed" is the runtime\'s own event; give yours another name',
    ]);
  });

  it("ignores +types, tests, declarations and underscored files", async () => {
    const root = await project([
      "app/domain/order/order-placed.ts",
      "app/domain/order/order-placed.test.ts",
      "app/domain/order/order-placed.test-d.ts",
      "app/domain/order/types.d.ts",
      "app/domain/order/_draft.ts",
      "app/domain/order/+types/order-placed.ts",
      "app/domain/order/commands/+types/",
      "app/domain/order/.hidden/",
      "app/read/summary/view.ts",
      "app/read/summary/+types/view.ts",
    ]);
    const model = await discoverProject({ root });
    expect(model.aggregates[0]?.events.map((event) => event.key)).toEqual(["orderPlaced"]);
    expect(model.aggregates[0]?.state).toBeNull();
    expect(model.readModels[0]?.projections).toEqual([]);
  });

  it("ignores folders that hold nothing but +types and Finder's .DS_Store, at any depth", async () => {
    const root = await project([
      "app/domain/order/order-placed.ts",
      "app/domain/payment/+types/payment-made.ts",
      "app/domain/payment/commands/+types/pay.ts",
      "app/read/summary/view.ts",
      "app/read/summary/projections/payment/+types/payment-made.ts",
      "app/read/old-summary/+types/view.ts",
      ["app/read/old-summary/.DS_Store", ""],
      "app/read/old-summary/queries/+types/get.ts",
      "app/read/old-summary/projections/order/+types/order-placed.ts",
      ["app/read/old-summary/projections/order/.DS_Store", ""],
    ]);
    const model = await discoverProject({ root });
    expect(model.aggregates.map((aggregate) => aggregate.name)).toEqual(["order"]);
    expect(model.readModels.map((readModel) => readModel.name)).toEqual(["summary"]);
    expect(model.readModels[0]?.projections).toEqual([]);
  });

  it("still takes an empty folder, or one with anything next to +types, for a module", async () => {
    const root = await project([
      "app/read/draft/",
      ["app/read/finder/.DS_Store", ""],
      "app/read/half/+types/view.ts",
      "app/read/half/queries/get.ts",
    ]);
    expect(await problemsOf(root)).toEqual([
      "app/read/draft: a read model needs a view.ts with its fields",
      "app/read/finder: a read model needs a view.ts with its fields",
      "app/read/half: a read model needs a view.ts with its fields",
    ]);
  });

  it("ignores what is not domain/ or read/ at the application root", async () => {
    const root = await project([
      "app/domain/order/order-placed.ts",
      "app/read/summary/view.ts",
      "app/routes/home.tsx",
      "app/routes.ts",
      "app/root.tsx",
      "app/app.css",
      "app/bounda.server.ts",
    ]);
    const model = await discoverProject({ root });
    expect(model.aggregates.map((aggregate) => aggregate.name)).toEqual(["order"]);
    expect(model.readModels.map((readModel) => readModel.name)).toEqual(["summary"]);
  });

  it("accepts an app with only one side and a custom appDir", async () => {
    const root = await project(["src/read/summary/view.ts"]);
    const model = await discoverProject({ root, appDir: "src" });
    expect(model.aggregates).toEqual([]);
    expect(model.readModels.map((readModel) => readModel.name)).toEqual(["summary"]);
  });
});

describe("discoverProject and the files at the project root", () => {
  it("leaves them out of a project without them, and finds them at the root whatever the app directory, never under it", async () => {
    const without = await discoverProject({
      root: await project([
        "app/domain/order/order-placed.ts",
        ["app/bounda.audit.ts", "export const onPersonalDataAccess = () => {};\n"],
        ["app/bounda.personal-data.ts", "export const categories = {};\n"],
      ]),
    });
    expect(without).not.toHaveProperty("audit");
    expect(without).not.toHaveProperty("personalData");
    const root = await project([
      "src/domain/order/order-placed.ts",
      ["bounda.audit.ts", "export const onPersonalDataAccess = () => {};\n"],
      ["bounda.personal-data.ts", "export const categories = {};\n"],
    ]);
    const model = await discoverProject({ root, appDir: "src" });
    expect(model.audit).toEqual({
      path: join(root, "bounda.audit.ts"),
      relativePath: "bounda.audit.ts",
    });
    expect(model.personalData).toEqual({
      path: join(root, "bounda.personal-data.ts"),
      relativePath: "bounda.personal-data.ts",
    });
  });
});

describe("discoverProject and retired event types", () => {
  const RETIRED = "export const retired = true;\n";

  it("takes a module at the aggregate's root that exports only retired as a retired event, named by no type", async () => {
    const root = await project([
      "app/domain/order/order-placed.ts",
      ["app/domain/order/order-note-added.ts", RETIRED],
      ["app/domain/order/order-lost.ts", "const retired = true;\nexport { retired };\n"],
      ["app/domain/order/order2-lost.ts", RETIRED],
    ]);
    const model = await discoverProject({ root });
    const [order] = model.aggregates;
    expect(order?.events.map((event) => event.key)).toEqual(["orderPlaced"]);
    expect(order?.retired.map((event) => [event.key, event.typeName, event.relativePath])).toEqual([
      ["order2Lost", "Order2Lost", "app/domain/order/order2-lost.ts"],
      ["orderLost", "OrderLost", "app/domain/order/order-lost.ts"],
      ["orderNoteAdded", "OrderNoteAdded", "app/domain/order/order-note-added.ts"],
    ]);
    expect(model.warnings).toEqual([]);
  });

  it("names a retired Timeout event, not the renamed timeout handler, for on-timeout.ts", async () => {
    const root = await project([
      ["app/domain/order/timeout.ts", RETIRED],
      "app/domain/order/processes/payment/index.ts",
      "app/domain/order/processes/payment/on-timeout.ts",
    ]);
    expect(await problemsOf(root)).toEqual([
      'app/domain/order/processes/payment/on-timeout.ts: "timeout" is a retired event of this aggregate, which nothing reacts to; delete the handler',
    ]);
  });

  it("rejects a retired event that exports anything else, a misnamed one, and the upcasts of one", async () => {
    const root = await project([
      "app/domain/order/order-placed.ts",
      ["app/domain/order/order-note-added.ts", RETIRED],
      "app/domain/order/order-note-added.upcast.ts",
      ["app/domain/order/order-lost.ts", `${RETIRED}export const evolve = () => ({});\n`],
      ["app/domain/order/status.ts", `${RETIRED}export const active = true;\n`],
      ["app/domain/order/Order_Gone.ts", RETIRED],
    ]);
    expect(await problemsOf(root)).toEqual([
      "app/domain/order/Order_Gone.ts: Event names must be kebab-case (lower-case letters, digits and dashes)",
      'app/domain/order/order-lost.ts: exports "retired" and "evolve" besides: a retired event exports only retired',
      'app/domain/order/status.ts: exports "retired" and "active" besides: a retired event exports only retired',
      'app/domain/order/order-note-added.upcast.ts: order-note-added.ts is retired, and a retired event is read as stored: its upcast module exports only "formerly" and "merged"',
    ]);
  });

  it("rejects a policy, a projection and a process handler whose file name names a retired event, unless it exports on", async () => {
    const ON_PLACED = 'export const on = "OrderPlaced";\nexport const handler = () => {};\n';
    const root = await project([
      "app/domain/order/order-placed.ts",
      "app/domain/order/note-added.ts",
      ["app/domain/order/order-note-added.ts", RETIRED],
      "app/domain/payment/payment-failed.ts",
      ["app/domain/payment/payment-captured.ts", RETIRED],
      "app/domain/order/policies/remind-on-order-note-added.ts",
      ["app/domain/order/policies/ring-on-order-note-added.ts", ON_PLACED],
      "app/domain/order/policies/ping-on-note-added.ts",
      "app/domain/order/policies/payment/chase-on-payment-captured.ts",
      "app/domain/order/processes/checkout/index.ts",
      "app/domain/order/processes/checkout/on-order-placed.ts",
      "app/domain/order/processes/checkout/on-order-note-added.ts",
      "app/domain/order/processes/checkout/payment/on-payment-captured.ts",
      "app/domain/order/processes/checkout/payment/on-payment-lost.ts",
      "app/read/orders/view.ts",
      ["app/read/orders/projections/order/order-placed.ts", "export const project = () => {};\n"],
      [
        "app/read/orders/projections/order/order-note-added.ts",
        "export const project = () => {};\n",
      ],
      [
        "app/read/orders/projections/payment/payment-captured.ts",
        'export const on = "PaymentFailed";\nexport const project = () => {};\n',
      ],
    ]);
    expect(await problemsOf(root)).toEqual([
      'app/domain/order/processes/checkout/on-order-note-added.ts: "orderNoteAdded" is a retired event of this aggregate, which nothing reacts to; delete the handler',
      'app/domain/order/processes/checkout/payment/on-payment-captured.ts: "paymentCaptured" is a retired event of the aggregate "payment", which nothing reacts to; delete the handler',
      'app/domain/order/processes/checkout/payment/on-payment-lost.ts: "paymentLost" is not an event of the aggregate "payment"',
      'app/domain/order/policies/payment/chase-on-payment-captured.ts: its name ends with "paymentCaptured", a retired event of "payment", which nothing reacts to; delete the policy or export "on"',
      'app/domain/order/policies/remind-on-order-note-added.ts: its name ends with "orderNoteAdded", a retired event of "order", which nothing reacts to; delete the policy or export "on"',
      'app/read/orders/projections/order/order-note-added.ts: "orderNoteAdded" is a retired event of "order", which nothing projects; delete the projection or export "on"',
    ]);
  });
});

describe("discoverProject and renamed event types", () => {
  const RETIRED = "export const retired = true;\n";
  const HANDLER = "export const handler = () => {};\n";
  const PROJECT = "export const project = () => {};\n";
  const formerly = (value: string): string => `export const formerly = ${value};\n`;
  const merged = (value: string): string => `export const merged = ${value};\n`;
  const on = (value: string, body = HANDLER): string => `export const on = ${value};\n${body}`;

  it("reads formerly as a literal, next to upcasts or alone, and the former names of a retired event", async () => {
    const root = await project([
      "app/domain/order/order-placed.ts",
      [
        "app/domain/order/order-placed.upcast.ts",
        [
          "export const upcasts = [",
          "  (payload: { cents: number | null }) => ({ amount: Math.round(payload.cents! / 100 * 100) / 100 }),",
          "];",
          "export const formerly = [",
          '  "OrderCreated", // the first name, which fingerprints keep',
          "  'OrderSubmitted',",
          "] as const;",
          "",
        ].join("\n"),
      ],
      "app/domain/order/order-paid.ts",
      [
        "app/domain/order/order-paid.upcast.ts",
        'export const formerly = ["PaymentTaken"] satisfies readonly string[];\n',
      ],
      "app/domain/order/order-cancelled.ts",
      [
        "app/domain/order/order-cancelled.upcast.ts",
        "export const upcasts = [(payload) => payload];\n",
      ],
      ["app/domain/order/order-note-added.ts", RETIRED],
      [
        "app/domain/order/order-note-added.upcast.ts",
        'const formerly = ["OrderCommented"];\nexport { formerly };\n',
      ],
    ]);
    const model = await discoverProject({ root });
    const [order] = model.aggregates;
    expect(
      [...(order?.events ?? []), ...(order?.retired ?? [])].map((event) => [
        event.key,
        event.upcasts?.chain ?? null,
        event.upcasts?.formerly ?? null,
        event.upcasts?.relativePath ?? null,
      ]),
    ).toEqual([
      ["orderCancelled", true, [], "app/domain/order/order-cancelled.upcast.ts"],
      ["orderPaid", false, ["PaymentTaken"], "app/domain/order/order-paid.upcast.ts"],
      [
        "orderPlaced",
        true,
        ["OrderCreated", "OrderSubmitted"],
        "app/domain/order/order-placed.upcast.ts",
      ],
      ["orderNoteAdded", false, ["OrderCommented"], "app/domain/order/order-note-added.upcast.ts"],
    ]);
    expect(model.warnings).toEqual([]);
  });

  it("holds formerly to the rules boot holds it to, in the same words, and refuses one it cannot read", async () => {
    const root = await project([
      "app/domain/alpha/alpha-placed.ts",
      ["app/domain/alpha/alpha-placed.upcast.ts", formerly('"AlphaCreated"')],
      "app/domain/beta/beta-placed.ts",
      ["app/domain/beta/beta-placed.upcast.ts", formerly("[]")],
      "app/domain/gamma/gamma-placed.ts",
      [
        "app/domain/gamma/gamma-placed.upcast.ts",
        formerly('["gamma-created", "GammaMade", "GammaMade"]'),
      ],
      "app/domain/delta/delta-placed.ts",
      "app/domain/delta/delta-paid.ts",
      ["app/domain/delta/delta-lost.ts", RETIRED],
      [
        "app/domain/delta/delta-placed.upcast.ts",
        formerly(
          '["DeltaPaid", "DeltaPlaced", "DeltaLost", "ScheduledCommandFailed", "DeltaMade"]',
        ),
      ],
      ["app/domain/delta/delta-paid.upcast.ts", formerly('["DeltaMade"]')],
      "app/domain/epsilon/epsilon-placed.ts",
      [
        "app/domain/epsilon/epsilon-placed.upcast.ts",
        'const names = ["EpsilonCreated"];\nexport const formerly = names;\n',
      ],
      "app/domain/epsilon/epsilon-paid.ts",
      ["app/domain/epsilon/epsilon-paid.upcast.ts", "export const helper = 1;\n"],
      ["app/domain/epsilon/epsilon-lost.ts", RETIRED],
      ["app/domain/epsilon/epsilon-lost.upcast.ts", "export {};\n"],
      "app/domain/epsilon/epsilon-shipped.ts",
      ["app/domain/epsilon/epsilon-shipped.upcast.ts", 'export * from "./history";\n'],
    ]);
    expect(await problemsOf(root)).toEqual([
      'app/domain/alpha/alpha-placed.upcast.ts: export "formerly" must be a non-empty array of the event types it was stored under, oldest first',
      'app/domain/beta/beta-placed.upcast.ts: export "formerly" must be a non-empty array of the event types it was stored under, oldest first',
      'app/domain/delta/delta-placed.upcast.ts: formerly names "DeltaPaid", which is an event of the aggregate "delta" now; a name is current or former',
      'app/domain/delta/delta-placed.upcast.ts: formerly names "DeltaPlaced", which is an event of the aggregate "delta" now; a name is current or former',
      'app/domain/delta/delta-placed.upcast.ts: formerly names "DeltaLost", which is a retired event of the aggregate "delta"; a name is retired or former',
      'app/domain/delta/delta-placed.upcast.ts: formerly names "ScheduledCommandFailed", the runtime\'s own event',
      'app/domain/delta/delta-placed.upcast.ts: formerly names "DeltaMade", which DeltaPaid names too; a stored type reads as one event',
      'app/domain/epsilon/epsilon-lost.upcast.ts: exports neither "formerly" nor "merged": the upcast module of a retired event names the types its events were stored under',
      'app/domain/epsilon/epsilon-paid.upcast.ts: exports none of "upcasts", "formerly" and "merged": an upcast module holds the event\'s schema history, its former names, the types merged into it, or any of them',
      'app/domain/epsilon/epsilon-placed.upcast.ts: export "formerly" as an array of string literals, oldest first, declared alone in a const statement of its own, with nothing after the literal but as or satisfies, so bounda generate can read it: export const formerly = ["OrderCreated"]',
      'app/domain/epsilon/epsilon-shipped.upcast.ts: re-exports a module with "export *", whose exports bounda generate cannot read: export "upcasts", "formerly" and "merged" by name',
      'app/domain/gamma/gamma-placed.upcast.ts: formerly names "gamma-created", which is no event type such as "OrderCreated"',
      'app/domain/gamma/gamma-placed.upcast.ts: formerly names "GammaMade" twice',
    ]);
  });

  it("takes a policy, a projection and process handlers named after a former name for the event it became, keeping their names", async () => {
    const root = await project([
      "app/domain/order/order-placed.ts",
      ["app/domain/order/order-placed.upcast.ts", formerly('["OrderCreated", "OrderSubmitted"]')],
      "app/domain/order/timeout-reached.ts",
      ["app/domain/order/timeout-reached.upcast.ts", formerly('["Timeout"]')],
      "app/domain/payment/payment-failed.ts",
      ["app/domain/payment/payment-failed.upcast.ts", formerly('["PaymentDeclined"]')],
      "app/domain/order/policies/notify-on-order-created.ts",
      "app/domain/order/policies/payment/refund-on-payment-declined.ts",
      "app/domain/order/processes/checkout/index.ts",
      "app/domain/order/processes/checkout/on-order-submitted.ts",
      "app/domain/order/processes/checkout/on-timeout.ts",
      "app/domain/order/processes/checkout/payment/on-payment-declined.ts",
      "app/read/orders/view.ts",
      ["app/read/orders/projections/order/order-created.ts", PROJECT],
      ["app/read/orders/projections/payment/payment-declined.ts", PROJECT],
    ]);
    const model = await discoverProject({ root });
    const order = model.aggregates.find((aggregate) => aggregate.name === "order");
    expect(order?.policies.map((policy) => [policy.key, policy.triggerKeys])).toEqual([
      ["notifyOnOrderCreated", ["orderPlaced"]],
      ["paymentRefundOnPaymentDeclined", ["paymentFailed"]],
    ]);
    expect(
      order?.processes[0]?.handlers.map((handler) => [
        handler.aggregate,
        handler.eventKey,
        handler.triggerKey,
      ]),
    ).toEqual([
      ["order", "orderSubmitted", "orderPlaced"],
      ["order", "timeout", "timeoutReached"],
      ["payment", "paymentDeclined", "paymentFailed"],
    ]);
    expect(
      model.readModels[0]?.projections.map((projection) => [
        projection.aggregate,
        projection.eventKey,
        projection.triggerKeys,
      ]),
    ).toEqual([
      ["order", "orderCreated", ["orderPlaced"]],
      ["payment", "paymentDeclined", ["paymentFailed"]],
    ]);
    expect(model.warnings).toEqual([]);
  });

  it("refuses a reaction named after a former name of a retired event, and two handlers of one process for one event", async () => {
    const root = await project([
      "app/domain/order/order-placed.ts",
      ["app/domain/order/order-placed.upcast.ts", formerly('["OrderCreated", "OrderSubmitted"]')],
      ["app/domain/order/order-note-added.ts", RETIRED],
      ["app/domain/order/order-note-added.upcast.ts", formerly('["OrderCommented"]')],
      "app/domain/payment/payment-failed.ts",
      ["app/domain/payment/payment-lost.ts", RETIRED],
      ["app/domain/payment/payment-lost.upcast.ts", formerly('["PaymentMissed"]')],
      "app/domain/order/policies/remind-on-order-commented.ts",
      "app/domain/order/policies/payment/chase-on-payment-missed.ts",
      "app/domain/order/processes/checkout/index.ts",
      "app/domain/order/processes/checkout/on-order-commented.ts",
      "app/domain/order/processes/checkout/on-order-created.ts",
      "app/domain/order/processes/checkout/on-order-placed.ts",
      "app/domain/order/processes/checkout/on-order-submitted.ts",
      "app/domain/order/processes/checkout/payment/on-payment-missed.ts",
      "app/read/orders/view.ts",
      ["app/read/orders/projections/order/order-commented.ts", PROJECT],
    ]);
    expect(await problemsOf(root)).toEqual([
      'app/domain/order/processes/checkout/on-order-commented.ts: "orderCommented" is now "orderNoteAdded", a retired event of this aggregate, which nothing reacts to; delete the handler',
      'app/domain/order/processes/checkout/on-order-placed.ts: "orderPlaced" is handled by app/domain/order/processes/checkout/on-order-created.ts too, named after another of its names; keep one of them',
      'app/domain/order/processes/checkout/on-order-submitted.ts: "orderPlaced" is handled by app/domain/order/processes/checkout/on-order-created.ts too, named after another of its names; keep one of them',
      'app/domain/order/processes/checkout/payment/on-payment-missed.ts: "paymentMissed" is now "paymentLost", a retired event of the aggregate "payment", which nothing reacts to; delete the handler',
      'app/domain/order/policies/payment/chase-on-payment-missed.ts: its name ends with "paymentMissed", now "paymentLost", a retired event of "payment", which nothing reacts to; delete the policy or export "on"',
      'app/domain/order/policies/remind-on-order-commented.ts: its name ends with "orderCommented", now "orderNoteAdded", a retired event of "order", which nothing reacts to; delete the policy or export "on"',
      'app/read/orders/projections/order/order-commented.ts: "orderCommented" is now "orderNoteAdded", a retired event of "order", which nothing projects; delete the projection or export "on"',
    ]);
  });

  it("reads merged as a literal, alone, next to formerly and upcasts, or next to a retired event", async () => {
    const root = await project([
      "app/domain/order/order-placed.ts",
      [
        "app/domain/order/order-placed.upcast.ts",
        [
          'export const formerly = ["OrderCreated"];',
          "export const merged = [",
          '  "OrderImported", // its events now read as an OrderPlaced',
          "  'OrderCopied',",
          "] as const;",
          "export const upcasts = [(payload) => payload];",
          "",
        ].join("\n"),
      ],
      "app/domain/order/order-paid.ts",
      ["app/domain/order/order-paid.upcast.ts", 'export const merged = ["PaymentTaken"];\n'],
      ["app/domain/order/order-note-added.ts", RETIRED],
      [
        "app/domain/order/order-note-added.upcast.ts",
        'export const formerly = ["OrderCommented"];\nexport const merged = ["OrderRemarked"];\n',
      ],
    ]);
    const model = await discoverProject({ root });
    const [order] = model.aggregates;
    expect(
      [...(order?.events ?? []), ...(order?.retired ?? [])].map((event) => [
        event.key,
        event.upcasts?.chain ?? null,
        event.upcasts?.formerly ?? null,
        event.upcasts?.merged ?? null,
      ]),
    ).toEqual([
      ["orderPaid", false, [], ["PaymentTaken"]],
      ["orderPlaced", true, ["OrderCreated"], ["OrderImported", "OrderCopied"]],
      ["orderNoteAdded", false, ["OrderCommented"], ["OrderRemarked"]],
    ]);
    expect(model.warnings).toEqual([]);
  });

  it("holds merged to the rules boot holds it to, in the same words, and refuses one it cannot read", async () => {
    const root = await project([
      "app/domain/alpha/alpha-placed.ts",
      ["app/domain/alpha/alpha-placed.upcast.ts", merged("[]")],
      "app/domain/delta/delta-placed.ts",
      "app/domain/delta/delta-paid.ts",
      ["app/domain/delta/delta-lost.ts", RETIRED],
      [
        "app/domain/delta/delta-placed.upcast.ts",
        `${formerly('["DeltaCreated"]')}${merged(
          '["delta-made", "DeltaCreated", "DeltaPaid", "DeltaLost", "DeltaMade", "DeltaMade"]',
        )}`,
      ],
      ["app/domain/delta/delta-paid.upcast.ts", merged('["DeltaMade", "ScheduledCommandFailed"]')],
      "app/domain/epsilon/epsilon-placed.ts",
      [
        "app/domain/epsilon/epsilon-placed.upcast.ts",
        'const names = ["EpsilonCreated"];\nexport const merged = names;\nexport const formerly = names;\n',
      ],
    ]);
    expect(await problemsOf(root)).toEqual([
      'app/domain/alpha/alpha-placed.upcast.ts: export "merged" must be a non-empty array of the event types merged into it',
      `app/domain/delta/delta-paid.upcast.ts: merged names "ScheduledCommandFailed", the runtime's own event`,
      'app/domain/delta/delta-placed.upcast.ts: merged names "delta-made", which is no event type such as "OrderCreated"',
      'app/domain/delta/delta-placed.upcast.ts: merged names "DeltaCreated", which formerly names too; a name is former or merged',
      'app/domain/delta/delta-placed.upcast.ts: merged names "DeltaPaid", which is an event of the aggregate "delta" now; a name is current or merged',
      'app/domain/delta/delta-placed.upcast.ts: merged names "DeltaLost", which is a retired event of the aggregate "delta"; a name is retired or merged',
      'app/domain/delta/delta-placed.upcast.ts: merged names "DeltaMade", which DeltaPaid names too; a stored type reads as one event',
      'app/domain/delta/delta-placed.upcast.ts: merged names "DeltaMade" twice',
      'app/domain/epsilon/epsilon-placed.upcast.ts: export "formerly" as an array of string literals, oldest first, declared alone in a const statement of its own, with nothing after the literal but as or satisfies, so bounda generate can read it: export const formerly = ["OrderCreated"]',
      'app/domain/epsilon/epsilon-placed.upcast.ts: export "merged" as an array of string literals, declared alone in a const statement of its own, with nothing after the literal but as or satisfies, so bounda generate can read it: export const merged = ["OrderCreated"]',
    ]);
  });

  it("refuses a policy, a projection or a process handler named after a merged name, unless a policy or a projection names the event in on, and hands the event's other files every one", async () => {
    const files = [
      "app/domain/customer/contact-changed.ts",
      [
        "app/domain/customer/contact-changed.upcast.ts",
        `${formerly('["ContactSet"]')}${merged('["EmailChanged", "PhoneChanged"]')}`,
      ],
      ["app/domain/customer/address-noted.ts", RETIRED],
      ["app/domain/customer/address-noted.upcast.ts", merged('["AddressSet"]')],
      "app/domain/customer/policies/verify-on-email-changed.ts",
      ["app/domain/customer/policies/text-on-phone-changed.ts", on('"ContactChanged"')],
      "app/domain/customer/policies/audit-on-contact-changed.ts",
      "app/domain/customer/policies/archive-on-contact-set.ts",
      "app/domain/customer/policies/file-on-address-set.ts",
      "app/domain/customer/processes/onboarding/index.ts",
      "app/domain/customer/processes/onboarding/on-email-changed.ts",
      "app/domain/order/order-placed.ts",
      "app/domain/order/processes/checkout/index.ts",
      "app/domain/order/processes/checkout/customer/on-phone-changed.ts",
      "app/read/contacts/view.ts",
      ["app/read/contacts/projections/customer/email-changed.ts", PROJECT],
      ["app/read/contacts/projections/customer/phone-changed.ts", on('"ContactChanged"', PROJECT)],
      ["app/read/contacts/projections/customer/contact-set.ts", PROJECT],
    ] as const;
    expect(await problemsOf(await project(files))).toEqual([
      'app/domain/customer/processes/onboarding/on-email-changed.ts: "EmailChanged" was merged into "ContactChanged" in the aggregate "customer", so a handler named after it would handle every ContactChanged, not only those stored as EmailChanged; make it tell them apart by the payload and rename it on-contact-changed.ts',
      'app/domain/order/processes/checkout/customer/on-phone-changed.ts: "PhoneChanged" was merged into "ContactChanged" in the aggregate "customer", so a handler named after it would handle every ContactChanged, not only those stored as PhoneChanged; make it tell them apart by the payload and rename it on-contact-changed.ts',
      'app/domain/customer/policies/file-on-address-set.ts: its name ends with "addressSet", now "addressNoted", a retired event of "customer", which nothing reacts to; delete the policy or export "on"',
      'app/domain/customer/policies/verify-on-email-changed.ts: "EmailChanged" was merged into "ContactChanged" in the aggregate "customer", so a policy named after it would react to every ContactChanged, not only those stored as EmailChanged; fold it into the policy that does the same on ContactChanged, if there is one, or make it tell them apart by the payload and export "on" naming "ContactChanged"',
      `app/read/contacts/projections/customer/email-changed.ts: "EmailChanged" was merged into "ContactChanged" in the aggregate "customer", so a projection named after it would project every ContactChanged, not only those stored as EmailChanged; fold it into the read model's projection of ContactChanged, if there is one, or make it tell them apart by the payload and export "on" naming "ContactChanged"`,
    ]);
    const kept = await project(
      files.filter(
        (file) =>
          typeof file !== "string" ||
          !/(verify-on-email|on-email-changed|on-phone-changed|file-on-address)/.test(file),
      ),
    );
    await writeFile(
      join(kept, "app/read/contacts/projections/customer/email-changed.ts"),
      on('"ContactChanged"', PROJECT),
    );
    const model = await discoverProject({ root: kept });
    const customer = model.aggregates.find((aggregate) => aggregate.name === "customer");
    expect(customer?.policies.map((policy) => [policy.key, policy.triggerKeys])).toEqual([
      ["archiveOnContactSet", ["contactChanged"]],
      ["auditOnContactChanged", ["contactChanged"]],
      ["textOnPhoneChanged", ["contactChanged"]],
    ]);
    expect(
      model.readModels[0]?.projections.map((projection) => [
        projection.eventKey,
        projection.triggerKeys,
      ]),
    ).toEqual([
      ["contactSet", ["contactChanged"]],
      ["emailChanged", ["contactChanged"]],
      ["phoneChanged", ["contactChanged"]],
    ]);
  });

  it("refuses an on that names a merged name, saying that naming the type would take its every event, in boot's words", async () => {
    const root = await project([
      "app/domain/customer/contact-changed.ts",
      [
        "app/domain/customer/contact-changed.upcast.ts",
        `${formerly('["ContactSet"]')}${merged('["EmailChanged"]')}`,
      ],
      ["app/domain/customer/policies/verify.ts", on('["EmailChanged"]')],
      ["app/domain/customer/policies/reverify.ts", on('["ContactChanged", "EmailChanged"]')],
      "app/read/contacts/view.ts",
      ["app/read/contacts/projections/customer/emails.ts", on('"EmailChanged"', PROJECT)],
      [
        "app/read/contacts/projections/customer/both.ts",
        on('["EmailChanged", "ContactChanged"]', PROJECT),
      ],
    ]);
    expect(await problemsOf(root)).toEqual([
      'app/domain/customer/policies/reverify.ts: "EmailChanged" was merged into "ContactChanged" in the aggregate "customer", and "on" names "ContactChanged" already, so the policy reacts to every ContactChanged, those stored as EmailChanged too; take "EmailChanged" out of it and make the policy tell them apart by the payload',
      'app/domain/customer/policies/verify.ts: "EmailChanged" was merged into "ContactChanged" in the aggregate "customer", so naming "ContactChanged" in "on" instead would react to every ContactChanged, not only those stored as EmailChanged; fold it into the policy that does the same on ContactChanged, if there is one, or make it tell them apart by the payload and name "ContactChanged"',
      'app/read/contacts/projections/customer/both.ts: "EmailChanged" was merged into "ContactChanged" in the aggregate "customer", and "on" names "ContactChanged" already, so the projection projects every ContactChanged, those stored as EmailChanged too; take "EmailChanged" out of it and make the projection tell them apart by the payload',
      `app/read/contacts/projections/customer/emails.ts: "EmailChanged" was merged into "ContactChanged" in the aggregate "customer", so naming "ContactChanged" in "on" instead would project every ContactChanged, not only those stored as EmailChanged; fold it into the read model's projection of ContactChanged, if there is one, or make it tell them apart by the payload and name "ContactChanged"`,
    ]);
  });

  it("tells a process handler named after a merged name to fold into the process's handler of the type, of its own aggregate or another", async () => {
    const root = await project([
      "app/domain/customer/contact-changed.ts",
      [
        "app/domain/customer/contact-changed.upcast.ts",
        `${formerly('["ContactSet"]')}${merged('["EmailChanged", "PhoneChanged"]')}`,
      ],
      "app/domain/customer/processes/onboarding/index.ts",
      "app/domain/customer/processes/onboarding/on-email-changed.ts",
      "app/domain/customer/processes/onboarding/on-contact-set.ts",
      "app/domain/order/order-placed.ts",
      "app/domain/order/processes/checkout/index.ts",
      "app/domain/order/processes/checkout/customer/on-contact-changed.ts",
      "app/domain/order/processes/checkout/customer/on-phone-changed.ts",
    ]);
    expect(await problemsOf(root)).toEqual([
      'app/domain/customer/processes/onboarding/on-email-changed.ts: "EmailChanged" was merged into "ContactChanged" in the aggregate "customer", so a handler named after it would handle every ContactChanged, not only those stored as EmailChanged; fold it into on-contact-set.ts, the process\'s handler of ContactChanged, and make that tell them apart by the payload',
      'app/domain/order/processes/checkout/customer/on-phone-changed.ts: "PhoneChanged" was merged into "ContactChanged" in the aggregate "customer", so a handler named after it would handle every ContactChanged, not only those stored as PhoneChanged; fold it into on-contact-changed.ts, the process\'s handler of ContactChanged, and make that tell them apart by the payload',
    ]);
  });

  it("folds a process handler named after a merged name into no handler of another event, or of another aggregate's event of the same name", async () => {
    const root = await project([
      "app/domain/customer/contact-changed.ts",
      ["app/domain/customer/contact-changed.upcast.ts", merged('["EmailChanged", "PhoneChanged"]')],
      "app/domain/customer/account-opened.ts",
      "app/domain/customer/processes/onboarding/index.ts",
      "app/domain/customer/processes/onboarding/on-account-closed.ts",
      "app/domain/customer/processes/onboarding/on-account-opened.ts",
      "app/domain/customer/processes/onboarding/on-email-changed.ts",
      "app/domain/lead/contact-changed.ts",
      "app/domain/order/order-placed.ts",
      "app/domain/order/processes/checkout/index.ts",
      "app/domain/order/processes/checkout/customer/on-account-closed.ts",
      "app/domain/order/processes/checkout/customer/on-phone-changed.ts",
      "app/domain/order/processes/checkout/lead/on-contact-changed.ts",
    ]);
    expect(await problemsOf(root)).toEqual([
      'app/domain/customer/processes/onboarding/on-account-closed.ts: "accountClosed" is not an event of this aggregate',
      'app/domain/customer/processes/onboarding/on-email-changed.ts: "EmailChanged" was merged into "ContactChanged" in the aggregate "customer", so a handler named after it would handle every ContactChanged, not only those stored as EmailChanged; make it tell them apart by the payload and rename it on-contact-changed.ts',
      'app/domain/order/processes/checkout/customer/on-account-closed.ts: "accountClosed" is not an event of the aggregate "customer"',
      'app/domain/order/processes/checkout/customer/on-phone-changed.ts: "PhoneChanged" was merged into "ContactChanged" in the aggregate "customer", so a handler named after it would handle every ContactChanged, not only those stored as PhoneChanged; make it tell them apart by the payload and rename it on-contact-changed.ts',
    ]);
  });

  it("reads on as a literal and types the reaction with what it names, the runtime's events included", async () => {
    const root = await project([
      "app/domain/order/order-placed.ts",
      "app/domain/order/order-paid.ts",
      "app/domain/payment/payment-failed.ts",
      ["app/domain/order/policies/settle.ts", on('["OrderPaid", "OrderPlaced"] as const')],
      ["app/domain/order/policies/hold-on-order-paid.ts", on('"OrderPlaced"')],
      ["app/domain/order/policies/payment/refund.ts", on("['PaymentFailed']")],
      [
        "app/domain/order/policies/bounda/audit.ts",
        on('["PersonalDataForgotten", "ProcessingRestricted"]'),
      ],
      "app/read/orders/view.ts",
      ["app/read/orders/projections/order/settled.ts", on('["OrderPaid"]', PROJECT)],
      [
        "app/read/orders/projections/bounda/personal-data-forgotten.ts",
        on('["PersonalDataForgotten", "PersonalDataRedacted"]', PROJECT),
      ],
    ]);
    const model = await discoverProject({ root });
    const order = model.aggregates.find((aggregate) => aggregate.name === "order");
    expect(order?.policies.map((policy) => [policy.key, policy.triggerKeys])).toEqual([
      ["boundaAudit", ["personalDataForgotten", "processingRestricted"]],
      ["holdOnOrderPaid", ["orderPlaced"]],
      ["paymentRefund", ["paymentFailed"]],
      ["settle", ["orderPaid", "orderPlaced"]],
    ]);
    expect(
      model.readModels[0]?.projections.map((projection) => [
        projection.eventKey,
        projection.triggerKeys,
      ]),
    ).toEqual([
      ["personalDataForgotten", ["personalDataForgotten", "personalDataRedacted"]],
      ["settled", ["orderPaid"]],
    ]);
    expect(model.warnings).toEqual([]);
  });

  it("refuses an on it cannot read, one that names nothing or an event twice, and a former, retired or unknown event", async () => {
    const root = await project([
      "app/domain/order/order-placed.ts",
      ["app/domain/order/order-placed.upcast.ts", formerly('["OrderCreated"]')],
      ["app/domain/order/order-note-added.ts", RETIRED],
      ["app/domain/order/order-note-added.upcast.ts", formerly('["OrderCommented"]')],
      "app/domain/payment/payment-failed.ts",
      [
        "app/domain/order/policies/computed.ts",
        'const events = ["OrderPlaced"];\nexport const on = events;\nexport const handler = () => {};\n',
      ],
      ["app/domain/order/policies/empty.ts", on("[]")],
      ["app/domain/order/policies/forwarded.ts", 'export * from "./shared";\n'],
      ["app/domain/order/policies/renamed.ts", on('["OrderPlaced", "OrderCreated"]')],
      ["app/domain/order/policies/twice.ts", on('["OrderPlaced", "OrderPlaced", "OrderPlaced"]')],
      [
        "app/domain/order/policies/stale.ts",
        on('["OrderCreated", "OrderNoteAdded", "OrderCommented", "OrderShipped"]'),
      ],
      ["app/domain/order/policies/payment/refund.ts", on('"OrderPlaced"')],
      ["app/domain/order/policies/bounda/audit.ts", on('"PersonalDataLost"')],
      "app/read/orders/view.ts",
      [
        "app/read/orders/projections/order/stale.ts",
        on('["OrderCreated", "OrderNoteAdded"]', PROJECT),
      ],
      ["app/read/orders/projections/order/joined.ts", on(`\`Order\${"Placed"}\``, PROJECT)],
      [
        "app/read/orders/projections/order/order-placed.ts",
        "export const project = ({ event }) => {\n  if (event.payload.note) {\n    log(event.payload.note);\n  }\n  /[(]/.test(event.payload.note);\n};\n",
      ],
    ]);
    expect(await problemsOf(root)).toEqual([
      'app/domain/order/policies/bounda/audit.ts: "PersonalDataLost" is not an event the runtime emits; it emits PersonalDataForgotten, PersonalDataRedacted, ProcessingRestricted, ProcessingRestrictionLiftAnnounced, ProcessingRestrictionLifted',
      'app/domain/order/policies/computed.ts: export "on" as a string literal or an array of them, declared alone in a const statement of its own, with nothing after the literal but as or satisfies, so bounda generate can type the handler with the events it names: export const on = ["OrderPlaced"]',
      'app/domain/order/policies/empty.ts: "on" names no event, so nothing ever triggers it; name at least one',
      'app/domain/order/policies/forwarded.ts: re-exports a module with "export *", whose exports bounda generate cannot read: export "on" by name',
      'app/domain/order/policies/payment/refund.ts: "OrderPlaced" is not an event of the aggregate "payment"',
      'app/domain/order/policies/renamed.ts: "OrderCreated" is now "OrderPlaced" in the aggregate "order", which "on" names already; take "OrderCreated" out of it',
      'app/domain/order/policies/stale.ts: "OrderCreated" is now "OrderPlaced" in the aggregate "order"; name that in "on"',
      'app/domain/order/policies/stale.ts: "OrderNoteAdded" is a retired event of the aggregate "order", which nothing reacts to; take it out of "on"',
      'app/domain/order/policies/stale.ts: "OrderCommented" is now "OrderNoteAdded", a retired event of the aggregate "order", which nothing reacts to; take it out of "on"',
      'app/domain/order/policies/stale.ts: "OrderShipped" is not an event of the aggregate "order"',
      'app/domain/order/policies/twice.ts: "on" names "OrderPlaced" more than once',
      'app/read/orders/projections/order/joined.ts: export "on" as a string literal or an array of them, declared alone in a const statement of its own, with nothing after the literal but as or satisfies, so bounda generate can type the handler with the events it names: export const on = ["OrderPlaced"]',
      'app/read/orders/projections/order/stale.ts: "OrderCreated" is now "OrderPlaced" in the aggregate "order"; name that in "on"',
      'app/read/orders/projections/order/stale.ts: "OrderNoteAdded" is a retired event of the aggregate "order", which nothing projects; take it out of "on"',
    ]);
  });

  it("reads on wherever a top-level statement exports it, and refuses one an expression continues", async () => {
    const root = await project([
      "app/domain/order/order-placed.ts",
      "app/domain/order/order-paid.ts",
      ["app/domain/order/policies/settle.ts", `${HANDLER.trim()} export const on = "OrderPaid";\n`],
      ["app/domain/order/policies/settle-either.ts", on('"OrderPlaced" as string && "OrderPaid"')],
      ["app/domain/order/policies/settle-less.ts", on('"OrderPaid" as any - 1')],
      "app/read/orders/view.ts",
      [
        "app/read/orders/projections/order/divided.ts",
        'export const project = ({ event }) => Math.round(event.payload.part! / event.payload.total * 100) / 100;\nexport const on = ["OrderPaid"];\n',
      ],
      ["app/read/orders/projections/order/order-placed.ts", `﻿${on('["OrderPaid"]', PROJECT)}`],
      ["app/read/orders/projections/order/indented.ts", `  ${on('"OrderPaid"', PROJECT)}`],
      [
        "app/read/orders/projections/order/listed.ts",
        `const helper = () => {\n  const on = "OrderPlaced";\n  return on;\n};\nconst on = ["OrderPaid"];\nexport { on, helper };\n${PROJECT}`,
      ],
      [
        "app/read/orders/projections/order/named.ts",
        `const triggers = ["OrderPaid"];\nexport { triggers as "on" };\n${PROJECT}`,
      ],
    ]);
    expect(await problemsOf(root)).toEqual([
      'app/domain/order/policies/settle-either.ts: export "on" as a string literal or an array of them, declared alone in a const statement of its own, with nothing after the literal but as or satisfies, so bounda generate can type the handler with the events it names: export const on = ["OrderPlaced"]',
      'app/domain/order/policies/settle-less.ts: export "on" as a string literal or an array of them, declared alone in a const statement of its own, with nothing after the literal but as or satisfies, so bounda generate can type the handler with the events it names: export const on = ["OrderPlaced"]',
    ]);
    await rm(join(root, "app/domain/order/policies/settle-either.ts"));
    await rm(join(root, "app/domain/order/policies/settle-less.ts"));
    const model = await discoverProject({ root });
    const order = model.aggregates.find((aggregate) => aggregate.name === "order");
    expect(order?.policies.map((policy) => [policy.key, policy.triggerKeys])).toEqual([
      ["settle", ["orderPaid"]],
    ]);
    expect(
      model.readModels[0]?.projections.map((projection) => [
        projection.eventKey,
        projection.triggerKeys,
      ]),
    ).toEqual([
      ["divided", ["orderPaid"]],
      ["indented", ["orderPaid"]],
      ["listed", ["orderPaid"]],
      ["named", ["orderPaid"]],
      ["orderPlaced", ["orderPaid"]],
    ]);
  });

  it("accepts a module that exports no on or formerly, whatever its types and parameters name", async () => {
    const root = await project([
      "app/domain/order/order-placed.ts",
      [
        "app/domain/order/order-placed.upcast.ts",
        "export const upcasts: ((payload: { readonly formerly: string }) => unknown)[] = [\n  (payload) => payload,\n];\n",
      ],
      [
        "app/domain/order/policies/notify-on-order-placed.ts",
        "export const handler: (args: { readonly on: string }) => void = () => {};\n",
      ],
      [
        "app/domain/order/policies/remind-on-order-placed.ts",
        "export const handler = <T,>(on: T) => on;\nexport const helpers: Record<string, (on: Date) => string> = {};\n",
      ],
      [
        "app/domain/order/policies/settle-on-order-placed.ts",
        "export const handler: Args extends { readonly on: infer E }\n  ? (on: E) => void\n  : never = (on) => on;\n",
      ],
      "app/read/orders/view.ts",
      [
        "app/read/orders/projections/order/order-placed.ts",
        `export * as helpers from "../../../../shared/helpers";\n${PROJECT}`,
      ],
    ]);
    const model = await discoverProject({ root });
    const order = model.aggregates.find((aggregate) => aggregate.name === "order");
    expect(order?.events[0]?.upcasts).toMatchObject({ chain: true, formerly: [] });
    expect(order?.policies.map((policy) => [policy.key, policy.triggerKeys])).toEqual([
      ["notifyOnOrderPlaced", ["orderPlaced"]],
      ["remindOnOrderPlaced", ["orderPlaced"]],
      ["settleOnOrderPlaced", ["orderPlaced"]],
    ]);
    expect(model.readModels[0]?.projections.map((projection) => projection.triggerKeys)).toEqual([
      ["orderPlaced"],
    ]);
    expect(model.warnings).toEqual([]);
  });

  it("refuses two projections of a read model, or two policies doing one thing, named after two names of one event", async () => {
    const root = await project([
      "app/domain/order/order-placed.ts",
      ["app/domain/order/order-placed.upcast.ts", formerly('["OrderCreated", "OrderSubmitted"]')],
      "app/domain/payment/payment-failed.ts",
      ["app/domain/payment/payment-failed.upcast.ts", formerly('["PaymentDeclined"]')],
      "app/domain/order/policies/notify-on-order-created.ts",
      "app/domain/order/policies/notify-on-order-placed.ts",
      "app/domain/order/policies/payment/refund-on-payment-declined.ts",
      "app/domain/order/policies/payment/refund-on-payment-failed.ts",
      "app/read/orders/view.ts",
      ["app/read/orders/projections/order/order-created.ts", PROJECT],
      ["app/read/orders/projections/order/order-placed.ts", PROJECT],
      ["app/read/orders/projections/order/order-submitted.ts", PROJECT],
      ["app/read/orders/projections/payment/payment-declined.ts", PROJECT],
      ["app/read/orders/projections/payment/payment-failed.ts", PROJECT],
    ]);
    expect(await problemsOf(root)).toEqual([
      'app/domain/order/policies/notify-on-order-placed.ts: "orderPlaced" is reacted to by app/domain/order/policies/notify-on-order-created.ts too, named after another of its names; keep one of them',
      'app/domain/order/policies/payment/refund-on-payment-failed.ts: "paymentFailed" is reacted to by app/domain/order/policies/payment/refund-on-payment-declined.ts too, named after another of its names; keep one of them',
      'app/read/orders/projections/order/order-placed.ts: "orderPlaced" is projected by app/read/orders/projections/order/order-created.ts too, named after another of its names; keep one of them',
      'app/read/orders/projections/order/order-submitted.ts: "orderPlaced" is projected by app/read/orders/projections/order/order-created.ts too, named after another of its names; keep one of them',
      'app/read/orders/projections/payment/payment-failed.ts: "paymentFailed" is projected by app/read/orders/projections/payment/payment-declined.ts too, named after another of its names; keep one of them',
    ]);
  });

  it("keeps two reactions to one event through on, under other actions, of other aggregates or in other read models", async () => {
    const root = await project([
      "app/domain/order/order-placed.ts",
      ["app/domain/order/order-placed.upcast.ts", formerly('["OrderCreated"]')],
      "app/domain/payment/payment-failed.ts",
      ["app/domain/payment/payment-failed.upcast.ts", formerly('["PaymentDeclined"]')],
      "app/domain/order/policies/notify-on-order-created.ts",
      "app/domain/order/policies/remind-on-order-placed.ts",
      ["app/domain/order/policies/audit-on-order-created.ts", on('"OrderPlaced"')],
      "app/domain/order/policies/audit-on-order-placed.ts",
      ["app/domain/order/policies/settle.ts", on('"OrderPlaced"')],
      ["app/domain/order/policies/settle-again.ts", on('"OrderPlaced"')],
      "app/domain/order/policies/payment/refund-on-payment-declined.ts",
      "app/domain/payment/policies/refund-on-payment-failed.ts",
      "app/read/orders/view.ts",
      ["app/read/orders/projections/order/order-created.ts", on('["OrderPlaced"]', PROJECT)],
      ["app/read/orders/projections/order/order-placed.ts", PROJECT],
      "app/read/archive/view.ts",
      ["app/read/archive/projections/order/order-created.ts", PROJECT],
    ]);
    const model = await discoverProject({ root });
    const order = model.aggregates.find((aggregate) => aggregate.name === "order");
    expect(order?.policies.map((policy) => [policy.key, policy.triggerKeys])).toEqual([
      ["auditOnOrderCreated", ["orderPlaced"]],
      ["auditOnOrderPlaced", ["orderPlaced"]],
      ["notifyOnOrderCreated", ["orderPlaced"]],
      ["paymentRefundOnPaymentDeclined", ["paymentFailed"]],
      ["remindOnOrderPlaced", ["orderPlaced"]],
      ["settle", ["orderPlaced"]],
      ["settleAgain", ["orderPlaced"]],
    ]);
    expect(
      model.readModels.map((readModel) => [
        readModel.name,
        readModel.projections.map((projection) => [projection.eventKey, projection.triggerKeys]),
      ]),
    ).toEqual([
      ["archive", [["orderCreated", ["orderPlaced"]]]],
      [
        "orders",
        [
          ["orderCreated", ["orderPlaced"]],
          ["orderPlaced", ["orderPlaced"]],
        ],
      ],
    ]);
  });
});

describe("discoverProject and evolved commands", () => {
  const formerly = (value: string): string => `export const formerly = ${value};\n`;
  const UPCASTS = "export const upcasts = [(payload) => payload];\n";

  it("ties a command's upcast module to the command next to it: upcasts, formerly or both", async () => {
    const root = await project([
      "app/domain/order/order-placed.ts",
      "app/domain/order/commands/cancel-order.ts",
      "app/domain/order/commands/pay-order.ts",
      ["app/domain/order/commands/pay-order.upcast.ts", formerly('["SettleOrder"]')],
      "app/domain/order/commands/place-order.ts",
      ["app/domain/order/commands/place-order.upcast.ts", UPCASTS],
      "app/domain/order/commands/ship-order.ts",
      [
        "app/domain/order/commands/ship-order.upcast.ts",
        `${formerly('["SendOrder", "DispatchOrder"] as const')}${UPCASTS}`,
      ],
    ]);
    const model = await discoverProject({ root });
    expect(
      model.aggregates[0]?.commands.map((command) => [
        command.key,
        command.upcasts?.chain ?? null,
        command.upcasts?.formerly ?? null,
        command.upcasts?.relativePath ?? null,
      ]),
    ).toEqual([
      ["cancelOrder", null, null, null],
      ["payOrder", false, ["SettleOrder"], "app/domain/order/commands/pay-order.upcast.ts"],
      ["placeOrder", true, [], "app/domain/order/commands/place-order.upcast.ts"],
      [
        "shipOrder",
        true,
        ["SendOrder", "DispatchOrder"],
        "app/domain/order/commands/ship-order.upcast.ts",
      ],
    ]);
  });

  it("refuses a command's upcast module that merges, retires, re-exports, holds nothing, computes formerly or has no command", async () => {
    const root = await project([
      "app/domain/order/order-placed.ts",
      "app/domain/order/commands/merge-order.ts",
      [
        "app/domain/order/commands/merge-order.upcast.ts",
        `${formerly('["JoinOrder"]')}export const merged = ["FuseOrder"];\n`,
      ],
      "app/domain/order/commands/retire-order.ts",
      ["app/domain/order/commands/retire-order.upcast.ts", "export const retired = true;\n"],
      "app/domain/order/commands/star-order.ts",
      ["app/domain/order/commands/star-order.upcast.ts", 'export * from "./history";\n'],
      "app/domain/order/commands/empty-order.ts",
      ["app/domain/order/commands/empty-order.upcast.ts", "export const helper = 1;\n"],
      "app/domain/order/commands/computed-order.ts",
      [
        "app/domain/order/commands/computed-order.upcast.ts",
        `const names = ["OldOrder"];\nexport const formerly = names;\n${UPCASTS}`,
      ],
      ["app/domain/order/commands/ghost-order.upcast.ts", UPCASTS],
      ["app/domain/order/commands/Bad.upcast.ts", UPCASTS],
    ]);
    expect(await problemsOf(root)).toEqual([
      "app/domain/order/commands/Bad.upcast.ts: Command names must be kebab-case (lower-case letters, digits and dashes)",
      'app/domain/order/commands/computed-order.upcast.ts: export "formerly" as an array of string literals, oldest first, declared alone in a const statement of its own, with nothing after the literal but as or satisfies, so bounda generate can read it: export const formerly = ["PlaceOrder"]',
      'app/domain/order/commands/empty-order.upcast.ts: exports neither "upcasts" nor "formerly": an upcast module holds the command\'s schema history, its former names, or both',
      "app/domain/order/commands/ghost-order.upcast.ts: an upcast module needs the command ghost-order.ts next to it",
      'app/domain/order/commands/merge-order.upcast.ts: exports "merged", but commands are not merged: a command\'s upcast module exports "upcasts", "formerly" or both',
      'app/domain/order/commands/retire-order.upcast.ts: exports "retired", but commands are not retired, only removed with their module: a command\'s upcast module exports "upcasts", "formerly" or both',
      'app/domain/order/commands/star-order.upcast.ts: re-exports a module with "export *", whose exports bounda generate cannot read: export "upcasts" and "formerly" by name',
    ]);
  });

  it("holds formerly to the rules boot holds it to, across the app, in the same words", async () => {
    const root = await project([
      "app/domain/order/order-placed.ts",
      "app/domain/order/commands/pay-order.ts",
      "app/domain/order/commands/place-order.ts",
      [
        "app/domain/order/commands/place-order.upcast.ts",
        formerly('["submit-order", "SubmitOrder", "SubmitOrder", "RegisterUser"]'),
      ],
      "app/domain/order/commands/ship-order.ts",
      ["app/domain/order/commands/ship-order.upcast.ts", formerly('"SendOrder"')],
      "app/domain/customer/customer-registered.ts",
      "app/domain/customer/commands/register-customer.ts",
      [
        "app/domain/customer/commands/register-customer.upcast.ts",
        formerly('["SubmitOrder", "PayOrder", "SignUp"]'),
      ],
      "app/domain/customer/commands/rename-customer.ts",
      ["app/domain/customer/commands/rename-customer.upcast.ts", formerly("[]")],
      "app/domain/customer/commands/register-user.ts",
      ["app/domain/customer/commands/register-user.upcast.ts", formerly('["SignUp"]')],
    ]);
    expect(await problemsOf(root)).toEqual([
      'app/domain/customer/commands/register-customer.upcast.ts: formerly names "PayOrder", which is a command of the aggregate "order" now; a name is current or former',
      'app/domain/customer/commands/register-user.upcast.ts: formerly names "SignUp", which RegisterCustomer names too; a stored command runs as one command',
      'app/domain/customer/commands/rename-customer.upcast.ts: export "formerly" must be a non-empty array of the command types it was stored under, oldest first',
      'app/domain/order/commands/place-order.upcast.ts: formerly names "submit-order", which is no command type such as "PlaceOrder"',
      'app/domain/order/commands/place-order.upcast.ts: formerly names "SubmitOrder", which RegisterCustomer names too; a stored command runs as one command',
      'app/domain/order/commands/place-order.upcast.ts: formerly names "SubmitOrder" twice',
      'app/domain/order/commands/place-order.upcast.ts: formerly names "RegisterUser", which is a command of the aggregate "customer" now; a name is current or former',
      'app/domain/order/commands/ship-order.upcast.ts: export "formerly" must be a non-empty array of the command types it was stored under, oldest first',
    ]);
  });
});

describe("discoverProject convention problems", () => {
  it("fails when the application directory is missing", async () => {
    const root = await project([]);
    expect(await problemsOf(root)).toEqual([
      `app: the application directory does not exist; expected app/ under ${root}`,
    ]);
  });

  it("reports every naming problem at once, with the offending path", async () => {
    const root = await project([
      "app/domain/orders_v2/order-placed.ts",
      "app/domain/order/orderPlaced.ts",
      "app/domain/order/commands/pay_order.ts",
      "app/domain/order/commands/audit.memory.ts",
      "app/domain/order/policies/nested/x.ts",
      "app/domain/order/notes.md",
      "app/domain/order/helpers/util.ts",
      "app/read/order-summary/view.ts",
      "app/read/order-summary/README.md",
      "app/read/order-summary/extra.ts",
      "app/read/order-summary/lists/x.ts",
      "app/read/broken/projections/order-placed.ts",
      "app/domain/loose.ts",
    ]);
    expect(await problemsOf(root)).toEqual([
      "app/domain/loose.ts: Aggregates are directories, not modules",
      "app/domain/order/notes.md: only .ts modules are allowed here",
      "app/domain/order/orderPlaced.ts: Event names must be kebab-case (lower-case letters, digits and dashes)",
      "app/domain/order/commands/audit.memory.ts: a port is <port>.ts at the aggregate root; its implementations live in infrastructure/<port>/<implementation>.ts",
      "app/domain/order/commands/pay_order.ts: Command names must be kebab-case (lower-case letters, digits and dashes)",
      "app/domain/order/policies/nested: a policy is a file; a port is <port>.ts at the aggregate root; its implementations live in infrastructure/<port>/<implementation>.ts",
      "app/domain/orders_v2: Aggregate names must be kebab-case (lower-case letters, digits and dashes)",
      "app/read/broken: a read model needs a view.ts with its fields",
      "app/read/order-summary/README.md: only .ts modules are allowed here",
    ]);
  });

  it("ties an upcast module to the event next to it and rejects orphans", async () => {
    const root = await project([
      "app/domain/order/order-placed.ts",
      "app/domain/order/order-placed.upcast.ts",
      "app/domain/order/order-shipped.upcast.ts",
      "app/domain/order/Order_Paid.upcast.ts",
      ["app/domain/order/order-refunded.ts", "export const refund = () => ({});\n"],
      "app/domain/order/order-refunded.upcast.ts",
    ]);
    expect(await problemsOf(root)).toEqual([
      "app/domain/order/Order_Paid.upcast.ts: Event names must be kebab-case (lower-case letters, digits and dashes)",
      "app/domain/order/order-refunded.upcast.ts: order-refunded.ts is not an event: an event exports payload, begin or evolve",
      "app/domain/order/order-shipped.upcast.ts: an upcast module needs the event order-shipped.ts next to it",
    ]);
    const valid = await project([
      "app/domain/order/order-placed.ts",
      "app/domain/order/order-placed.upcast.ts",
      "app/domain/order/order-paid.ts",
    ]);
    const model = await discoverProject({ root: valid });
    expect(relativePaths(model)).toMatchObject({
      aggregates: [
        {
          name: "order",
          events: [
            ["orderPaid", "OrderPaid", "app/domain/order/order-paid.ts", null],
            [
              "orderPlaced",
              "OrderPlaced",
              "app/domain/order/order-placed.ts",
              "app/domain/order/order-placed.upcast.ts",
            ],
          ],
        },
      ],
    });
  });

  it("checks names and stray files in every kind of directory", async () => {
    const root = await project([
      "app/domain/order/order-placed.ts",
      "app/domain/order/commands/Bad.ts",
      "app/domain/order/commands/notes.md",
      "app/domain/order/policies/Bad.ts",
      "app/domain/order/policies/notes.md",
      "app/domain/order/processes/Bad/index.ts",
      "app/domain/order/processes/notes.md",
      "app/domain/order/processes/payment/index.ts",
      "app/domain/order/processes/payment/notes.md",
      "app/read/order-summary/view.ts",
      "app/read/order-summary/projections/order/Bad.ts",
      "app/read/order-summary/projections/notes.md",
      "app/read/order-summary/queries/Bad.ts",
      "app/read/order-summary/queries/notes.md",
      "app/read/Bad/view.ts",
    ]);
    const problems = await problemsOf(root);
    expect(problems).toHaveLength(12);
    expect(problems).toEqual(
      expect.arrayContaining([
        "app/domain/order/commands/Bad.ts: Command names must be kebab-case (lower-case letters, digits and dashes)",
        "app/domain/order/commands/notes.md: only .ts modules are allowed here",
        "app/domain/order/policies/Bad.ts: Policy names must be kebab-case (lower-case letters, digits and dashes)",
        "app/domain/order/policies/notes.md: only .ts modules are allowed here",
        "app/domain/order/processes/Bad: Process names must be kebab-case (lower-case letters, digits and dashes)",
        "app/domain/order/processes/notes.md: only .ts modules are allowed here",
        "app/domain/order/processes/payment/notes.md: only .ts modules are allowed here",
        "app/read/Bad: Read model names must be kebab-case (lower-case letters, digits and dashes)",
        "app/read/order-summary/projections/order/Bad.ts: Projection names must be kebab-case (lower-case letters, digits and dashes)",
        "app/read/order-summary/projections/notes.md: only .ts modules are allowed here",
        "app/read/order-summary/queries/Bad.ts: Query names must be kebab-case (lower-case letters, digits and dashes)",
        "app/read/order-summary/queries/notes.md: only .ts modules are allowed here",
      ]),
    );
  });

  it("takes for an event the root module that exports an event's function, and leaves the rest alone", async () => {
    const root = await project([
      [
        "app/domain/order/order-placed.ts",
        'import type { Event } from "./+types/order-placed";\nexport const payload = ({ z }: Event.PayloadArgs) => z.object({});\nexport const begin = () => ({});\n',
      ],
      ["app/domain/order/order-paid.ts", "export function evolve() {\n  return {};\n}\n"],
      [
        "app/domain/order/order-shipped.ts",
        "const evolve = () => ({});\ninterface Shipped {}\nexport { type Shipped, evolve, };\n",
      ],
      [
        "app/domain/order/money.ts",
        "export interface Money {}\nexport const create = () => ({});\nexport const apply = () => ({});\n",
      ],
      ["app/domain/order/pricing.ts", "export async function totalOf() {\n  return 0;\n}\n"],
      [
        "app/domain/order/notes.ts",
        "// export const evolve = () => ({});\nexport type Note = string;\n",
      ],
      [
        "app/domain/order/draft.ts",
        "/*\nexport const evolve = () => ({});\n*/\nexport * from './notes.ts';\n",
      ],
      "app/domain/order/helpers/format.ts",
    ]);
    const model = await discoverProject({ root });
    expect(model.aggregates[0]?.events.map((event) => event.key)).toEqual([
      "orderPaid",
      "orderPlaced",
      "orderShipped",
    ]);
    expect(model.aggregates[0]?.ports).toEqual([]);
  });

  it("rejects a root module that exports an event's function next to anything else", async () => {
    const root = await project([
      [
        "app/domain/order/order-cancelled.ts",
        "export const evolve = () => ({});\nexport const reasons = [];\nexport function limitOf() {}\n",
      ],
      [
        "app/domain/order/discount.ts",
        "const apply = () => 0;\nexport { apply as evolve, apply };\nexport type { Discount } from './x';\n",
      ],
      [
        "app/domain/order/order-refunded.ts",
        "export const evolve = () => ({});\nexport enum Reason {}\nexport default evolve;\nexport * from './x';\n",
      ],
    ]);
    expect(await problemsOf(root)).toEqual([
      'app/domain/order/discount.ts: exports "evolve", an event\'s, and "apply" besides: an event exports only payload, begin and evolve',
      'app/domain/order/order-cancelled.ts: exports "evolve", an event\'s, and "reasons", "limitOf" besides: an event exports only payload, begin and evolve',
      'app/domain/order/order-refunded.ts: exports "evolve", an event\'s, and "Reason", "default", "*" besides: an event exports only payload, begin and evolve',
    ]);
  });

  it("warns about a module that imports its own +types without being an event, and about misspelled directories", async () => {
    const root = await project([
      "app/domain/order/order-placed.ts",
      [
        "app/domain/order/order-paid.ts",
        '// Paid in full.\nimport type { Event } from "./+types/order-paid";\nexport const apply = ({ state }: Event.EvolveArgs) => state;\n',
      ],
      [
        "app/domain/order/order-shipped.ts",
        "import type {\n  Event,\n} from './+types/order-shipped.js';\nexport const evolv = (_: Event.EvolveArgs) => ({});\n",
      ],
      ["app/domain/order/money.ts", "export const create = () => ({});\n"],
      [
        "app/domain/order/pricing.ts",
        'import type { Event } from "./+types/order-placed";\nexport const discountOf = (_: Event.BeginArgs) => 0;\n',
      ],
      "app/domain/order/commands/place-order.ts",
      "app/domain/order/command/place-order.ts",
      "app/domain/order/Policies/notify-on-order-placed.ts",
      "app/domain/order/policys/",
      "app/domain/order/proceses/",
      "app/domain/order/infra/",
      "app/domain/order/infrastucture/",
      "app/domain/order/common/",
      "app/domain/order/helpers/",
      "app/domain/order/model/",
    ]);
    const { warnings } = await discoverProject({ root });
    const notRead = "the generator does not read this directory; rename it to";
    expect(warnings).toEqual([
      {
        module: "order",
        message:
          "app/domain/order/order-paid.ts: imports ./+types/order-paid but exports no payload, begin or evolve, so it is not an event",
      },
      {
        module: "order",
        message:
          "app/domain/order/order-shipped.ts: imports ./+types/order-shipped but exports no payload, begin or evolve, so it is not an event",
      },
      {
        module: "order",
        message: `app/domain/order/Policies: ${notRead} policies if that is what it holds`,
      },
      {
        module: "order",
        message: `app/domain/order/command: ${notRead} commands if that is what it holds`,
      },
      {
        module: "order",
        message: `app/domain/order/infra: ${notRead} infrastructure if that is what it holds`,
      },
      {
        module: "order",
        message: `app/domain/order/infrastucture: ${notRead} infrastructure if that is what it holds`,
      },
      {
        module: "order",
        message: `app/domain/order/policys: ${notRead} policies if that is what it holds`,
      },
      {
        module: "order",
        message: `app/domain/order/proceses: ${notRead} processes if that is what it holds`,
      },
    ]);
  });

  it("finds the ports of an aggregate with their module and implementations, sorted", async () => {
    const root = await project([
      "app/domain/order/order-placed.ts",
      [
        "app/domain/order/notifier.ts",
        "export type Notifier = (message: string) => Promise<void>;\n",
      ],
      "app/domain/order/infrastructure/notifier/smtp.ts",
      "app/domain/order/infrastructure/notifier/in-memory.ts",
      "app/domain/order/infrastructure/notifier/_shared.ts",
      "app/domain/order/infrastructure/notifier/+types/smtp.ts",
      "app/domain/order/infrastructure/notifier/smtp.test.ts",
      [
        "app/domain/order/audit-log.ts",
        "import type { X } from './x';\nexport interface AuditLog {\n  record(entry: string): void;\n}\n",
      ],
      "app/domain/order/infrastructure/audit-log/memory.ts",
      ["app/domain/order/money.ts", "export interface Money {}\n"],
    ]);
    const model = await discoverProject({ root });
    expect(
      model.aggregates[0]?.ports.map((port) => ({
        key: port.key,
        typeName: port.typeName,
        path: fromRoot(root, port.path),
        implementations: port.implementations.map((implementation) => [
          implementation.name,
          fromRoot(root, implementation.path),
        ]),
      })),
    ).toEqual([
      {
        key: "auditLog",
        typeName: "AuditLog",
        path: "app/domain/order/audit-log.ts",
        implementations: [["memory", "app/domain/order/infrastructure/audit-log/memory.ts"]],
      },
      {
        key: "notifier",
        typeName: "Notifier",
        path: "app/domain/order/notifier.ts",
        implementations: [
          ["in-memory", "app/domain/order/infrastructure/notifier/in-memory.ts"],
          ["smtp", "app/domain/order/infrastructure/notifier/smtp.ts"],
        ],
      },
    ]);
    expect(model.aggregates[0]?.events.map((event) => event.key)).toEqual(["orderPlaced"]);
  });

  it("tells a port that sends personal data, which imports its own types without being taken for an event", async () => {
    const root = await project([
      [
        "app/domain/order/mailer.ts",
        [
          'import type { Port } from "./+types/mailer";',
          "export interface Mailer {}",
          "export const sendsPersonalData = {} satisfies Port.SendsPersonalData;",
          "export const onPersonalDataForgotten = () => {};",
          "",
        ].join("\n"),
      ],
      ["app/domain/order/infrastructure/mailer/memory.ts", "export const recipient = null;\n"],
      ["app/domain/order/audit-log.ts", "export interface AuditLog {}\n"],
      "app/domain/order/infrastructure/audit-log/memory.ts",
    ]);
    const found = await discoverProject({ root });
    expect(found.aggregates[0]?.ports.map(({ key, sends }) => [key, sends])).toEqual([
      ["auditLog", false],
      ["mailer", true],
    ]);
    expect(found.warnings).toEqual([]);
  });

  it("refuses a port with a recipient's handlers that does not say what it sends, and one that names the recipient itself", async () => {
    const root = await project([
      [
        "app/domain/order/mailer.ts",
        "export interface Mailer {}\nexport const recipient = {};\nexport const onPersonalDataForgotten = () => {};\n",
      ],
      "app/domain/order/infrastructure/mailer/memory.ts",
      [
        "app/domain/order/sms.ts",
        "export interface Sms {}\nexport { onPersonalDataRedacted, onProcessingRestricted };\n",
      ],
      "app/domain/order/infrastructure/sms/fake.ts",
    ]);
    expect(await problemsOf(root)).toEqual([
      'app/domain/order/mailer.ts: exports "recipient", which each implementation in infrastructure/mailer exports: the port exports sendsPersonalData, the categories it sends',
      'app/domain/order/sms.ts: exports "onPersonalDataRedacted", "onProcessingRestricted", which tell a recipient, and no sendsPersonalData: export const sendsPersonalData, the categories of personal data the port sends',
    ]);
  });

  it("refuses each implementation that does not say who receives what its port sends, and each that does when it sends nothing", async () => {
    const root = await project([
      [
        "app/domain/order/mailer.ts",
        "export interface Mailer {}\nexport const sendsPersonalData = {};\n",
      ],
      [
        "app/domain/order/infrastructure/mailer/brevo.ts",
        "// export const recipient = null;\nexport type recipient = string;\nexport default {};\n",
      ],
      [
        "app/domain/order/infrastructure/mailer/mailchimp.ts",
        "const recipient = {};\nexport { recipient };\nexport const create = () => ({});\n",
      ],
      [
        "app/domain/order/infrastructure/mailer/resend.ts",
        'const headers = { Accept: "*/*" };\nexport const recipient = {};\n/** Builds it. */\nexport const create = () => headers;\n',
      ],
      [
        "app/domain/order/infrastructure/mailer/shared.ts",
        'export * from "../../../../mailers/shared.ts";\n',
      ],
      "app/domain/order/infrastructure/mailer/memory.ts",
      ["app/domain/order/sms.ts", "export interface Sms {}\n"],
      "app/domain/order/infrastructure/sms/fake.ts",
      ["app/domain/order/infrastructure/sms/twilio.ts", "export const recipient = null;\n"],
    ]);
    const missing =
      'exports no "recipient", and its port sends personal data: export const recipient, who receives it, or null when nothing leaves the app through it';
    expect(await problemsOf(root)).toEqual([
      `app/domain/order/infrastructure/mailer/brevo.ts: ${missing}`,
      `app/domain/order/infrastructure/mailer/memory.ts: ${missing}`,
      'app/domain/order/infrastructure/sms/twilio.ts: exports "recipient", and its port sends no personal data: export sendsPersonalData from sms.ts, or remove it',
    ]);
  });

  it("tells a port that says whose personal data its calls return", async () => {
    const root = await project([
      [
        "app/domain/order/contacts.ts",
        [
          'import type { Port } from "./+types/contacts";',
          "export interface Contacts {}",
          "export const returnsPersonalData = false satisfies Port.ReturnsPersonalData;",
          "",
        ].join("\n"),
      ],
      "app/domain/order/infrastructure/contacts/memory.ts",
      [
        "app/domain/order/mailer.ts",
        "export interface Mailer {}\nexport { returnsPersonalData };\n",
      ],
      "app/domain/order/infrastructure/mailer/memory.ts",
      ["app/domain/order/audit-log.ts", "export interface AuditLog {}\n"],
      "app/domain/order/infrastructure/audit-log/memory.ts",
    ]);
    const found = await discoverProject({ root });
    expect(found.aggregates[0]?.ports.map(({ key, returns }) => [key, returns])).toEqual([
      ["auditLog", false],
      ["contacts", true],
      ["mailer", true],
    ]);
    expect(found.aggregates[0]?.events).toEqual([]);
    expect(found.warnings).toEqual([]);
    expect(await problemsOf(root)).toEqual([]);
  });

  it("rejects a port without a module, interface or implementations, with extra entries, reserved or named like an event", async () => {
    const infrastructure = "app/domain/order/infrastructure";
    const root = await project([
      "app/domain/order/order-placed.ts",
      `${infrastructure}/order-placed/memory.ts`,
      `${infrastructure}/state/memory.ts`,
      ["app/domain/order/signal.ts", "export interface Signal {}\n"],
      `${infrastructure}/signal/memory.ts`,
      ["app/domain/order/commands.ts", "export interface Commands {}\n"],
      `${infrastructure}/commands/memory.ts`,
      `${infrastructure}/idempotency-key/memory.ts`,
      `${infrastructure}/forget/memory.ts`,
      `${infrastructure}/no-port/memory.ts`,
      ["app/domain/order/no-interface.ts", "export const noInterface = 1;\n"],
      `${infrastructure}/no-interface/memory.ts`,
      ["app/domain/order/no-implementation.ts", "export interface NoImplementation {}\n"],
      `${infrastructure}/no-implementation/`,
      `${infrastructure}/Bad_Port/memory.ts`,
      ["app/domain/order/notes.ts", "export interface Notes {}\n"],
      `${infrastructure}/notes/memory.ts`,
      `${infrastructure}/notes/Bad_Impl.ts`,
      `${infrastructure}/notes/README.md`,
      `${infrastructure}/notes/deep/`,
      `${infrastructure}/loose.ts`,
      `${infrastructure}/README.md`,
    ]);
    expect(await problemsOf(root)).toEqual([
      `${infrastructure}/README.md: only .ts modules are allowed here`,
      `${infrastructure}/loose.ts: infrastructure holds one directory per port: infrastructure/<port>/<implementation>.ts`,
      `${infrastructure}/Bad_Port: Port names must be kebab-case (lower-case letters, digits and dashes)`,
      `${infrastructure}/commands: "commands" is reserved; give the port another name`,
      `${infrastructure}/forget: "forget" is reserved; give the port another name`,
      `${infrastructure}/idempotency-key: "idempotencyKey" is reserved; give the port another name`,
      `${infrastructure}/no-implementation: a port needs at least one implementation: infrastructure/no-implementation/<implementation>.ts`,
      "app/domain/order/no-interface.ts: must export the port's interface, named after the file: export interface NoInterface",
      `${infrastructure}/no-port: has no port: add no-port.ts at the aggregate root exporting interface NoPort`,
      `${infrastructure}/notes/README.md: only .ts modules are allowed here`,
      `${infrastructure}/notes/deep: a port's directory in infrastructure holds only its implementations`,
      `${infrastructure}/notes/Bad_Impl.ts: Implementation names must be kebab-case (lower-case letters, digits and dashes)`,
      `${infrastructure}/order-placed: order-placed.ts is an event of this aggregate; give the port another name`,
      `${infrastructure}/signal: "signal" is reserved; give the port another name`,
      `${infrastructure}/state: "state" is reserved; give the port another name`,
    ]);
  });

  it("finds a read model's ports and leaves its other modules alone", async () => {
    const root = await project([
      "app/domain/order/order-placed.ts",
      "app/read/order-summary/view.ts",
      ["app/read/order-summary/rates.ts", "export type Rates = () => Promise<number>;\n"],
      "app/read/order-summary/infrastructure/rates/fixed.ts",
      "app/read/order-summary/infrastructure/rates/ecb.ts",
      ["app/read/order-summary/rounding.ts", "export const roundCents = (n: number) => n;\n"],
      "app/read/order-summary/formatting/currency.ts",
      "app/read/order-summary/queries/get-order.ts",
    ]);
    const model = await discoverProject({ root });
    expect(
      model.readModels[0]?.ports.map((port) => ({
        key: port.key,
        typeName: port.typeName,
        path: fromRoot(root, port.path),
        implementations: port.implementations.map((implementation) => implementation.name),
      })),
    ).toEqual([
      {
        key: "rates",
        typeName: "Rates",
        path: "app/read/order-summary/rates.ts",
        implementations: ["ecb", "fixed"],
      },
    ]);
    expect(model.warnings).toEqual([]);
  });

  it("rejects a read model's port that is reserved, the view or without a module, and warns about misspelled directories", async () => {
    const infrastructure = "app/read/order-summary/infrastructure";
    const root = await project([
      "app/read/order-summary/view.ts",
      ["app/read/order-summary/table.ts", "export interface Table {}\n"],
      ["app/read/order-summary/actor.ts", "export interface Actor {}\n"],
      `${infrastructure}/table/memory.ts`,
      `${infrastructure}/actor/memory.ts`,
      `${infrastructure}/view/memory.ts`,
      `${infrastructure}/repository-data/memory.ts`,
      `${infrastructure}/search/memory.ts`,
      "app/read/order-summary/query/list-orders.ts",
      "app/read/order-summary/projection/",
      "app/read/order-summary/infra/",
      ["app/read/order-summary/order-placed.ts", "export const project = () => {};\n"],
      [
        "app/read/order-summary/get-order.ts",
        "export const repository = () => null;\nexport const handler = () => null;\n",
      ],
    ]);
    expect(await problemsOf(root)).toEqual([
      `${infrastructure}/actor: "actor" is reserved; give the port another name`,
      `${infrastructure}/repository-data: "repositoryData" is reserved; give the port another name`,
      `${infrastructure}/search: has no port: add search.ts at the read model root exporting interface Search`,
      `${infrastructure}/table: "table" is reserved; give the port another name`,
      `${infrastructure}/view: "view" is reserved; give the port another name`,
    ]);
    await rm(join(root, "app/read/order-summary/infrastructure"), { recursive: true });
    const notRead = "the generator does not read this directory; rename it to";
    const misplaced = "which only a projection or a query does, so it is neither: move it to";
    expect((await discoverProject({ root })).warnings).toEqual([
      {
        module: "orderSummary",
        message: `app/read/order-summary/get-order.ts: exports "repository", "handler", ${misplaced} projections/<aggregate>/get-order.ts or queries/get-order.ts`,
      },
      {
        module: "orderSummary",
        message: `app/read/order-summary/order-placed.ts: exports "project", ${misplaced} projections/<aggregate>/order-placed.ts or queries/order-placed.ts`,
      },
      {
        module: "orderSummary",
        message: `app/read/order-summary/infra: ${notRead} infrastructure if that is what it holds`,
      },
      {
        module: "orderSummary",
        message: `app/read/order-summary/projection: ${notRead} projections if that is what it holds`,
      },
      {
        module: "orderSummary",
        message: `app/read/order-summary/query: ${notRead} queries if that is what it holds`,
      },
    ]);
  });

  it("rejects a read model named like an aggregate", async () => {
    const root = await project([
      "app/domain/order/order-placed.ts",
      "app/read/order/view.ts",
      "app/read/order-summary/view.ts",
    ]);
    expect(await problemsOf(root)).toEqual([
      'app/read/order: "order" is also an aggregate; give the read model another name',
    ]);
  });

  it("rejects a policy and a process of one aggregate with the same name, and two policies whose keys meet", async () => {
    const root = await project([
      "app/domain/order/order-placed.ts",
      "app/domain/order/policies/checkout.ts",
      "app/domain/order/processes/checkout/index.ts",
      "app/domain/order/policies/payment-refund-on-payment-failed.ts",
      "app/domain/order/policies/payment/refund-on-payment-failed.ts",
      "app/domain/payment/payment-failed.ts",
      "app/domain/payment/policies/checkout.ts",
    ]);
    const distinct = "the policies and processes of an aggregate need distinct names";
    expect(await problemsOf(root)).toEqual([
      `app/domain/order/policies/payment/refund-on-payment-failed.ts: "paymentRefundOnPaymentFailed" is also the name of app/domain/order/policies/payment-refund-on-payment-failed.ts; ${distinct}, so give the policy another name`,
      `app/domain/order/processes/checkout: "checkout" is also the name of app/domain/order/policies/checkout.ts; ${distinct}, so give the process another name`,
    ]);
  });

  it("rejects command and policy directories, and port files next to commands, policies and process handlers", async () => {
    const root = await project([
      "app/domain/order/order-placed.ts",
      "app/domain/order/commands/pay-order.ts",
      "app/domain/order/commands/place-order/index.ts",
      "app/domain/order/commands/inventory.fake.ts",
      "app/domain/order/policies/audit-on-order-placed.ts",
      "app/domain/order/policies/mailer.smtp.ts",
      "app/domain/order/policies/mail-on-order-placed/index.ts",
      "app/domain/order/policies/payment/refund-on-payment-failed/index.ts",
      "app/domain/order/processes/payment/index.ts",
      "app/domain/order/processes/payment/gateway.stripe.ts",
      "app/domain/payment/payment-failed.ts",
    ]);
    const hint =
      "a port is <port>.ts at the aggregate root; its implementations live in infrastructure/<port>/<implementation>.ts";
    expect(await problemsOf(root)).toEqual([
      `app/domain/order/commands/place-order: a command is a file; ${hint}`,
      `app/domain/order/commands/inventory.fake.ts: ${hint}`,
      `app/domain/order/policies/mail-on-order-placed: a policy is a file; ${hint}`,
      `app/domain/order/policies/mailer.smtp.ts: ${hint}`,
      `app/domain/order/policies/payment/refund-on-payment-failed: a policy is a file; ${hint}`,
      `app/domain/order/processes/payment/gateway.stripe.ts: ${hint}`,
    ]);
  });

  it("finds a process's handlers for other aggregates' events in folders named after them", async () => {
    const root = await project([
      "app/domain/order/order-placed.ts",
      "app/domain/order/processes/checkout/index.ts",
      "app/domain/order/processes/checkout/on-order-placed.ts",
      "app/domain/order/processes/checkout/payment/on-payment-failed.ts",
      "app/domain/payment/payment-failed.ts",
    ]);
    const model = await discoverProject({ root });
    const order = model.aggregates.find((aggregate) => aggregate.name === "order");
    expect(
      order?.processes[0]?.handlers.map((handler) => [handler.aggregate, handler.eventKey]),
    ).toEqual([
      ["order", "orderPlaced"],
      ["payment", "paymentFailed"],
    ]);
  });

  it("rejects handlers of events another aggregate lacks and misplaced aggregate folders", async () => {
    const root = await project([
      "app/domain/order/order-placed.ts",
      "app/domain/order/processes/checkout/index.ts",
      "app/domain/order/processes/checkout/order/on-order-placed.ts",
      "app/domain/order/processes/checkout/payment/on-payment-lost.ts",
      "app/domain/order/processes/checkout/payment/payment-failed.ts",
      "app/domain/order/processes/checkout/payment/deeper/",
      "app/domain/order/processes/checkout/payment/notes.md",
      "app/domain/order/policies/payment/notes.md",
      "app/domain/payment/payment-failed.ts",
      "app/read/payments/view.ts",
      "app/read/payments/projections/payment/notes.md",
    ]);
    expect(await problemsOf(root)).toEqual([
      "app/domain/order/policies/payment/notes.md: only .ts modules are allowed here",
      "app/domain/order/processes/checkout/order: these are order's own events; put their handlers in the process directory",
      "app/domain/order/processes/checkout/payment/notes.md: only .ts modules are allowed here",
      "app/domain/order/processes/checkout/payment/deeper: a folder of another aggregate's handlers holds only on-<event>.ts",
      "app/domain/order/processes/checkout/payment/payment-failed.ts: process handlers are named on-<event>.ts",
      "app/read/payments/projections/payment/notes.md: only .ts modules are allowed here",
      'app/domain/order/processes/checkout/payment/on-payment-lost.ts: "paymentLost" is not an event of the aggregate "payment"',
    ]);
  });

  it("finds no event for the reactions to an aggregate refused for its name", async () => {
    const root = await project([
      "app/domain/order/order-placed.ts",
      "app/domain/order/processes/checkout/index.ts",
      "app/domain/order/processes/checkout/Payment/on-payment-failed.ts",
      ["app/domain/order/policies/Payment/refund.ts", 'export const on = "PaymentFailed";\n'],
      "app/domain/Payment/payment-failed.ts",
    ]);
    expect(await problemsOf(root)).toEqual([
      "app/domain/Payment: Aggregate names must be kebab-case (lower-case letters, digits and dashes)",
      'app/domain/order/processes/checkout/Payment/on-payment-failed.ts: "paymentFailed" is not an event of the aggregate "Payment"',
      'app/domain/order/policies/Payment/refund.ts: "PaymentFailed" is not an event of the aggregate "Payment"',
    ]);
  });

  it("reads on-timeout.ts as the handler of an aggregate's Timeout event", async () => {
    const root = await project([
      "app/domain/order/timeout.ts",
      "app/domain/order/processes/payment/index.ts",
      "app/domain/order/processes/payment/on-timeout.ts",
    ]);
    expect(await problemsOf(root)).toEqual([]);
    const model = await discoverProject({ root });
    expect(model.aggregates[0]?.processes[0]?.handlers.map((handler) => handler.eventKey)).toEqual([
      "timeout",
    ]);
  });

  it("takes a process's state.upcast.ts as its state's schema history, and refuses one that exports anything but upcasts and deadlines", async () => {
    const chain = "export const upcasts = [(state) => state];\n";
    const valid = await project([
      "app/domain/order/order-placed.ts",
      "app/domain/order/processes/payment/index.ts",
      [
        "app/domain/order/processes/payment/state.upcast.ts",
        `export interface StateV1 {\n  readonly reminder: string;\n}\n${chain}export const deadlines = { reminder: "nudge" };\n`,
      ],
      "app/domain/order/processes/refund/index.ts",
    ]);
    const model = await discoverProject({ root: valid });
    expect(
      model.aggregates[0]?.processes.map((process) => [
        process.key,
        process.stateUpcasts?.relativePath ?? null,
      ]),
    ).toEqual([
      ["payment", "app/domain/order/processes/payment/state.upcast.ts"],
      ["refund", null],
    ]);
    const root = await project([
      "app/domain/order/order-placed.ts",
      "app/domain/order/processes/audit/index.ts",
      ["app/domain/order/processes/audit/state.upcast.ts", 'export * from "./history.ts";\n'],
      "app/domain/order/processes/payment/index.ts",
      [
        "app/domain/order/processes/payment/state.upcast.ts",
        `${chain}export const formerly = ["Checkout"];\nexport const retired = true;\n`,
      ],
      "app/domain/order/processes/refund/index.ts",
      ["app/domain/order/processes/refund/state.upcast.ts", 'export const merged = ["Payout"];\n'],
      "app/domain/order/processes/review/index.ts",
      [
        "app/domain/order/processes/review/state.upcast.ts",
        `${chain}export const deadline = { reminder: "nudge" };\n`,
      ],
      "app/domain/order/processes/shipping/index.ts",
      [
        "app/domain/order/processes/shipping/state.upcast.ts",
        'export const deadlines = { reminder: "nudge" };\n',
      ],
    ]);
    const only = `state.upcast.ts exports only "upcasts" and "deadlines", the schema history of the process's state`;
    expect(await problemsOf(root)).toEqual([
      'app/domain/order/processes/audit/state.upcast.ts: re-exports a module with "export *", whose exports bounda generate cannot read: export "upcasts" and "deadlines" by name',
      `app/domain/order/processes/payment/state.upcast.ts: exports "formerly", "retired": ${only}`,
      `app/domain/order/processes/refund/state.upcast.ts: exports "merged": ${only}`,
      `app/domain/order/processes/review/state.upcast.ts: exports "deadline": ${only}`,
      `app/domain/order/processes/shipping/state.upcast.ts: exports no "upcasts": state.upcast.ts holds the schema history of the process's state`,
    ]);
  });

  it("rejects process handlers that do not match an event of the aggregate", async () => {
    const root = await project([
      "app/domain/order/order-placed.ts",
      "app/domain/order/processes/payment/index.ts",
      "app/domain/order/processes/payment/on-order-placed.ts",
      "app/domain/order/processes/payment/on-order-shipped.ts",
      "app/domain/order/processes/payment/order-paid.ts",
      "app/domain/order/processes/payment/on-timeout.ts",
      "app/domain/order/processes/payment/steps/",
      "app/domain/order/processes/loose.ts",
      "app/domain/order/processes/empty/",
    ]);
    expect(await problemsOf(root)).toEqual([
      "app/domain/order/processes/loose.ts: a process is a directory with an index.ts",
      "app/domain/order/processes/empty: a process directory needs an index.ts with its config",
      "app/domain/order/processes/payment/steps: a process directory holds only index.ts, state.upcast.ts, on-*.ts and at-*.ts handlers, and folders named after other aggregates",
      'app/domain/order/processes/payment/on-order-shipped.ts: "orderShipped" is not an event of this aggregate',
      "app/domain/order/processes/payment/on-timeout.ts: the timeout handler is at-timeout.ts now; rename the file",
      "app/domain/order/processes/payment/order-paid.ts: process handlers are named on-<event>.ts or at-<deadline>.ts",
    ]);
  });

  it("puts projections in folders named after aggregates and rejects anything else", async () => {
    const root = await project([
      "app/domain/order/order-placed.ts",
      "app/read/order-summary/view.ts",
      "app/read/order-summary/projections/order/order-placed.ts",
      "app/read/order-summary/projections/order/deeper/",
      "app/read/order-summary/projections/order-placed.ts",
      "app/read/order-summary/projections/nested/",
      "app/read/order-summary/queries/get-order.ts",
      "app/read/order-summary/queries/Nested/",
    ]);
    expect(await problemsOf(root)).toEqual([
      "app/read/order-summary/projections/order-placed.ts: a projection lives in a folder named after the aggregate whose event it projects: projections/<aggregate>/<event>.ts",
      'app/read/order-summary/projections/nested: "nested" is not an aggregate of the app',
      "app/read/order-summary/projections/order/deeper: projections are single modules; directories are not allowed here",
      "app/read/order-summary/queries/Nested: queries are single modules; directories are not allowed here",
    ]);
  });

  it("finds the policies an aggregate keeps for another aggregate's events", async () => {
    const root = await project([
      "app/domain/order/order-placed.ts",
      "app/domain/order/policies/notify-on-order-placed.ts",
      "app/domain/order/policies/payment/refund-on-payment-failed.ts",
      "app/domain/order/policies/payment/charge-on-payment-requested.ts",
      "app/domain/payment/payment-failed.ts",
      "app/domain/payment/payment-requested.ts",
      "app/read/payments/view.ts",
      "app/read/payments/projections/payment/payment-failed.ts",
    ]);
    const model = await discoverProject({ root });
    const order = model.aggregates.find((aggregate) => aggregate.name === "order");
    expect(
      order?.policies.map((policy) => [policy.key, policy.source, policy.triggerKeys]),
    ).toEqual([
      ["notifyOnOrderPlaced", null, ["orderPlaced"]],
      ["paymentChargeOnPaymentRequested", "payment", ["paymentRequested"]],
      ["paymentRefundOnPaymentFailed", "payment", ["paymentFailed"]],
    ]);
    expect(model.readModels[0]?.projections.map((projection) => projection.aggregate)).toEqual([
      "payment",
    ]);
  });

  it("types a policy with the event core derives from its key, and warns when boot would refuse it", async () => {
    const root = await project([
      "app/domain/order/payment-failed.ts",
      "app/domain/order/order-placed.ts",
      "app/domain/order/policies/put-on-hold-on-payment-failed.ts",
      "app/domain/order/policies/archive-on-paymnet-failed.ts",
      [
        "app/domain/order/policies/notify-on-order-placed.ts",
        'export const on = ["OrderPlaced", "PaymentFailed"];\nexport const handler = () => {};\n',
      ],
      ["app/domain/order/policies/hold.ts", 'export const on = "PaymentFailed";\n'],
      "app/domain/order/policies/add-on/notify-on-add-on-removed.ts",
      "app/domain/order/policies/add-on/on-removed.ts",
      "app/domain/add-on/add-on-removed.ts",
      "app/domain/add-on/removed.ts",
    ]);
    const model = await discoverProject({ root });
    const order = model.aggregates.find((aggregate) => aggregate.name === "order");
    expect(order?.policies.map((policy) => [policy.key, policy.triggerKeys])).toEqual([
      ["addOnNotifyOnAddOnRemoved", ["addOnRemoved"]],
      ["addOnOnRemoved", ["removed"]],
      ["archiveOnPaymnetFailed", []],
      ["hold", ["paymentFailed"]],
      ["notifyOnOrderPlaced", ["orderPlaced", "paymentFailed"]],
      ["putOnHoldOnPaymentFailed", ["paymentFailed"]],
    ]);
    expect(model.warnings).toEqual([
      {
        module: "order",
        message:
          'app/domain/order/policies/archive-on-paymnet-failed.ts: its name ends with no event of "order" after "-on-" and it exports no "on", so boot refuses it; is the event misspelled?',
      },
    ]);
  });

  it("warns about a projection named after no event that exports no on", async () => {
    const root = await project([
      "app/domain/order/order-placed.ts",
      "app/domain/order/order-paid.ts",
      "app/domain/customer/customer-registered.ts",
      "app/read/orders/view.ts",
      ["app/read/orders/projections/order/order-placed.ts", "export const project = () => {};\n"],
      [
        "app/read/orders/projections/customer/customer-registered.ts",
        "export const project = () => {};\n",
      ],
      ["app/read/orders/projections/order/order-plcaed.ts", "export const project = () => {};\n"],
      [
        "app/read/orders/projections/order/any-order.ts",
        'export const on = "OrderPlaced";\nexport const project = () => {};\n',
      ],
    ]);
    const model = await discoverProject({ root });
    expect(model.warnings).toEqual([
      {
        module: "orders",
        message:
          'app/read/orders/projections/order/order-plcaed.ts: "orderPlcaed" is not an event of "order" and the module exports no "on"; is the event misspelled?',
      },
    ]);
    expect(
      model.readModels[0]?.projections.map(({ aggregate, eventKey, triggerKeys }) => [
        aggregate,
        eventKey,
        triggerKeys,
      ]),
    ).toEqual([
      ["customer", "customerRegistered", ["customerRegistered"]],
      ["order", "anyOrder", ["orderPlaced"]],
      ["order", "orderPlaced", ["orderPlaced"]],
      ["order", "orderPlcaed", []],
    ]);
  });

  it("rejects a command or a query whose key another aggregate or read model already has", async () => {
    const root = await project([
      "app/domain/order/order-placed.ts",
      "app/domain/order/commands/create.ts",
      "app/domain/customer/customer-registered.ts",
      "app/domain/customer/commands/create.ts",
      "app/read/orders/view.ts",
      "app/read/orders/queries/count.ts",
      "app/read/customers/view.ts",
      "app/read/customers/queries/count.ts",
    ]);
    expect(await problemsOf(root)).toEqual([
      'app/domain/order/commands/create.ts: the command "create" is also app/domain/customer/commands/create.ts; commands share one namespace across the app, so give one of them another name',
      'app/read/orders/queries/count.ts: the query "count" is also app/read/customers/queries/count.ts; queries share one namespace across the app, so give one of them another name',
    ]);
  });

  it("rejects an aggregate or read model whose generated types meet others", async () => {
    const root = await project([
      "app/domain/order/order-placed.ts",
      "app/domain/order-created/order-created-placed.ts",
      "app/domain/test/test-run.ts",
      "app/read/orders/view.ts",
    ]);
    expect(await problemsOf(root)).toEqual([
      "app/domain/order-created: its generated type OrderCreatedState is also that of app/domain/order; give it another name",
      "app/domain/test: its generated type TestPorts is also one of Bounda's own; give it another name",
    ]);
    const readModel = await project(["app/domain/order/order-placed.ts", "app/read/test/view.ts"]);
    expect(await problemsOf(readModel)).toEqual([
      "app/read/test: its generated type TestPorts is also one of Bounda's own; give it another name",
    ]);
  });

  it("rejects an aggregate's own folder and aggregate folders inside another's", async () => {
    const root = await project([
      "app/domain/order/order-placed.ts",
      "app/domain/order/policies/order/notify-on-order-placed.ts",
      "app/domain/order/policies/payment/customer/x.ts",
      "app/domain/order/policies/payment/index.ts",
      "app/domain/customer/customer-registered.ts",
      "app/domain/payment/payment-failed.ts",
    ]);
    expect(await problemsOf(root)).toEqual([
      "app/domain/order/policies/order: these are order's own policies; put them in policies/ directly",
      'app/domain/order/policies/payment/index.ts: "payment" is an aggregate, so policies/payment/ holds policies for its events; name the policy differently',
      "app/domain/order/policies/payment/customer: a folder of another aggregate's policies holds policies, not more aggregates",
    ]);
  });

  it("formats the error message with every problem", async () => {
    const root = await project(["app/domain/orders_v2/x.ts"]);
    await expect(discoverProject({ root })).rejects.toThrow(
      /1 problem in the project layout:\n {2}.*app[\\/]domain[\\/]orders_v2: Aggregate names must be kebab-case/,
    );
  });
});

describe("discoverProject and the lineages of aggregates and processes", () => {
  const RETIRED = "export const retired = true;\n";
  const ID = 'export const aggregateId = "orderId";\n';

  it("reads the names a state.ts and a process's index.ts declare as literals, and the retired aggregates and processes", async () => {
    const root = await project([
      [
        "app/domain/purchase/state.ts",
        'export const aggregateId = "orderId";\nexport const formerly = ["order"];\n',
      ],
      "app/domain/purchase/purchase-placed.ts",
      [
        "app/domain/purchase/processes/charge/index.ts",
        'export const formerly = ["payment"];\nexport const config = () => ({});\n',
      ],
      ["app/domain/purchase/processes/charge/state.upcast.ts", "export const upcasts = [];\n"],
      ["app/domain/purchase/processes/refund/index.ts", RETIRED],
      ["app/domain/invoice/state.ts", `${RETIRED}export const formerly = ["bill"];\n`],
      ["app/domain/customer/state.ts", "export const initialState = {};\n"],
    ]);
    const model = await discoverProject({ root });
    expect(
      model.aggregates.map(({ name, state }) => [name, state?.initialState, state?.formerly]),
    ).toEqual([
      ["customer", true, []],
      ["purchase", false, ["order"]],
    ]);
    const purchase = model.aggregates.find(({ name }) => name === "purchase");
    expect(
      purchase?.processes.map(({ key, formerly, stateUpcasts }) => [
        key,
        formerly,
        stateUpcasts?.relativePath,
      ]),
    ).toEqual([["charge", ["payment"], "app/domain/purchase/processes/charge/state.upcast.ts"]]);
    expect(
      purchase?.retiredProcesses.map(({ key, relativePath, formerly }) => [
        key,
        relativePath,
        formerly,
      ]),
    ).toEqual([["refund", "app/domain/purchase/processes/refund/index.ts", []]]);
    expect(
      model.retiredAggregates.map(({ name, state, formerly }) => [
        name,
        state.relativePath,
        formerly,
      ]),
    ).toEqual([["invoice", "app/domain/invoice/state.ts", ["bill"]]]);
  });

  it("holds the names to boot's rules, a retired one's folder to its module, and refuses what reacts to a retired aggregate, and a state.ts or a process's index.ts it cannot read", async () => {
    const root = await project([
      ["app/domain/purchase/state.ts", `${ID}export const formerly = ["invoice"];\n`],
      "app/domain/purchase/purchase-placed.ts",
      ["app/domain/sale/state.ts", `${ID}export const formerly = ["order"];\n`],
      ["app/domain/shipment/state.ts", `${ID}export const formerly = ["order"];\n`],
      ["app/domain/invoice/state.ts", RETIRED],
      [
        "app/domain/bill/state.ts",
        `${RETIRED}export const initialState = {};\nexport const aggregateId = "billId";\n`,
      ],
      ["app/domain/ledger/state.ts", 'export * from "./shared";\n'],
      "app/domain/ledger/ledger-opened.ts",
      ["app/domain/receipt/state.ts", RETIRED],
      "app/domain/receipt/receipt-sent.ts",
      [
        "app/domain/coupon/state.ts",
        'const names = ["voucher"];\nexport const formerly = names;\n',
      ],
      "app/domain/purchase/policies/invoice/notify-on-invoice-sent.ts",
      "app/domain/purchase/processes/charge/index.ts",
      "app/domain/purchase/processes/charge/invoice/on-invoice-sent.ts",
      ["app/domain/purchase/processes/refund/index.ts", RETIRED],
      "app/domain/purchase/processes/refund/on-purchase-placed.ts",
      ["app/domain/purchase/processes/cancel/index.ts", RETIRED],
      ["app/domain/purchase/processes/audit/index.ts", RETIRED],
      ["app/domain/purchase/processes/audit/state.upcast.ts", "export const upcasts = [];\n"],
      ["app/domain/purchase/processes/gift/index.ts", 'export const formerly = ["cancel"];\n'],
      ["app/domain/purchase/processes/split/index.ts", 'export * from "./shared";\n'],
      "app/read/totals/view.ts",
      "app/read/totals/projections/invoice/invoice-sent.ts",
    ]);
    expect(await problemsOf(root)).toEqual([
      'app/domain/bill/state.ts: exports "retired" and "initialState", "aggregateId" besides: the state.ts of a retired aggregate exports only "retired" and "formerly"',
      'app/domain/coupon/state.ts: export "formerly" as an array of string literals, oldest first, declared alone in a const statement of its own, with nothing after the literal but as or satisfies, so bounda generate can read it: export const formerly = ["order"]',
      'app/domain/ledger/state.ts: re-exports a module with "export *", whose exports bounda generate cannot read: export "formerly" and "retired" by name',
      'app/domain/purchase/policies/invoice: the aggregate "invoice" is retired, and nothing projects or reacts to a retired aggregate\'s events',
      'app/domain/purchase/processes/audit: a retired process holds only its index.ts, exporting "retired" and "formerly": its instances stay in the store, read as stored, and nothing else of it runs',
      'app/domain/purchase/processes/charge/invoice: the aggregate "invoice" is retired, and nothing projects or reacts to a retired aggregate\'s events',
      'app/domain/purchase/processes/refund: a retired process holds only its index.ts, exporting "retired" and "formerly": its instances stay in the store, read as stored, and nothing else of it runs',
      'app/domain/purchase/processes/split/index.ts: re-exports a module with "export *", whose exports bounda generate cannot read: export "formerly" and "retired" by name',
      'app/domain/purchase/processes/gift/index.ts: formerly names "cancel", which is a retired process of the aggregate "purchase"; a name is retired or former',
      'app/domain/receipt: a retired aggregate holds only its state.ts, exporting "retired" and "formerly": its events stay in the store, read as stored, and nothing else of it runs',
      'app/domain/purchase/state.ts: formerly names "invoice", which is a retired aggregate of the app; a name is retired or former',
      'app/domain/shipment/state.ts: formerly names "order", which "sale" names too; a stored stream reads as one aggregate',
      'app/read/totals/projections/invoice: the aggregate "invoice" is retired, and nothing projects or reacts to a retired aggregate\'s events',
    ]);
  });

  it("refuses a policy named as a process was, or as a retired one is, which keep what they handled under it", async () => {
    const policy = 'export const on = "OrderPlaced";\nexport const handler = () => [];\n';
    const root = await project([
      "app/domain/order/order-placed.ts",
      [
        "app/domain/order/processes/order-payment/index.ts",
        'export const formerly = ["payment"];\nexport const config = () => ({});\n',
      ],
      ["app/domain/order/processes/refund/index.ts", RETIRED],
      ["app/domain/order/policies/payment.ts", policy],
      ["app/domain/order/policies/refund.ts", policy],
    ]);
    const why =
      "the events a policy or a process handled stay kept under every name it had, so give the policy another name";
    expect(await problemsOf(root)).toEqual([
      `app/domain/order/policies/payment.ts: "payment" is also a name of the process "orderPayment": ${why}`,
      `app/domain/order/policies/refund.ts: "refund" is also a name of the retired process "refund": ${why}`,
    ]);
  });

  it("refuses a former name that is an aggregate now, one without a state.ts too", async () => {
    const root = await project([
      "app/domain/order/order-placed.ts",
      ["app/domain/purchase/state.ts", `${ID}export const formerly = ["order"];\n`],
      "app/domain/purchase/purchase-placed.ts",
    ]);
    expect(await problemsOf(root)).toEqual([
      'app/domain/purchase/state.ts: formerly names "order", which is an aggregate of the app now; a name is current or former',
    ]);
  });
});

describe("discoverProject and the names an aggregate had", () => {
  it("refuses a state.ts that exports formerly without aggregateId, and a folder named after a name an aggregate had", async () => {
    const root = await project([
      ["app/domain/purchase/state.ts", 'export const formerly = ["order"];\n'],
      "app/domain/purchase/purchase-placed.ts",
      [
        "app/domain/customer/state.ts",
        'export const aggregateId = "clientId";\nexport const formerly = ["client"];\n',
      ],
      "app/domain/customer/customer-registered.ts",
      "app/domain/purchase/policies/client/greet-on-customer-registered.ts",
      "app/domain/purchase/processes/charge/index.ts",
      "app/domain/purchase/processes/charge/client/on-customer-registered.ts",
      "app/read/totals/view.ts",
      "app/read/totals/projections/order/purchase-placed.ts",
    ]);
    expect(await problemsOf(root)).toEqual([
      'app/domain/purchase/state.ts: exports "formerly" but no "aggregateId": commands would read the aggregate\'s id from "purchaseId" from now on, the field named after it; export the field they read it from, aggregateId = "orderId" if it is the one of its last name',
      'app/domain/purchase/policies/client: "client" is a name the aggregate "customer" had; name the folder after the aggregate as it is now',
      'app/domain/purchase/processes/charge/client: "client" is a name the aggregate "customer" had; name the folder after the aggregate as it is now',
      'app/read/totals/projections/order: "order" is a name the aggregate "purchase" had; name the folder after the aggregate as it is now',
    ]);
  });
});
