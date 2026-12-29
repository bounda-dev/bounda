import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { discoverProject } from "../discover.ts";
import { fingerprintStates, readStateSources } from "../fingerprint.ts";
import type {
  AggregateModel,
  EventModel,
  PolicyModel,
  ProjectionModel,
  ProjectModel,
} from "../model.ts";
import { emitProject } from "./index.ts";
import { importPath } from "./paths.ts";
import { emitRegister } from "./register.ts";
import { emitRegistry } from "./registry.ts";
import { emitTypes } from "./types.ts";

const fixtureRoot = resolve(import.meta.dirname, "../../../../core/test-types/fixtures/order-app");
const updateGolden = process.env.UPDATE_GOLDEN === "1";
// A path with `/` on every platform, to match it against the ones written below.
const slashed = (path: string): string => path.split(sep).join("/");

const generatedFilesOnDisk = async (root: string): Promise<readonly string[]> => {
  const found: string[] = [];
  const walk = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules") continue;
        await walk(path);
      } else if (slashed(path).includes("/+types/") || slashed(path).includes("/.bounda/")) {
        found.push(path);
      }
    }
  };
  await walk(root);
  return found.sort();
};

describe("emitProject on the order-app fixture (golden)", () => {
  it("reproduces every generated file of the fixture byte for byte", async () => {
    const model = await discoverProject({ root: fixtureRoot });
    const files = emitProject({
      model,
      fingerprints: fingerprintStates({ sources: await readStateSources(model) }),
    });
    if (updateGolden) {
      for (const file of files) {
        await mkdir(dirname(file.path), { recursive: true });
        await writeFile(file.path, file.content);
      }
    }
    for (const file of files) {
      const onDisk = await readFile(file.path, "utf8").catch(() => null);
      expect(onDisk, relative(fixtureRoot, file.path)).toBe(file.content);
    }
    const emitted = files.map((file) => file.path).sort();
    expect(await generatedFilesOnDisk(fixtureRoot)).toEqual(emitted);
  });
});

const model: ProjectModel = {
  root: "/project",
  appDir: "app",
  aggregates: [
    {
      name: "order",
      directory: "/project/app/domain/order",
      state: null,
      retired: [],
      events: [],
      ports: [],
      commands: [],
      policies: [
        {
          key: "audit",
          on: null,
          triggerKeys: [],
          source: null,
          path: "/project/app/domain/order/policies/audit.ts",
          relativePath: "app/domain/order/policies/audit.ts",
        },
      ],
      processes: [
        {
          key: "followUp",
          typeName: "FollowUp",
          directory: "/project/app/domain/order/processes/follow-up",
          path: "/project/app/domain/order/processes/follow-up/index.ts",
          relativePath: "app/domain/order/processes/follow-up/index.ts",
          handlers: [],
          deadlines: [],
          stateUpcasts: null,
          formerly: [],
        },
      ],
      retiredProcesses: [],
    },
    {
      name: "shipment",
      directory: "/project/app/domain/shipment",
      state: null,
      retired: [],
      events: [
        {
          key: "created",
          typeName: "Created",
          path: "/project/app/domain/shipment/created.ts",
          relativePath: "app/domain/shipment/created.ts",
          upcasts: null,
        },
      ],
      ports: [],
      commands: [],
      policies: [],
      processes: [],
      retiredProcesses: [],
    },
    {
      name: "ticket",
      directory: "/project/app/domain/ticket",
      state: null,
      retired: [],
      events: [
        {
          key: "created",
          typeName: "Created",
          path: "/project/app/domain/ticket/created.ts",
          relativePath: "app/domain/ticket/created.ts",
          upcasts: null,
        },
      ],
      ports: [],
      commands: [],
      policies: [],
      processes: [],
      retiredProcesses: [],
    },
  ],
  retiredAggregates: [],
  readModels: [
    {
      name: "shipments",
      directory: "/project/app/read/shipments",
      view: {
        path: "/project/app/read/shipments/view.ts",
        relativePath: "app/read/shipments/view.ts",
      },
      ports: [],
      projections: [
        {
          aggregate: "shipment",
          eventKey: "created",
          on: null,
          triggerKeys: ["created"],
          path: "/project/app/read/shipments/projections/shipment/created.ts",
          relativePath: "app/read/shipments/projections/shipment/created.ts",
        },
      ],
      queries: [],
    },
  ],
};

const port = (
  name: string,
  typeName: string,
  implementations: readonly string[],
  sends = false,
  returns = false,
) => ({
  key: name,
  sends,
  returns,
  typeName,
  path: `/project/app/domain/order/${name}.ts`,
  relativePath: `app/domain/order/${name}.ts`,
  implementations: implementations.map((implementation) => ({
    name: implementation,
    path: `/project/app/domain/order/infrastructure/${name}/${implementation}.ts`,
    relativePath: `app/domain/order/infrastructure/${name}/${implementation}.ts`,
  })),
});

const withPorts: ProjectModel = {
  ...model,
  aggregates: [
    {
      ...(model.aggregates[0] as ProjectModel["aggregates"][number]),
      ports: [port("mailer", "Mailer", ["in-memory", "smtp"]), port("sms", "Sms", ["fake"])],
      policies: [
        ...(model.aggregates[0] as ProjectModel["aggregates"][number]).policies,
        {
          key: "notifyOnOrderPlaced",
          on: null,
          triggerKeys: ["orderPlaced"],
          path: "/project/app/domain/order/policies/notify-on-order-placed.ts",
          relativePath: "app/domain/order/policies/notify-on-order-placed.ts",
          source: "shipment",
        },
      ],
    },
    ...model.aggregates.slice(1),
  ],
};

const BIOME_OFF = [
  "// biome-ignore-all lint: written by bounda generate",
  "// biome-ignore-all format: written by bounda generate",
  "// biome-ignore-all assist/source/organizeImports: written by bounda generate",
];
const OPT_OUT = ["/* eslint-disable */", ...BIOME_OFF];

describe("emitProject and the project's linters", () => {
  it("turns ESLint and Biome off in every file, and ends each without a newline", () => {
    for (const { path, content } of emitProject({ model: withPorts })) {
      const header = path.endsWith("register.d.ts") ? BIOME_OFF : OPT_OUT;
      expect(content.split("\n").slice(0, header.length)).toEqual(header);
      expect(content.endsWith("\n")).toBe(false);
    }
  });
});

describe("emitRegistry", () => {
  it("lists bounda.audit.ts as the registry's audit when the project has one, under an alias of its own beside a policy of the same name", () => {
    const audit = { path: "/project/bounda.audit.ts", relativePath: "bounda.audit.ts" };
    const { content } = emitRegistry({
      model: { ...model, audit },
      path: "/project/.bounda/registry.ts",
    });
    expect(content).toContain('import * as appAudit from "../bounda.audit.ts";');
    expect(content).toContain("  },\n  audit: appAudit,\n} as const satisfies Registry;");
    expect(emitRegistry({ model, path: "/project/.bounda/registry.ts" }).content).not.toContain(
      "bounda.audit.ts",
    );
  });

  it("imports an upcast module under its own alias and lists it under upcasts", () => {
    const shipment = model.aggregates[1] as ProjectModel["aggregates"][number];
    const created = shipment.events[0] as ProjectModel["aggregates"][number]["events"][number];
    const withUpcasts: ProjectModel = {
      ...model,
      aggregates: [
        model.aggregates[0] as ProjectModel["aggregates"][number],
        {
          ...shipment,
          events: [
            {
              ...created,
              upcasts: {
                path: "/project/app/domain/shipment/created.upcast.ts",
                relativePath: "app/domain/shipment/created.upcast.ts",
                chain: true,
                formerly: [],
                merged: [],
              },
            },
          ],
        },
        model.aggregates[2] as ProjectModel["aggregates"][number],
      ],
    };
    const { content } = emitRegistry({ model: withUpcasts, path: "/project/.bounda/registry.ts" });
    expect(content).toContain(
      'import * as createdUpcasts from "../app/domain/shipment/created.upcast.ts";',
    );
    expect(content).toContain(
      [
        "    shipment: {",
        "      events: { created: shipmentCreated },",
        "      upcasts: { created: createdUpcasts },",
        "      commands: {},",
      ].join("\n"),
    );
    expect(emitRegistry({ model, path: "/project/.bounda/registry.ts" }).content).not.toContain(
      "upcasts",
    );
  });

  it("imports a retired event like an event and lists it under retired, giving it no types", () => {
    const shipment = model.aggregates[1] as ProjectModel["aggregates"][number];
    const withRetired: ProjectModel = {
      ...model,
      aggregates: [
        model.aggregates[0] as ProjectModel["aggregates"][number],
        {
          ...shipment,
          retired: [
            {
              key: "delayed",
              typeName: "Delayed",
              path: "/project/app/domain/shipment/delayed.ts",
              relativePath: "app/domain/shipment/delayed.ts",
              upcasts: null,
            },
          ],
        },
        model.aggregates[2] as ProjectModel["aggregates"][number],
      ],
    };
    const files = emitProject({ model: withRetired });
    const registry = files.find(
      (file) => slashed(file.path) === "/project/.bounda/registry.ts",
    )?.content;
    expect(registry).toContain('import * as delayed from "../app/domain/shipment/delayed.ts";');
    expect(registry).toContain(
      [
        "    shipment: {",
        "      events: { created: shipmentCreated },",
        "      retired: { delayed },",
        "      commands: {},",
      ].join("\n"),
    );
    expect(files.map((file) => file.path)).toEqual(emitProject({ model }).map((file) => file.path));
    const types = files.find((file) => slashed(file.path) === "/project/.bounda/types.ts")?.content;
    expect(types).not.toContain("Delayed");
    expect(emitRegistry({ model, path: "/project/.bounda/registry.ts" }).content).not.toContain(
      "retired",
    );
  });

  it("checks the upcast chain in the +types of an event that has an upcast module, and only there", () => {
    const shipment = model.aggregates[1] as ProjectModel["aggregates"][number];
    const created = shipment.events[0] as ProjectModel["aggregates"][number]["events"][number];
    const withUpcasts: ProjectModel = {
      ...model,
      aggregates: [
        model.aggregates[0] as ProjectModel["aggregates"][number],
        {
          ...shipment,
          events: [
            {
              ...created,
              upcasts: {
                path: "/project/app/domain/shipment/created.upcast.ts",
                relativePath: "app/domain/shipment/created.upcast.ts",
                chain: true,
                formerly: [],
                merged: [],
              },
            },
          ],
        },
        model.aggregates[2] as ProjectModel["aggregates"][number],
      ],
    };
    const typesOf = (project: ProjectModel) =>
      emitProject({ model: project }).find((file) =>
        slashed(file.path).endsWith("shipment/+types/created.ts"),
      )?.content ?? "";
    const content = typesOf(withUpcasts);
    expect(content).toContain('type UpcastModule = typeof import("../created.upcast.ts");');
    expect(content).toContain(
      "  type UpcastsCheck = core.UpcastsCheck<core.PayloadOf<Module>, UpcastModule>;",
    );
    expect(typesOf(model)).not.toContain("UpcastsCheck");
    expect(typesOf(model)).not.toContain("UpcastModule");
  });

  it("checks the upcast chain in the +types of a command only where its upcast module exports upcasts", () => {
    const order = model.aggregates[0] as ProjectModel["aggregates"][number];
    const withCommand = (chain: boolean): ProjectModel => ({
      ...model,
      aggregates: [
        {
          ...order,
          commands: [
            {
              key: "payOrder",
              typeName: "PayOrder",
              path: "/project/app/domain/order/commands/pay-order.ts",
              relativePath: "app/domain/order/commands/pay-order.ts",
              upcasts: {
                path: "/project/app/domain/order/commands/pay-order.upcast.ts",
                relativePath: "app/domain/order/commands/pay-order.upcast.ts",
                chain,
                formerly: ["SettleOrder"],
              },
            },
          ],
        },
        ...model.aggregates.slice(1),
      ],
    });
    const typesOf = (project: ProjectModel) =>
      emitProject({ model: project }).find((file) =>
        slashed(file.path).endsWith("order/commands/+types/pay-order.ts"),
      )?.content ?? "";
    expect(typesOf(withCommand(true))).toContain(
      'type UpcastModule = typeof import("../pay-order.upcast.ts");',
    );
    expect(typesOf(withCommand(false))).not.toContain("UpcastModule");
    expect(typesOf(withCommand(false))).toContain("Upcasts");
  });

  it("types the state's upcasts and renamed deadlines in the +types of a process's index.ts, checks them only where it has a state.upcast.ts, and lists that under stateUpcasts", () => {
    const order = model.aggregates[0] as ProjectModel["aggregates"][number];
    const followUp = order.processes[0] as ProjectModel["aggregates"][number]["processes"][number];
    const withStateUpcasts: ProjectModel = {
      ...model,
      aggregates: [
        {
          ...order,
          processes: [
            {
              ...followUp,
              stateUpcasts: {
                path: "/project/app/domain/order/processes/follow-up/state.upcast.ts",
                relativePath: "app/domain/order/processes/follow-up/state.upcast.ts",
              },
            },
          ],
        },
        ...model.aggregates.slice(1),
      ],
    };
    const typesOf = (project: ProjectModel) =>
      emitProject({ model: project }).find((file) =>
        slashed(file.path).endsWith("follow-up/+types/index.ts"),
      )?.content ?? "";
    const content = typesOf(withStateUpcasts);
    const stateUpcastModule = 'type StateUpcastModule = typeof import("../state.upcast.ts");';
    const check = [
      "  type StateUpcastsCheck = core.StateUpcastsCheck<",
      "    core.ProcessStateInputOf<Module>,",
      "    StateUpcastModule,",
      "    core.ProcessDeadlineFields<Module>",
      "  >;",
    ].join("\n");
    expect(content).toContain('type Module = typeof import("../index.ts");');
    expect(content).toContain(stateUpcastModule);
    expect(content).toContain(
      [
        "  type StateUpcasts = core.Upcasts<core.ProcessStateInputOf<Module>>;",
        "  type RenamedDeadlines = core.ProcessRenamedDeadlines<Module>;",
      ].join("\n"),
    );
    expect(content).toContain(check);
    // Without one, the file is the same but for the check and the module it checks.
    expect(typesOf(model)).toBe(
      content.replace(`${stateUpcastModule}\n`, "").replace(`${check}\n`, ""),
    );
    const registryOf = (project: ProjectModel) =>
      emitRegistry({ model: project, path: "/project/.bounda/registry.ts" }).content;
    expect(registryOf(withStateUpcasts)).toContain(
      'import * as followUpStateUpcasts from "../app/domain/order/processes/follow-up/state.upcast.ts";',
    );
    expect(registryOf(withStateUpcasts)).toContain("          stateUpcasts: followUpStateUpcasts,");
    expect(registryOf(model)).not.toContain("stateUpcasts");
  });

  it("checks every implementation of every port against its interface, quoting file names that are not identifiers", () => {
    const { content } = emitRegistry({
      model: withPorts,
      path: "/project/.bounda/registry.ts",
    });
    expect(content).toContain(
      'import type { ImplementationModule, Registry } from "@bounda-dev/core";',
    );
    expect(content).toContain('import type * as orderMailer from "../app/domain/order/mailer.ts";');
    expect(content).toContain(
      'import * as orderMailerInMemory from "../app/domain/order/infrastructure/mailer/in-memory.ts";',
    );
    expect(content).toContain(
      [
        "      events: {},",
        "      ports: {",
        "        mailer: {",
        '          "in-memory": orderMailerInMemory satisfies ImplementationModule<orderMailer.Mailer>,',
        "          smtp: orderMailerSmtp satisfies ImplementationModule<orderMailer.Mailer>,",
        "        },",
        "        sms: {",
        "          fake: orderSmsFake satisfies ImplementationModule<orderSms.Sms>,",
        "        },",
        "      },",
        "      commands: {},",
        '      policies: { audit: { module: audit }, notifyOnOrderPlaced: { module: notifyOnOrderPlaced, source: "shipment" } },',
      ].join("\n"),
    );
  });

  it("keeps a port's aliases apart from an event named after the aggregate and the port", () => {
    const order = withPorts.aggregates[0] as ProjectModel["aggregates"][number];
    const { content } = emitRegistry({
      model: {
        ...withPorts,
        aggregates: [
          {
            ...order,
            events: [
              {
                key: "orderMailer",
                typeName: "OrderMailer",
                path: "/project/app/domain/order/order-mailer.ts",
                relativePath: "app/domain/order/order-mailer.ts",
                upcasts: null,
              },
              {
                key: "orderMailerSmtp",
                typeName: "OrderMailerSmtp",
                path: "/project/app/domain/order/order-mailer-smtp.ts",
                relativePath: "app/domain/order/order-mailer-smtp.ts",
                upcasts: null,
              },
            ],
          },
          ...withPorts.aggregates.slice(1),
        ],
      },
      path: "/project/.bounda/registry.ts",
    });
    expect(content).toContain(
      'import type * as mailerOrderMailer from "../app/domain/order/mailer.ts";',
    );
    expect(content).toContain(
      'import * as mailerOrderMailerSmtp from "../app/domain/order/infrastructure/mailer/smtp.ts";',
    );
    expect(content).toContain(
      'import * as orderOrderMailer from "../app/domain/order/order-mailer.ts";',
    );
    expect(content).toContain(
      'import * as orderOrderMailerSmtp from "../app/domain/order/order-mailer-smtp.ts";',
    );
    expect(content).toContain(
      "smtp: mailerOrderMailerSmtp satisfies ImplementationModule<mailerOrderMailer.Mailer>,",
    );
  });

  it("prefixes colliding import aliases with their owner and omits absent parts", () => {
    const { content } = emitRegistry({ model, path: "/project/.bounda/registry.ts" });
    expect(content).toBe(`import type { Registry } from "@bounda-dev/core";
// @ts-ignore
import * as audit from "../app/domain/order/policies/audit.ts";
// @ts-ignore
import * as followUp from "../app/domain/order/processes/follow-up/index.ts";
// @ts-ignore
import * as shipmentCreated from "../app/domain/shipment/created.ts";
// @ts-ignore
import * as ticketCreated from "../app/domain/ticket/created.ts";
// @ts-ignore
import * as shipmentsOnShipmentCreated from "../app/read/shipments/projections/shipment/created.ts";
// @ts-ignore
import * as shipmentsView from "../app/read/shipments/view.ts";

export const registry = {
  aggregates: {
    order: {
      events: {},
      commands: {},
      policies: { audit: { module: audit } },
      processes: {
        followUp: {
          module: followUp,
          handlers: {},
        },
      },
      literals: {
        policies: { audit: { on: null } },
        processes: { followUp: { formerly: null } },
      },
    },
    shipment: {
      events: { created: shipmentCreated },
      commands: {},
      policies: {},
      processes: {},
      literals: {},
    },
    ticket: {
      events: { created: ticketCreated },
      commands: {},
      policies: {},
      processes: {},
      literals: {},
    },
  },
  readModels: {
    shipments: {
      view: shipmentsView,
      projections: { shipment: { created: shipmentsOnShipmentCreated } },
      queries: {},
      literals: {
        projections: { shipment: { created: { on: null } } },
      },
    },
  },
} as const satisfies Registry;

export type Modules = [
  typeof import("../app/domain/order/policies/audit.ts"),
  typeof import("../app/domain/order/processes/follow-up/index.ts"),
  typeof import("../app/domain/shipment/created.ts"),
  typeof import("../app/domain/ticket/created.ts"),
  typeof import("../app/read/shipments/projections/shipment/created.ts"),
  typeof import("../app/read/shipments/view.ts"),
];
`);
  });
});

describe("emitRegistry and what the generator read", () => {
  const upcast = (key: string, formerly: readonly string[], merged: readonly string[]) => ({
    path: `/project/app/domain/shipment/${key}.upcast.ts`,
    relativePath: `app/domain/shipment/${key}.upcast.ts`,
    chain: false,
    formerly,
    merged,
  });

  it("writes the names a state module and each process declared it had, and the retired aggregates and processes", () => {
    const [order, ...others] = model.aggregates as [AggregateModel, ...AggregateModel[]];
    const read: ProjectModel = {
      ...model,
      aggregates: [
        {
          ...order,
          state: {
            path: "/project/app/domain/order/state.ts",
            relativePath: "app/domain/order/state.ts",
            initialState: true,
            formerly: ["purchase"],
          },
          retiredProcesses: [
            {
              key: "refund",
              directory: "/project/app/domain/order/processes/refund",
              path: "/project/app/domain/order/processes/refund/index.ts",
              relativePath: "app/domain/order/processes/refund/index.ts",
              formerly: ["giveBack"],
            },
          ],
        },
        ...others,
      ],
      retiredAggregates: [
        {
          name: "invoice",
          directory: "/project/app/domain/invoice",
          state: {
            path: "/project/app/domain/invoice/state.ts",
            relativePath: "app/domain/invoice/state.ts",
          },
          formerly: [],
        },
      ],
    };
    const { content } = emitRegistry({ model: read, path: "/project/.bounda/registry.ts" });
    expect(content).toContain(
      'import * as refund from "../app/domain/order/processes/refund/index.ts";',
    );
    expect(content).toContain("      retiredProcesses: { refund },");
    expect(content).toContain(
      [
        "      literals: {",
        '        state: { formerly: ["purchase"] },',
        "        policies: { audit: { on: null } },",
        '        processes: { followUp: { formerly: null }, refund: { formerly: ["giveBack"] } },',
        "      },",
      ].join("\n"),
    );
    expect(content).toContain(
      [
        "  retiredAggregates: {",
        "    invoice: {",
        "      state: invoiceState,",
        "      literals: {",
        "        state: { formerly: null },",
        "      },",
        "    },",
        "  },",
        "  readModels: {",
      ].join("\n"),
    );
  });

  it("writes beside the modules each on, formerly and merged it read, and null for one a module does not export", () => {
    const [order, shipment, ticket] = model.aggregates as [
      AggregateModel,
      AggregateModel,
      AggregateModel,
    ];
    const shipments = model.readModels[0] as ProjectModel["readModels"][number];
    const read: ProjectModel = {
      ...model,
      aggregates: [
        {
          ...order,
          policies: [
            ...order.policies,
            { ...(order.policies[0] as PolicyModel), key: "settle", on: "OrderPaid" },
          ],
        },
        {
          ...shipment,
          events: [
            {
              ...(shipment.events[0] as EventModel),
              upcasts: upcast("created", [], ["Opened", "Raised"]),
            },
          ],
          retired: [
            {
              key: "lost",
              typeName: "Lost",
              path: "/project/app/domain/shipment/lost.ts",
              relativePath: "app/domain/shipment/lost.ts",
              upcasts: upcast("lost", ["Missing"], []),
            },
          ],
        },
        ticket,
      ],
      readModels: [
        {
          ...shipments,
          projections: [
            {
              ...(shipments.projections[0] as ProjectionModel),
              on: ["Created", "Opened"],
            },
          ],
        },
        {
          name: "archive",
          directory: "/project/app/read/archive",
          view: {
            path: "/project/app/read/archive/view.ts",
            relativePath: "app/read/archive/view.ts",
          },
          ports: [],
          projections: [],
          queries: [],
        },
      ],
    };
    const { content } = emitRegistry({ model: read, path: "/project/.bounda/registry.ts" });
    expect(content).toContain(
      [
        "      literals: {",
        '        policies: { audit: { on: null }, settle: { on: "OrderPaid" } },',
        "        processes: { followUp: { formerly: null } },",
        "      },",
      ].join("\n"),
    );
    expect(content).toContain(
      [
        "      literals: {",
        '        upcasts: { created: { formerly: null, merged: ["Opened", "Raised"] }, lost: { formerly: ["Missing"], merged: null } },',
        "      },",
      ].join("\n"),
    );
    expect(content).toContain(
      [
        "      literals: {",
        '        projections: { shipment: { created: { on: ["Created", "Opened"] } } },',
        "      },",
      ].join("\n"),
    );
    // An aggregate with no upcast module and no policy, or a read model with no projection, has
    // nothing to hold its modules to, and says so: a registry without them is an older
    // generator's.
    expect(content).toMatch(
      /\n {4}archive: \{\n {6}view: \w+,\n {6}projections: \{\},\n {6}queries: \{\},\n {6}literals: \{\},\n {4}\},\n/,
    );
    expect(content.match(/literals: \{\n/g)).toHaveLength(3);
    expect(content.match(/literals: \{\},/g)).toHaveLength(2);
  });
});

describe("emitRegistry with modules named like reserved words or one another", () => {
  it("never binds a reserved word, nor one alias twice", async () => {
    const root = await mkdtemp(join(tmpdir(), "bounda-emit-"));
    try {
      for (const file of [
        "app/domain/order/order-placed.ts",
        "app/domain/order/commands/delete.ts",
        "app/domain/order/commands/checkout.ts",
        "app/domain/order/processes/checkout/index.ts",
      ]) {
        await mkdir(dirname(join(root, file)), { recursive: true });
        await writeFile(join(root, file), "export const evolve = () => ({});\n");
      }
      const model = await discoverProject({ root });
      const { content } = emitRegistry({ model, path: join(root, ".bounda/registry.ts") });
      const bound = [...content.matchAll(/^import \* as (\w+) from/gm)].map((match) => match[1]);
      expect(new Set(bound).size).toBe(bound.length);
      expect(bound).toEqual(
        expect.arrayContaining(["orderDelete", "orderCheckout", "orderCheckout2"]),
      );
      expect(content).toContain("delete: { module: orderDelete }");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("emitRegistry with one empty side", () => {
  it("renders the empty group on one line", () => {
    const { content } = emitRegistry({
      model: { ...model, readModels: [] },
      path: "/project/.bounda/registry.ts",
    });
    expect(content).toContain("\n  readModels: {},\n} as const satisfies Registry;\n");
    const empty = emitRegistry({
      model: { ...model, aggregates: [] },
      path: "/project/.bounda/registry.ts",
    });
    expect(empty.content).toContain(
      "export const registry = {\n  aggregates: {},\n  readModels: {\n",
    );
  });
});

describe("emitTypes", () => {
  it("falls back to UnknownState, uses inferred states when given, created or not, and handles empty maps", () => {
    const { content } = emitTypes({
      model,
      path: "/project/.bounda/types.ts",
      inferredStates: {
        shipment: { inferred: "{ readonly carrier: string }", created: true },
        ticket: { inferred: "{ readonly open?: boolean; readonly title?: string }" },
      },
    });
    expect(content).toBe(`/// <reference path="./register.d.ts" />
import type * as core from "@bounda-dev/core";

export type OrderState = core.UnknownState;
export type OrderCreatedState = OrderState;
export type OrderEvents = Record<never, never>;
export type OrderPorts = core.EmptyPayload;
export type OrderClassification = [
  Expect<core.ClassifiesState<"order.followUp", typeof import("../app/domain/order/processes/follow-up/index.ts")>>,
];

export type ShipmentCreatedState = { readonly carrier: string };
export type ShipmentState = core.NotCreated<ShipmentCreatedState> | ShipmentCreatedState;
export type ShipmentEvents = {
  readonly created: typeof import("../app/domain/shipment/created.ts");
};
export type ShipmentPorts = core.EmptyPayload;
export type ShipmentClassification = [
  Expect<core.ClassifiesPayload<"shipment.Created", typeof import("../app/domain/shipment/created.ts")>>,
];

export type TicketState = { readonly open?: boolean; readonly title?: string };
export type TicketCreatedState = TicketState;
export type TicketEvents = {
  readonly created: typeof import("../app/domain/ticket/created.ts");
};
export type TicketPorts = core.EmptyPayload;
export type TicketClassification = [
  Expect<core.ClassifiesPayload<"ticket.Created", typeof import("../app/domain/ticket/created.ts")>>,
];

export type Events = {
  readonly order: OrderEvents;
  readonly shipment: ShipmentEvents;
  readonly ticket: TicketEvents;
};

export type PortsConfig = Readonly<Record<string, never>>;

export type TestPorts = Readonly<Record<string, never>>;

export type Commands = core.CommandsFacadeOf<Record<never, never>>;

export type ReactionCommands = core.ReactionCommandsFacadeOf<Record<never, never>>;

type Expect<Check extends true> = Check;

export type PersonalCategory = never;
export type RetiredPersonalCategory = never;
export type DeclaredLaws = ["gdpr"];

export type ForgettingReadModel = never;

export type ShipmentsRow = core.RowOf<typeof import("../app/read/shipments/view.ts")>;
export type ShipmentsFieldTypes = core.FieldTypesOf<typeof import("../app/read/shipments/view.ts")>;
export type ShipmentsPorts = core.EmptyPayload;
export type ShipmentsForgetting = Expect<
  core.ForgetsPersonalData<
    "shipments",
    typeof import("../app/domain/shipment/created.ts"),
    false,
    typeof import("../app/read/shipments/view.ts")
  >
>;
export type ShipmentsClassification = Expect<core.ClassifiesColumns<"shipments", typeof import("../app/read/shipments/view.ts")>>;

export type Queries = core.QueriesFacadeOf<Record<never, never>>;
`);
  });

  it("checks every read model's marks and that one projecting personal data handles forgetting, over every module it projects", () => {
    const shipments = model.readModels[0] as ProjectModel["readModels"][number];
    const projection = (
      aggregate: string,
      eventKey: string,
      triggerKeys: readonly string[] = [eventKey],
    ) => ({
      aggregate,
      eventKey,
      on: null,
      triggerKeys,
      path: `/project/app/read/shipments/projections/${aggregate}/${eventKey}.ts`,
      relativePath: `app/read/shipments/projections/${aggregate}/${eventKey}.ts`,
    });
    const typesOf = (projections: ProjectModel["readModels"][number]["projections"]): string =>
      emitTypes({
        model: { ...model, readModels: [{ ...shipments, projections }] },
        path: "/project/.bounda/types.ts",
      }).content;
    expect(
      typesOf([
        projection("bounda", "personalDataForgotten"),
        projection("shipment", "created"),
        projection("ticket", "byOn", []),
        projection("ticket", "created"),
        projection("nowhere", "created"),
      ]),
    ).toContain(`export type ShipmentsForgetting = Expect<
  core.ForgetsPersonalData<
    "shipments",
    | typeof import("../app/domain/shipment/created.ts")
    | TicketEvents[keyof TicketEvents]
    | typeof import("../app/domain/ticket/created.ts"),
    true,
    typeof import("../app/read/shipments/view.ts")
  >
>;`);
    expect(
      typesOf([
        projection("shipment", "created"),
        projection("shipment", "personalDataForgotten", []),
      ]),
    ).toContain(`    | typeof import("../app/domain/shipment/created.ts")
    | ShipmentEvents[keyof ShipmentEvents],
    false,
    typeof import("../app/read/shipments/view.ts")
  >`);
    // The view alone may mark personal fields, so a read model that projects nothing is checked.
    expect(typesOf([projection("bounda", "personalDataForgotten")])).toContain(`    "shipments",
    never,
    true,
    typeof import("../app/read/shipments/view.ts")
  >`);
    expect(typesOf([projection("bounda", "processingRestricted")])).toContain(`    never,
    false,
    typeof import("../app/read/shipments/view.ts")`);
    // What a projection is handed decides, its file name aside.
    expect(
      typesOf([
        projection("bounda", "processingRestricted", [
          "processingRestricted",
          "personalDataForgotten",
        ]),
      ]),
    ).toContain(`    never,
    true,
    typeof import("../app/read/shipments/view.ts")`);
    expect(
      typesOf([projection("bounda", "personalDataForgotten", ["processingRestricted"])]),
    ).toContain(`    never,
    false,
    typeof import("../app/read/shipments/view.ts")`);
    expect(
      typesOf([
        projection("bounda", "personalDataRedacted", [
          "personalDataForgotten",
          "personalDataRedacted",
        ]),
      ]),
    ).toContain(`    never,
    true,
    typeof import("../app/read/shipments/view.ts")`);
    expect(
      typesOf([projection("bounda", "personalDataForgotten", ["personalDataRedacted"])]),
    ).toContain(`    never,
    false,
    typeof import("../app/read/shipments/view.ts")`);
    // Only the runtime's forgetting counts, whatever an aggregate names its events.
    expect(
      typesOf([projection("shipment", "personalDataForgotten", ["personalDataForgotten"])]),
    ).toContain(`    ShipmentEvents[keyof ShipmentEvents],
    false,
    typeof import("../app/read/shipments/view.ts")`);
    expect(typesOf([])).toContain(`    never,
    false,
    typeof import("../app/read/shipments/view.ts")`);
    const withoutReadModels = emitTypes({
      model: { ...model, readModels: [] },
      path: "/project/.bounda/types.ts",
    }).content;
    expect(withoutReadModels).not.toContain("core.ForgetsPersonalData");
    expect(
      emitTypes({
        model: { ...model, aggregates: [], readModels: [] },
        path: "/project/.bounda/types.ts",
      }).content,
    ).not.toContain("Expect");
  });
});

describe("emitTypes and emitRegister for the read models that project the forgetting", () => {
  const shipments = model.readModels[0] as ProjectModel["readModels"][number];
  const readModel = (name: string, eventKey: string, triggerKeys: readonly string[]) => ({
    ...shipments,
    name,
    projections: [
      {
        aggregate: "bounda",
        eventKey,
        on: null,
        triggerKeys,
        path: `/project/app/read/${name}/projections/bounda/${eventKey}.ts`,
        relativePath: `app/read/${name}/projections/bounda/${eventKey}.ts`,
      },
    ],
  });
  const forgetting = (readModels: ProjectModel["readModels"]): string | undefined =>
    emitTypes({ model: { ...model, readModels }, path: "/project/.bounda/types.ts" })
      .content.split("\n")
      .find((line) => line.startsWith("export type ForgettingReadModel "));

  it("names those handed PersonalDataForgotten, by the values of on the generator read, for the types to decide by", () => {
    expect(
      forgetting([
        readModel("shipments", "personalDataForgotten", ["personalDataForgotten"]),
        readModel("returns", "personalDataRedacted", ["personalDataRedacted"]),
        readModel("invoices", "personalDataRedacted", [
          "personalDataRedacted",
          "personalDataForgotten",
        ]),
        readModel("labels", "personalDataForgotten", ["processingRestricted"]),
      ]),
    ).toBe('export type ForgettingReadModel = "shipments" | "invoices";');
    expect(
      forgetting([readModel("returns", "personalDataRedacted", ["personalDataRedacted"])]),
    ).toBe("export type ForgettingReadModel = never;");
    expect(forgetting([])).toBe("export type ForgettingReadModel = never;");
  });

  it("registers them, beside the categories and the laws", () => {
    expect(emitRegister({ path: "/project/.bounda/register.d.ts" }).content).toContain(
      "    readonly forgettingReadModels: ForgettingReadModel;\n    readonly laws: DeclaredLaws;\n",
    );
  });
});

describe("emitTypes for an app without aggregates", () => {
  it("still declares the app's events, as an empty map", () => {
    const { content } = emitTypes({
      model: { ...model, aggregates: [], readModels: [] },
      path: "/project/.bounda/types.ts",
    });
    expect(content).toContain("export type Events = Record<never, never>;");
  });

  it("checks the columns of its read models, and the declaration of its categories", () => {
    const declaresExpect = "type Expect<Check extends true> = Check;";
    const readModelsOnly = emitTypes({
      model: { ...model, aggregates: [] },
      path: "/project/.bounda/types.ts",
    }).content;
    expect(readModelsOnly).toContain(declaresExpect);
    expect(readModelsOnly).toContain(
      'export type ShipmentsClassification = Expect<core.ClassifiesColumns<"shipments", typeof import("../app/read/shipments/view.ts")>>;',
    );
    expect(
      emitTypes({
        model: {
          ...model,
          aggregates: [],
          readModels: [],
          personalData: {
            path: "/project/bounda.personal-data.ts",
            relativePath: "bounda.personal-data.ts",
          },
        },
        path: "/project/.bounda/types.ts",
      }).content,
    ).toContain(declaresExpect);
  });
});

describe("emitTypes for the files at the project root", () => {
  const personalData = {
    path: "/project/bounda.personal-data.ts",
    relativePath: "bounda.personal-data.ts",
  };
  const audit = { path: "/project/bounda.audit.ts", relativePath: "bounda.audit.ts" };

  it("declares the contract each one imports, only when the project has it, and no +types for either", () => {
    const typesOf = (extra: Partial<ProjectModel>) =>
      emitTypes({ model: { ...model, ...extra }, path: "/project/.bounda/types.ts" }).content;
    const personalDataContract = [
      "export declare namespace PersonalData {",
      "  type Laws = core.PersonalDataLaws;",
      '  type Categories = core.PersonalDataCategoriesOf<typeof import("../bounda.personal-data.ts")>;',
      '  type AutomatedDecisions = core.AutomatedDecisionsOf<typeof import("../bounda.personal-data.ts")>;',
      "}",
    ].join("\n");
    const auditContract = [
      "export declare namespace Audit {",
      "  type OnPersonalDataAccess = core.OnPersonalDataAccess;",
      "  type OnHostRejection = core.OnHostRejection;",
      "}",
    ].join("\n");
    expect(typesOf({ personalData })).toContain(
      [
        'export type PersonalCategory = core.PersonalCategoriesOf<typeof import("../bounda.personal-data.ts")>;',
        'export type RetiredPersonalCategory = core.RetiredPersonalCategoriesOf<typeof import("../bounda.personal-data.ts")>;',
        'export type DeclaredLaws = core.PersonalDataLawsOf<typeof import("../bounda.personal-data.ts")>;',
        'export type PersonalDataDeclaration = Expect<core.DeclaresPersonalData<typeof import("../bounda.personal-data.ts")>>;',
        "",
        personalDataContract,
        "",
        "export type",
      ].join("\n"),
    );
    expect(typesOf({ personalData })).not.toContain("namespace Audit");
    expect(typesOf({ audit })).toContain(
      `export type PersonalCategory = never;\nexport type RetiredPersonalCategory = never;\nexport type DeclaredLaws = ["gdpr"];\n\n${auditContract}\n\nexport type`,
    );
    expect(typesOf({ personalData, audit })).toContain(
      `${personalDataContract}\n\n${auditContract}\n\nexport type`,
    );
    expect(typesOf({ audit })).not.toContain("namespace PersonalData");
    expect(typesOf({})).not.toMatch(/namespace (PersonalData|Audit)/);
    const generated = emitProject({ model: { ...model, personalData, audit } }).map((file) =>
      slashed(file.path),
    );
    expect(generated.filter((path) => !path.startsWith("/project/app/"))).toEqual([
      "/project/.bounda/registry.ts",
      "/project/.bounda/register.d.ts",
      "/project/.bounda/types.ts",
    ]);
  });
});

describe("emitTypes for an aggregate without modules", () => {
  it("declares its classification as an empty list of checks", () => {
    const { content } = emitTypes({
      model: {
        ...model,
        aggregates: [
          {
            name: "ledger",
            directory: "/project/app/domain/ledger",
            state: null,
            retired: [],
            events: [],
            ports: [],
            commands: [],
            policies: [],
            processes: [],
            retiredProcesses: [],
          },
        ],
        readModels: [],
      },
      path: "/project/.bounda/types.ts",
    });
    expect(content).toContain("export type LedgerClassification = [];\n");
  });
});

describe("emitTypes with ports", () => {
  it("types the aggregate's ports by their interface, requires a choice only where there are several implementations and lets a test pass a name or a double for any port", () => {
    const { content } = emitTypes({ model: withPorts, path: "/project/.bounda/types.ts" });
    expect(content).toContain(
      [
        "export type OrderPorts = {",
        '  readonly mailer: import("../app/domain/order/mailer.ts").Mailer;',
        '  readonly sms: import("../app/domain/order/sms.ts").Sms;',
        "};",
      ].join("\n"),
    );
    expect(content).toContain(
      [
        "export type PortsConfig = {",
        "  readonly order: {",
        '    readonly mailer: "in-memory" | "smtp";',
        '    readonly sms?: "fake";',
        "  };",
        "};",
      ].join("\n"),
    );
    expect(content).toContain(
      [
        "export type TestPorts = {",
        "  readonly order?: {",
        '    readonly mailer?: "in-memory" | "smtp" | OrderPorts["mailer"];',
        '    readonly sms?: "fake" | OrderPorts["sms"];',
        "  };",
        "};",
      ].join("\n"),
    );
    const single = emitTypes({
      model: {
        ...withPorts,
        aggregates: [
          {
            ...(withPorts.aggregates[0] as ProjectModel["aggregates"][number]),
            ports: [port("sms", "Sms", ["fake"])],
          },
        ],
      },
      path: "/project/.bounda/types.ts",
    });
    expect(single.content).toContain(
      [
        "export type PortsConfig = {",
        "  readonly order?: {",
        '    readonly sms?: "fake";',
        "  };",
        "};",
      ].join("\n"),
    );
  });
});

describe("emitProject with a read model's ports", () => {
  it("types, registers and configures them, and hands them to its queries' handlers only", () => {
    const shipments = model.readModels[0] as ProjectModel["readModels"][number];
    const rates = {
      key: "rates",
      sends: false,
      returns: false,
      typeName: "Rates",
      path: "/project/app/read/shipments/rates.ts",
      relativePath: "app/read/shipments/rates.ts",
      implementations: ["ecb", "fixed"].map((name) => ({
        name,
        path: `/project/app/read/shipments/infrastructure/rates/${name}.ts`,
        relativePath: `app/read/shipments/infrastructure/rates/${name}.ts`,
      })),
    };
    const files = emitProject({
      model: {
        ...model,
        readModels: [
          {
            ...shipments,
            ports: [rates],
            queries: [
              {
                key: "listShipments",
                typeName: "ListShipments",
                path: "/project/app/read/shipments/queries/list-shipments.ts",
                relativePath: "app/read/shipments/queries/list-shipments.ts",
              },
            ],
          },
        ],
      },
    });
    const contentOf = (suffix: string) =>
      files.find((file) => slashed(file.path).endsWith(suffix))?.content ?? "";
    const types = contentOf(".bounda/types.ts");
    expect(types).toContain(
      'export type ShipmentsPorts = {\n  readonly rates: import("../app/read/shipments/rates.ts").Rates;\n};',
    );
    expect(types).toContain('  readonly shipments: {\n    readonly rates: "ecb" | "fixed";\n  };');
    expect(types).toContain(
      '  readonly shipments?: {\n    readonly rates?: "ecb" | "fixed" | ShipmentsPorts["rates"];\n  };',
    );
    const registry = contentOf(".bounda/registry.ts");
    expect(registry).toContain(
      'import type { ImplementationModule, Registry } from "@bounda-dev/core";',
    );
    expect(registry).toContain("      ports: {\n        rates: {");
    expect(registry).toContain(
      "ecb: shipmentsRatesEcb satisfies ImplementationModule<shipmentsRates.Rates>,",
    );
    const query = contentOf("queries/+types/list-shipments.ts");
    expect(query).toContain(
      "    generated.Queries,\n    generated.ShipmentsPorts,\n    FieldTypes\n  >;",
    );
    expect(query).not.toMatch(/type RepositoryArgs = [^;]*Ports/s);
    expect(contentOf("projections/shipment/+types/created.ts")).not.toContain("Ports");
  });
});

describe("emitProject with ports", () => {
  it("gives every handler of the aggregate its ports, and implementations no +types", () => {
    const files = emitProject({ model: withPorts });
    const contentOf = (suffix: string) =>
      files.find((file) => slashed(file.path).endsWith(suffix))?.content ?? "";
    expect(contentOf("policies/+types/audit.ts")).toContain("generated.OrderPorts");
    expect(contentOf("policies/+types/notify-on-order-placed.ts")).toContain(
      "generated.OrderPorts",
    );
    expect(files.filter((file) => slashed(file.path).includes("/infrastructure/"))).toEqual([]);
  });
});

describe("emitProject with a port that sends personal data", () => {
  const withRecipient: ProjectModel = {
    ...model,
    aggregates: [
      {
        ...(model.aggregates[0] as ProjectModel["aggregates"][number]),
        ports: [port("mailer", "Mailer", ["memory", "smtp"], true), port("sms", "Sms", ["fake"])],
      },
      ...model.aggregates.slice(1),
    ],
  };

  it("imports its module for the run, lists it under recipients and checks it and each of its implementations in .bounda/types.ts", () => {
    const registry = emitRegistry({ model: withRecipient, path: "/project/.bounda/registry.ts" });
    expect(registry.content).toContain(
      'import * as orderMailer from "../app/domain/order/mailer.ts";',
    );
    expect(registry.content).toContain(
      'import type * as orderSms from "../app/domain/order/sms.ts";',
    );
    expect(registry.content).toContain("      recipients: { mailer: orderMailer },\n");
    expect(
      emitRegistry({ model: withPorts, path: "/project/.bounda/registry.ts" }).content,
    ).not.toContain("recipients");
    const types = emitTypes({
      model: { ...withRecipient, readModels: [] },
      path: "/project/.bounda/types.ts",
    });
    expect(types.content).toContain(
      [
        "export type OrderRecipients = [",
        '  Expect<core.NotifiesRecipient<"order.mailer", typeof import("../app/domain/order/mailer.ts"), import("../app/domain/order/mailer.ts").Mailer>>,',
        '  Expect<core.NamesRecipient<"order.mailer.memory", typeof import("../app/domain/order/infrastructure/mailer/memory.ts")>>,',
        '  Expect<core.NamesRecipient<"order.mailer.smtp", typeof import("../app/domain/order/infrastructure/mailer/smtp.ts")>>,',
        "];",
      ].join("\n"),
    );
    expect(types.content).toContain(
      [
        '    readonly mailer?: "memory" | "smtp" | OrderPorts["mailer"] | core.StandIns<"memory" | "smtp", OrderPorts["mailer"]>;',
        '    readonly sms?: "fake" | OrderPorts["sms"];',
      ].join("\n"),
    );
    expect(types.content).toContain("type Expect<Check extends true> = Check;");
    expect(
      emitTypes({ model: { ...withPorts, readModels: [] }, path: "/project/.bounda/types.ts" })
        .content,
    ).not.toContain("core.NotifiesRecipient");
    expect(
      emitTypes({
        model: {
          ...withPorts,
          readModels: [],
          personalData: {
            path: "/project/bounda.personal-data.ts",
            relativePath: "bounda.personal-data.ts",
          },
        },
        path: "/project/.bounda/types.ts",
      }).content,
    ).toContain("type Expect<Check extends true> = Check;");
  });

  it("types what it sends, every handler, which receives the port under its name, and the recipient its implementations declare", () => {
    const files = emitProject({ model: withRecipient });
    const contentOf = (suffix: string) =>
      files.find((file) => slashed(file.path).endsWith(suffix))?.content;
    expect(contentOf("order/+types/mailer.ts")).toBe(
      [
        ...OPT_OUT,
        'import type * as core from "@bounda-dev/core";',
        'import type * as generated from "../../../../.bounda/types.ts";',
        "",
        'type Ports = { readonly mailer: generated.OrderPorts["mailer"] };',
        "",
        "export declare namespace Port {",
        '  type ReturnsPersonalData = core.ReturnsPersonalData<generated.OrderPorts["mailer"]>;',
        "  type SendsPersonalData = core.SendsPersonalData;",
        "  type Recipient = core.AppRecipientDeclaration;",
        "  type OnPersonalDataForgottenArgs = core.RecipientForgottenArgs<Ports>;",
        "  type OnProcessingRestrictedArgs = core.RecipientRestrictedArgs<Ports>;",
        "  type OnProcessingRestrictionLiftAnnouncedArgs = core.RecipientLiftAnnouncedArgs<Ports>;",
        "  type OnProcessingRestrictionLiftedArgs = core.RecipientLiftedArgs<Ports>;",
        "  type OnPersonalDataRedactedArgs = core.RecipientRedactedArgs<Ports>;",
        "  type OnTenantForgottenArgs = core.RecipientTenantForgottenArgs<Ports>;",
        "}",
      ].join("\n"),
    );
    expect(contentOf("order/+types/sms.ts")).toBe(
      [
        ...OPT_OUT,
        'import type * as core from "@bounda-dev/core";',
        'import type * as generated from "../../../../.bounda/types.ts";',
        "",
        "export declare namespace Port {",
        '  type ReturnsPersonalData = core.ReturnsPersonalData<generated.OrderPorts["sms"]>;',
        "}",
      ].join("\n"),
    );
  });
});

describe("emitProject with a port that says what its calls return", () => {
  const withReturns: ProjectModel = {
    ...model,
    aggregates: [
      {
        ...(model.aggregates[0] as ProjectModel["aggregates"][number]),
        ports: [
          port("contacts", "Contacts", ["memory"], false, true),
          port("sms", "Sms", ["fake"]),
        ],
      },
      ...model.aggregates.slice(1),
    ],
  };

  it("imports its module for the run, lists it under returns and checks every port in .bounda/types.ts", () => {
    const registry = emitRegistry({ model: withReturns, path: "/project/.bounda/registry.ts" });
    expect(registry.content).toContain(
      'import * as orderContacts from "../app/domain/order/contacts.ts";',
    );
    expect(registry.content).toContain(
      'import type * as orderSms from "../app/domain/order/sms.ts";',
    );
    expect(registry.content).toContain("      returns: { contacts: orderContacts },\n");
    expect(
      emitRegistry({ model: withPorts, path: "/project/.bounda/registry.ts" }).content,
    ).not.toContain("returns:");
    expect(
      emitTypes({ model: { ...withReturns, readModels: [] }, path: "/project/.bounda/types.ts" })
        .content,
    ).toContain(
      [
        "export type OrderPortReturns = [",
        '  Expect<core.ClassifiesReturns<"order.contacts", typeof import("../app/domain/order/contacts.ts"), import("../app/domain/order/contacts.ts").Contacts>>,',
        '  Expect<core.ClassifiesReturns<"order.sms", typeof import("../app/domain/order/sms.ts"), import("../app/domain/order/sms.ts").Sms>>,',
        "];",
      ].join("\n"),
    );
    expect(
      emitTypes({ model: { ...model, readModels: [] }, path: "/project/.bounda/types.ts" }).content,
    ).not.toContain("PortReturns");
  });
});

describe("emitProject with renamed event types", () => {
  const shipment = model.aggregates[1] as ProjectModel["aggregates"][number];
  const created = shipment.events[0] as ProjectModel["aggregates"][number]["events"][number];
  const upcast = (event: string, chain: boolean, formerly: readonly string[]) => ({
    path: `/project/app/domain/shipment/${event}.upcast.ts`,
    relativePath: `app/domain/shipment/${event}.upcast.ts`,
    chain,
    formerly,
    merged: [],
  });
  const renamed: ProjectModel = {
    ...model,
    aggregates: [
      model.aggregates[0] as ProjectModel["aggregates"][number],
      {
        ...shipment,
        events: [{ ...created, upcasts: upcast("created", false, ["Registered"]) }],
        retired: [
          {
            key: "delayed",
            typeName: "Delayed",
            path: "/project/app/domain/shipment/delayed.ts",
            relativePath: "app/domain/shipment/delayed.ts",
            upcasts: upcast("delayed", false, ["Held"]),
          },
        ],
      },
      model.aggregates[2] as ProjectModel["aggregates"][number],
    ],
  };

  it("lists an upcast module that holds only formerly, a retired event's after the current ones, and checks no chain for it", () => {
    const files = emitProject({ model: renamed });
    const registry = files.find(
      (file) => slashed(file.path) === "/project/.bounda/registry.ts",
    )?.content;
    expect(registry).toContain(
      'import * as delayedUpcasts from "../app/domain/shipment/delayed.upcast.ts";',
    );
    expect(registry).toContain(
      [
        "    shipment: {",
        "      events: { created: shipmentCreated },",
        "      upcasts: { created: createdUpcasts, delayed: delayedUpcasts },",
        "      retired: { delayed },",
      ].join("\n"),
    );
    const types = files.find((file) =>
      slashed(file.path).endsWith("shipment/+types/created.ts"),
    )?.content;
    expect(types).toContain("type Upcasts = core.Upcasts<core.PayloadOf<Module>>;");
    expect(types).not.toContain("UpcastsCheck");
    expect(types).not.toContain("UpcastModule");
    expect(files.some((file) => slashed(file.path).endsWith("+types/delayed.ts"))).toBe(false);
  });

  it("types a policy and a projection with every event on names, a process handler named after a former name with the event it became", () => {
    const order = model.aggregates[0] as ProjectModel["aggregates"][number];
    const process = order.processes[0] as ProjectModel["aggregates"][number]["processes"][number];
    const shipments = model.readModels[0] as ProjectModel["readModels"][number];
    const files = emitProject({
      model: {
        ...model,
        aggregates: [
          {
            ...order,
            events: [
              {
                key: "orderPlaced",
                typeName: "OrderPlaced",
                path: "/project/app/domain/order/order-placed.ts",
                relativePath: "app/domain/order/order-placed.ts",
                upcasts: null,
              },
              {
                key: "orderPaid",
                typeName: "OrderPaid",
                path: "/project/app/domain/order/order-paid.ts",
                relativePath: "app/domain/order/order-paid.ts",
                upcasts: null,
              },
            ],
            policies: [
              {
                key: "settle",
                on: null,
                triggerKeys: ["orderPaid", "orderPlaced"],
                source: null,
                path: "/project/app/domain/order/policies/settle.ts",
                relativePath: "app/domain/order/policies/settle.ts",
              },
              {
                key: "notifyOnOrderShipped",
                on: null,
                triggerKeys: [],
                source: null,
                path: "/project/app/domain/order/policies/notify-on-order-shipped.ts",
                relativePath: "app/domain/order/policies/notify-on-order-shipped.ts",
              },
              {
                key: "boundaAudit",
                on: null,
                triggerKeys: ["personalDataForgotten", "processingRestricted"],
                source: "bounda",
                path: "/project/app/domain/order/policies/bounda/audit.ts",
                relativePath: "app/domain/order/policies/bounda/audit.ts",
              },
            ],
            processes: [
              {
                ...process,
                handlers: [
                  {
                    aggregate: "order",
                    eventKey: "orderCreated",
                    triggerKey: "orderPlaced",
                    path: "/project/app/domain/order/processes/follow-up/on-order-created.ts",
                    relativePath: "app/domain/order/processes/follow-up/on-order-created.ts",
                  },
                ],
              },
            ],
          },
          ...model.aggregates.slice(1),
        ],
        readModels: [
          {
            ...shipments,
            projections: [
              {
                aggregate: "order",
                eventKey: "settled",
                on: null,
                triggerKeys: ["orderPaid", "orderPlaced"],
                path: "/project/app/read/shipments/projections/order/settled.ts",
                relativePath: "app/read/shipments/projections/order/settled.ts",
              },
            ],
          },
        ],
      },
    });
    const ofFile = (suffix: string) =>
      files.find((file) => slashed(file.path).endsWith(suffix))?.content;
    const both =
      'core.StoredEventOf<generated.OrderEvents, "orderPaid"> | core.StoredEventOf<generated.OrderEvents, "orderPlaced">';
    expect(ofFile("policies/+types/settle.ts")).toContain(`core.PolicyHandlerArgs<\n    ${both},`);
    expect(ofFile("projections/order/+types/settled.ts")).toContain(
      `core.ProjectionArgs<\n    ${both},`,
    );
    // One whose name gives no event, which boot refuses, is typed with every event meanwhile.
    expect(ofFile("policies/+types/notify-on-order-shipped.ts")).toContain(
      "core.PolicyHandlerArgs<\n    core.StoredEventOf<generated.OrderEvents, keyof generated.OrderEvents>,",
    );
    expect(ofFile("policies/bounda/+types/audit.ts")).toContain(
      "core.PolicyHandlerArgs<\n    core.PersonalDataForgottenEvent | core.ProcessingRestrictedEvent,",
    );
    expect(ofFile("follow-up/+types/on-order-created.ts")).toContain(
      'core.ProcessHandlerArgs<\n    core.StoredEventOf<generated.OrderEvents, "orderPlaced">,',
    );
    const registry = ofFile("/.bounda/registry.ts");
    expect(registry).toContain("handlers: { order: { orderCreated: followUpOnOrderCreated } },");
    expect(registry).toContain("projections: { order: { settled: shipmentsOnOrderSettled } },");
    expect(ofFile("/.bounda/types.ts")).toContain(
      [
        '    "shipments",',
        '    | typeof import("../app/domain/order/order-placed.ts")',
        '    | typeof import("../app/domain/order/order-paid.ts"),',
      ].join("\n"),
    );
  });
});

describe("emitProject without a file-name trigger", () => {
  it("types a projection by the aggregate of its folder, though another has an event of that name", () => {
    const shipments = model.readModels[0] as ProjectModel["readModels"][number];
    const files = emitProject({
      model: {
        ...model,
        readModels: [
          {
            ...shipments,
            projections: [
              ...shipments.projections,
              {
                aggregate: "ticket",
                eventKey: "created",
                on: null,
                triggerKeys: ["created"],
                path: "/project/app/read/shipments/projections/ticket/created.ts",
                relativePath: "app/read/shipments/projections/ticket/created.ts",
              },
            ],
          },
        ],
      },
    });
    const ticket = files.find((file) =>
      slashed(file.path).endsWith("projections/ticket/+types/created.ts"),
    );
    expect(ticket?.content).toContain('core.StoredEventOf<generated.TicketEvents, "created">');
  });

  it("types a projection and a policy of the runtime's events by core's own types", () => {
    const shipments = model.readModels[0] as ProjectModel["readModels"][number];
    const order = model.aggregates[0] as ProjectModel["aggregates"][number];
    const files = emitProject({
      model: {
        ...model,
        aggregates: [
          {
            ...order,
            policies: [
              {
                key: "boundaAuditOnPersonalDataForgotten",
                on: null,
                triggerKeys: ["personalDataForgotten"],
                source: "bounda",
                path: "/project/app/domain/order/policies/bounda/audit-on-personal-data-forgotten.ts",
                relativePath:
                  "app/domain/order/policies/bounda/audit-on-personal-data-forgotten.ts",
              },
              {
                key: "boundaAudit",
                on: null,
                triggerKeys: [],
                source: "bounda",
                path: "/project/app/domain/order/policies/bounda/audit.ts",
                relativePath: "app/domain/order/policies/bounda/audit.ts",
              },
            ],
          },
          ...model.aggregates.slice(1),
        ],
        readModels: [
          {
            ...shipments,
            projections: [
              {
                aggregate: "bounda",
                eventKey: "personalDataForgotten",
                on: null,
                triggerKeys: ["personalDataForgotten"],
                path: "/project/app/read/shipments/projections/bounda/personal-data-forgotten.ts",
                relativePath: "app/read/shipments/projections/bounda/personal-data-forgotten.ts",
              },
            ],
          },
        ],
      },
    });
    const ofFile = (suffix: string) =>
      files.find((file) => slashed(file.path).endsWith(suffix))?.content;
    expect(ofFile("projections/bounda/+types/personal-data-forgotten.ts")).toContain(
      "core.ProjectionArgs<\n    core.PersonalDataForgottenEvent,",
    );
    expect(ofFile("policies/bounda/+types/audit-on-personal-data-forgotten.ts")).toContain(
      "core.PolicyHandlerArgs<\n    core.PersonalDataForgottenEvent,",
    );
    expect(ofFile("policies/bounda/+types/audit.ts")).toContain(
      "core.PolicyHandlerArgs<\n    core.PersonalDataForgottenEvent | core.PersonalDataRedactedEvent | core.ProcessingRestrictedEvent | core.ProcessingRestrictionLiftAnnouncedEvent | core.ProcessingRestrictionLiftedEvent,",
    );
    expect(ofFile("domain/shipment/+types/created.ts")).toContain(
      "type PayloadArgs = core.EventPayloadArgs;",
    );
  });

  it("types a policy without -on- over every event of its aggregate", () => {
    const files = emitProject({ model });
    const policy = files.find((file) => slashed(file.path).endsWith("policies/+types/audit.ts"));
    expect(policy?.content).toContain(
      "core.StoredEventOf<generated.OrderEvents, keyof generated.OrderEvents>",
    );
    const order = model.aggregates[0] as ProjectModel["aggregates"][number];
    const misnamed = emitProject({
      model: {
        ...model,
        aggregates: [
          {
            ...order,
            policies: [
              {
                ...(order.policies[0] as ProjectModel["aggregates"][number]["policies"][number]),
                key: "notifyOnOrderShipped",
                on: null,
                triggerKeys: [],
                path: "/project/app/domain/order/policies/notify-on-order-shipped.ts",
                relativePath: "app/domain/order/policies/notify-on-order-shipped.ts",
              },
            ],
          },
          ...model.aggregates.slice(1),
        ],
      },
    }).find((file) => slashed(file.path).endsWith("policies/+types/notify-on-order-shipped.ts"));
    expect(misnamed?.content).toContain(
      "core.StoredEventOf<generated.OrderEvents, keyof generated.OrderEvents>",
    );
    const projection = files.find((file) =>
      slashed(file.path).endsWith("projections/shipment/+types/created.ts"),
    );
    expect(projection?.content).toContain(
      'core.StoredEventOf<generated.ShipmentEvents, "created">',
    );
  });
});

describe("importPath", () => {
  it("builds relative specifiers with the extension kept", () => {
    expect(importPath({ from: "/p/.bounda/registry.ts", to: "/p/app/domain/order/state.ts" })).toBe(
      "../app/domain/order/state.ts",
    );
    expect(importPath({ from: "/p/app/+types/x.ts", to: "/p/app/x.ts" })).toBe("../x.ts");
    expect(importPath({ from: "/p/a.ts", to: "/p/b.ts" })).toBe("./b.ts");
  });

  it("prefixes a target inside a dot directory with ./", () => {
    expect(importPath({ from: "/p/a.ts", to: "/p/.bounda/registry.ts" })).toBe(
      "./.bounda/registry.ts",
    );
    expect(importPath({ from: "/p/a.ts", to: "/p/..b/c.ts" })).toBe("./..b/c.ts");
  });
});
