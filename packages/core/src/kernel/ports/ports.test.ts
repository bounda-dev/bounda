import { describe, expect, it, vi } from "vitest";
import { createFixedClock } from "../../contracts/clock.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import { silentLogger } from "../../contracts/logger.ts";
import type { CreateArgs, PortModules } from "../../modules/port.ts";
import type { Registry } from "../../modules/registry.ts";
import { DEFAULT_TENANT } from "../personal-data/tenant-keys.ts";
import { createRecordingLogger } from "../test-support.ts";
import { createPorts } from "./ports.ts";

const aggregate = (ports: PortModules): Registry["aggregates"][string] => ({
  events: {},
  commands: {},
  policies: {},
  processes: {},
  ports,
  literals: {},
});

const registryOf = (aggregates: Registry["aggregates"]): Registry => ({
  aggregates,
  readModels: {},
});

const clock = createFixedClock();

const build = (registry: Registry, config: Readonly<Record<string, Record<string, string>>> = {}) =>
  createPorts({
    registry,
    config,
    env: { MAILER_FROM: "shop" },
    tenant: DEFAULT_TENANT,
    logger: silentLogger,
    clock,
  });

/**
 * A port with one implementation, built by `create`, that writes to `closed` when it is closed.
 */
const closing = (name: string, closed: string[], fails = false) => ({
  live: {
    create: () => ({
      name,
      [Symbol.asyncDispose]: async () => {
        closed.push(name);
        if (fails) throw new Error(`${name} is stuck`);
      },
    }),
  },
});

describe("createPorts", () => {
  it("hands out a default export as it is and what create returns otherwise", async () => {
    const fake = { reserve: () => "fake" };
    let received: CreateArgs | undefined;
    const { byAggregate } = await build(
      registryOf({
        order: aggregate({
          inventory: { fake: { default: fake } },
          mailer: {
            smtp: {
              create: async (args) => {
                received = args;
                return { from: String(Reflect.get(args.env, "MAILER_FROM")) };
              },
            },
          },
        }),
        customer: aggregate({}),
      }),
    );
    expect(byAggregate).toEqual({
      order: { inventory: fake, mailer: { from: "shop" } },
      customer: {},
    });
    expect(byAggregate.order?.inventory).toBe(fake);
    expect(received).toEqual({
      env: { MAILER_FROM: "shop" },
      tenant: DEFAULT_TENANT,
      logger: silentLogger,
      clock,
    });
  });

  it("gives create the name of the store as tenant when the app serves one", async () => {
    const received: CreateArgs[] = [];
    const create = (args: CreateArgs) => void received.push(args);
    await createPorts({
      registry: registryOf({ order: aggregate({ mailer: { smtp: { create } } }) }),
      config: {},
      env: {},
      tenant: "acme",
      logger: silentLogger,
      clock,
    });
    expect(received).toEqual([{ env: {}, tenant: "acme", logger: silentLogger, clock }]);
  });

  it("calls create once per call, whichever handlers will use the port", async () => {
    const create = vi.fn(() => ({ send: () => {} }));
    const registry = registryOf({ order: aggregate({ mailer: { smtp: { create } } }) });
    const first = await build(registry);
    const second = await build(registry);
    expect(create).toHaveBeenCalledTimes(2);
    expect(first.byAggregate.order?.mailer).not.toBe(second.byAggregate.order?.mailer);
  });

  it("only builds the implementation the configuration chose, and names it", async () => {
    const chosen = vi.fn(() => "smtp");
    const other = vi.fn(() => "memory");
    const { byAggregate, chosen: names } = await build(
      registryOf({
        order: aggregate({
          mailer: { smtp: { create: chosen }, memory: { create: other } },
          clock: { system: { default: () => 0 } },
        }),
      }),
      { order: { mailer: "smtp" } },
    );
    expect(byAggregate.order?.mailer).toBe("smtp");
    expect(names).toEqual({ "order.clock": "system", "order.mailer": "smtp" });
    expect(other).not.toHaveBeenCalled();
  });

  it("closes what create built in reverse order, and never a default export", async () => {
    const closed: string[] = [];
    const shared = { [Symbol.asyncDispose]: async () => void closed.push("default") };
    const { dispose } = await build(
      registryOf({
        order: aggregate({
          inventory: closing("inventory", closed),
          notifier: { memory: { default: shared } },
          plain: { only: { create: () => ({}) } },
        }),
        customer: aggregate({ mailer: closing("mailer", closed) }),
      }),
    );
    await dispose();
    expect(closed).toEqual(["mailer", "inventory"]);
  });

  it("closes an invocable port too", async () => {
    const closed: string[] = [];
    const notify = Object.assign(() => {}, {
      [Symbol.asyncDispose]: async () => void closed.push("notify"),
    });
    const { dispose } = await build(
      registryOf({ order: aggregate({ notifier: { smtp: { create: () => notify } } }) }),
    );
    await dispose();
    expect(closed).toEqual(["notify"]);
  });

  it("leaves alone what create built without a Symbol.asyncDispose function", async () => {
    const { logger, entries } = createRecordingLogger();
    const { byAggregate, dispose } = await createPorts({
      registry: registryOf({
        order: aggregate({
          plain: { only: { create: () => ({ send: () => {} }) } },
          flagged: { only: { create: () => ({ [Symbol.asyncDispose]: "not a function" }) } },
          empty: { only: { create: () => null } },
          count: { only: { create: () => 0 } },
        }),
      }),
      config: {},
      env: {},
      tenant: DEFAULT_TENANT,
      logger,
      clock,
    });
    expect(byAggregate.order).toMatchObject({ empty: null, count: 0 });
    await dispose();
    expect(entries.filter((entry) => entry.level === "error")).toEqual([]);
  });

  it("logs a close that fails and closes the rest", async () => {
    const closed: string[] = [];
    const { logger, entries } = createRecordingLogger();
    const { dispose } = await createPorts({
      registry: registryOf({
        order: aggregate({
          inventory: closing("inventory", closed),
          mailer: closing("mailer", closed, true),
        }),
      }),
      config: {},
      env: {},
      tenant: DEFAULT_TENANT,
      logger,
      clock,
    });
    await expect(dispose()).resolves.toBeUndefined();
    expect(closed).toEqual(["mailer", "inventory"]);
    expect(entries.filter((entry) => entry.level === "error")).toEqual([
      expect.objectContaining({
        message: "implementation could not be closed",
        fields: expect.objectContaining({
          module: "order",
          port: "mailer",
          errorMessage: "mailer is stuck",
        }),
      }),
    ]);
  });

  it("closes what it built when a later create fails, and throws that error", async () => {
    const closed: string[] = [];
    const failure = new Error("no secret");
    await expect(
      build(
        registryOf({
          order: aggregate({
            inventory: closing("inventory", closed),
            mailer: {
              smtp: {
                create: () => {
                  throw failure;
                },
              },
            },
          }),
        }),
      ),
    ).rejects.toBe(failure);
    expect(closed).toEqual(["inventory"]);
  });

  it("checks the whole configuration before building anything", async () => {
    const create = vi.fn(() => ({}));
    await expect(
      build(
        registryOf({
          order: aggregate({ mailer: { smtp: { create } } }),
          customer: aggregate({ crm: { a: { default: {} }, b: { default: {} } } }),
        }),
      ),
    ).rejects.toThrow('Aggregate "customer", port "crm": choose an implementation');
    expect(create).not.toHaveBeenCalled();
  });

  it("rejects configuration for a module that does not exist", async () => {
    const registry = registryOf({ order: aggregate({}) });
    await expect(build(registry, { shipping: { carrier: "ups" } })).rejects.toThrow(
      new ConfigurationError(
        'ports.shipping: there is no aggregate or read model "shipping" whose ports to choose',
      ),
    );
    await expect(build(registry, { constructor: {} })).rejects.toThrow(
      'there is no aggregate or read model "constructor"',
    );
  });

  it("builds a read model's ports apart from an aggregate's, names it in its errors and closes what it built", async () => {
    const closed: string[] = [];
    const registry: Registry = {
      aggregates: { order: aggregate({ mailer: closing("mailer", closed) }) },
      readModels: {
        orderSummary: {
          view: { fields: () => ({}) },
          projections: {},
          queries: {},
          ports: { rates: { fixed: { default: async () => 1 } }, index: closing("index", closed) },
          literals: {},
        },
      },
    };
    const { byAggregate, byReadModel, dispose } = await build(registry);
    expect(Object.keys(byAggregate)).toEqual(["order"]);
    expect(Object.keys(byReadModel.orderSummary ?? {})).toEqual(["rates", "index"]);
    await dispose();
    expect(closed).toEqual(["index", "mailer"]);
    await expect(
      build(
        {
          ...registry,
          readModels: {
            orderSummary: {
              view: { fields: () => ({}) },
              projections: {},
              queries: {},
              ports: {
                rates: { fixed: { default: async () => 1 }, live: { default: async () => 2 } },
              },
              literals: {},
            },
          },
        },
        {},
      ),
    ).rejects.toThrow(
      'Read model "orderSummary", port "rates": choose an implementation with ports.orderSummary.rates.',
    );
  });

  describe("implementation", () => {
    const address = (implementation: string, port = "customer.mailer") => ({
      port,
      implementation,
    });

    // A mailer sent through one provider, the other built by a `create` that counts its calls.
    const mailers = (
      other: () => unknown,
      closed: string[] = [],
    ): Parameters<typeof registryOf>[0] => ({
      customer: aggregate({
        mailer: {
          brevo: closing("brevo", closed).live,
          mailchimp: { create: async () => other() },
          memory: { default: "in memory" },
        },
      }),
    });

    it("is the one built already for the one chosen, and one built once, when first asked for, for another", async () => {
      const other = vi.fn(() => ({ name: "mailchimp" }));
      const ports = await build(registryOf(mailers(other)), { customer: { mailer: "brevo" } });
      expect(await ports.implementation(address("brevo"))).toBe(ports.byAggregate.customer?.mailer);
      expect(await ports.implementation(address("memory"))).toBe("in memory");
      expect(other).not.toHaveBeenCalled();
      const [first, second] = await Promise.all([
        ports.implementation(address("mailchimp")),
        ports.implementation(address("mailchimp")),
      ]);
      expect(first).toEqual({ name: "mailchimp" });
      expect(second).toBe(first);
      expect(other).toHaveBeenCalledTimes(1);
    });

    it("builds again what failed to be built, when asked again", async () => {
      let down = true;
      const other = vi.fn(() => {
        if (down) throw new Error("no credentials");
        return "mailchimp";
      });
      const ports = await build(registryOf(mailers(other)), { customer: { mailer: "brevo" } });
      await expect(ports.implementation(address("mailchimp"))).rejects.toThrow("no credentials");
      down = false;
      expect(await ports.implementation(address("mailchimp"))).toBe("mailchimp");
      expect(await ports.implementation(address("mailchimp"))).toBe("mailchimp");
      expect(other).toHaveBeenCalledTimes(2);
    });

    it("closes what was built so with the rest, once, and at once what is built after", async () => {
      const closed: string[] = [];
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let slow = false;
      const registry = registryOf({
        customer: aggregate({
          mailer: {
            ...{ brevo: closing("brevo", closed).live },
            mailchimp: closing("mailchimp", closed).live,
            sendgrid: {
              create: async () => {
                slow = true;
                await gate;
                return closing("sendgrid", closed).live.create();
              },
            },
          },
        }),
      });
      const ports = await build(registry, { customer: { mailer: "brevo" } });
      await ports.implementation(address("mailchimp"));
      const late = ports.implementation(address("sendgrid"));
      await vi.waitFor(() => expect(slow).toBe(true));
      await ports.dispose();
      expect(closed).toEqual(["mailchimp", "brevo"]);
      release();
      await late;
      expect(closed).toEqual(["mailchimp", "brevo", "sendgrid"]);
      await ports.dispose();
      expect(closed).toHaveLength(3);
    });

    it("builds a read model's, and refuses one the port does not have", async () => {
      const ports = await createPorts({
        registry: {
          aggregates: {},
          readModels: {
            customers: {
              ports: { ads: { google: { default: "google" }, meta: { default: "meta" } } },
            },
          },
        } as unknown as Registry,
        config: { customers: { ads: "google" } },
        env: {},
        tenant: DEFAULT_TENANT,
        logger: silentLogger,
        clock,
      });
      expect(await ports.implementation(address("google", "customers.ads"))).toBe("google");
      expect(await ports.implementation(address("meta", "customers.ads"))).toBe("meta");
      for (const port of ["customers.ads", "customers.gone", "order.ads"]) {
        await expect(ports.implementation(address("tiktok", port))).rejects.toThrow(
          new ConfigurationError(`Port ${port} has no implementation "tiktok"`),
        );
      }
    });
  });
});
