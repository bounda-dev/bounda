import { beforeEach, describe, expect, it } from "vitest";
import { testMetadata } from "../../adapter/testing/fixtures.ts";
import { resolveConfig } from "../../config/schema.ts";
import { createFixedClock, type FixedClock } from "../../contracts/clock.ts";
import { ConfigurationError, SchemaAheadError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { memory } from "../../memory/index.ts";
import type { PersonalDataAccess } from "../../modules/audit.ts";
import type { NotifiedRecipient } from "../../modules/recipient.ts";
import type { AppStorage } from "../events/app-event-store.ts";
import { gdpr } from "../laws/gdpr.ts";
import type { RecordAccess } from "../personal-data/access.ts";
import { deriveDeadLetterId, deriveIdempotencyKey } from "../shared/idempotency-key.ts";
import { ignoredRetries } from "../shared/pending-retries.ts";
import { tracer } from "../telemetry.ts";
import { installFakeTelemetry } from "../telemetry-fake.ts";
import { createRecordingLogger, withPersonalKeys } from "../test-support.ts";
import type { RecipientRuntime, RecipientsRuntime } from "./build.ts";
import {
  checkCatchUpsNamed,
  createRecipientCatchUp,
  createRecipientDelivery,
  createRecipientNotices,
  createRecipientSubscriber,
  noticesOf,
  presumedNotice,
  type RecipientDelivery,
} from "./notices.ts";

interface Told {
  readonly port: string;
  readonly args: Readonly<Record<string, unknown>>;
}

let told: Told[];
let failing: Set<string>;

const recipient = (
  port: string,
  categories: readonly string[],
  formerly: readonly string[] = [],
) => {
  const [owner = "", name = ""] = port.split(".");
  const handler = (args: Readonly<Record<string, unknown>>) => {
    if (failing.has(port)) throw new Error(`${port} is down`);
    told.push({ port, args });
  };
  return {
    port,
    owner,
    name,
    recipient: "Mailchimp",
    kind: "processor",
    country: "US",
    safeguard: "standard-contractual-clauses",
    categories,
    formerly,
    handlers: {
      onPersonalDataForgotten: handler,
      onProcessingRestricted: handler,
      onProcessingRestrictionLiftAnnounced: handler,
      onProcessingRestrictionLifted: handler,
      onPersonalDataRedacted: handler,
      onTenantForgotten: handler,
    },
    implementations: new Map([["mailchimp", null]]),
    formerImplementations: new Map(),
    implementation: async () => `${name} port`,
  } as unknown as RecipientRuntime;
};

const presuming = ({ port, categories }: RecipientRuntime) => ({
  port,
  implementation: "mailchimp",
  categories,
});

const MAILER = recipient("customer.mailer", ["contact", "profile"], ["customer.newsletter"]);
const CRM = recipient("customer.crm", ["invoices"]);

const runtime: RecipientsRuntime = {
  all: [MAILER, CRM],
  byPort: { "customer.mailer": MAILER, "customer.newsletter": MAILER, "customer.crm": CRM },
  byOwner: { customer: { mailer: MAILER, crm: CRM } },
};

const notice = (port: string, overrides: Partial<NotifiedRecipient> = {}): NotifiedRecipient => ({
  port,
  implementation: "mailchimp",
  categories: ["contact"],
  retained: [],
  presumed: false,
  ...overrides,
});

let storage: AppStorage;
let clock: FixedClock;
let accesses: PersonalDataAccess[];

const recordAccess: RecordAccess = async (args) => {
  accesses.push({ ...args, persons: [...args.persons] } as unknown as PersonalDataAccess);
};

const config = resolveConfig(
  {
    storage: memory(),
    runtime: { policies: { retry: { strategy: "none" } } },
  },
  [gdpr],
  null,
);

// Appends one event of the runtime's to the person's stream, and answers it as stored.
const append = async (
  type: string,
  payload: Readonly<Record<string, unknown>>,
  person = "c-1",
  aggregateType = "bounda",
): Promise<StoredEvent> =>
  storage.transact(async (transaction) => {
    const { version } = await transaction.eventStore.load({ aggregateType, aggregateId: person });
    const { events } = await transaction.eventStore.append({
      aggregateType,
      aggregateId: person,
      expectedVersion: version,
      events: [
        {
          id: `${type}-${person}-${version + 1}`,
          aggregateType,
          aggregateId: person,
          version: version + 1,
          type,
          payload: { personId: person, ...payload },
          timestamp: clock.now().toISOString(),
          metadata: testMetadata,
          person,
        },
      ],
    });
    return events[0] as StoredEvent;
  });

const notices = () =>
  createRecipientNotices({
    tracer,
    recipients: runtime,
    aggregates: { byName: {}, commandLineage: new Map() },
    storage,
    config,
    clock,
    recordAccess,
  });

const unit = () => ({}) as never;

const span = {} as never;

beforeEach(async () => {
  told = [];
  failing = new Set();
  accesses = [];
  clock = createFixedClock(new Date("2026-03-01T00:00:00.000Z"));
  storage = withPersonalKeys(await memory().createStorage(), clock);
});

describe("noticesOf", () => {
  it("reads whom an event of the runtime's tells, and nobody for any other event", async () => {
    const recipients = [notice("customer.mailer")];
    expect(noticesOf(await append("ProcessingRestricted", { recipients }))).toEqual(recipients);
    expect(noticesOf(await append("ProcessingRestricted", {}))).toEqual([]);
    expect(noticesOf(await append("Note", { recipients }))).toEqual([]);
    expect(
      noticesOf(await append("ProcessingRestricted", { recipients }, "c-1", "customer")),
    ).toEqual([]);
  });
});

describe("presumedNotice", () => {
  it("tells a recipient declared late of what the event touches that it declares, kept categories alone included", async () => {
    expect(
      presumedNotice(
        presuming(MAILER),
        await append("PersonalDataForgotten", {
          categories: ["profile", "invoices"],
          expired: ["contact"],
          retained: [],
        }),
      ),
    ).toEqual({
      port: "customer.mailer",
      implementation: "mailchimp",
      categories: ["contact", "profile"],
      retained: [],
      presumed: true,
    });
    expect(
      presumedNotice(
        presuming(CRM),
        await append("PersonalDataForgotten", {
          categories: [],
          expired: [],
          retained: ["invoices"],
        }),
      ),
    ).toEqual({
      port: "customer.crm",
      implementation: "mailchimp",
      categories: [],
      retained: ["invoices"],
      presumed: true,
    });
    expect(
      presumedNotice(
        presuming(CRM),
        await append("ProcessingRestricted", { categories: ["contact"] }),
      ),
    ).toBeUndefined();
    expect(
      presumedNotice(presuming(CRM), await append("Note", { categories: null })),
    ).toBeUndefined();
  });
});

describe("createRecipientNotices", () => {
  it("hands the handler the event, what concerns its recipient, a key of its own and the port, and records it", async () => {
    const event = await append("PersonalDataForgotten", {
      whole: true,
      recipients: [notice("customer.mailer", { retained: ["invoices"], presumed: true })],
    });
    await notices().run({
      recipient: "customer.mailer.mailchimp",
      event,
      attempt: 1,
      actor: "ops-1",
      within: unit(),
    });
    expect(told).toEqual([
      {
        port: "customer.mailer",
        args: {
          event,
          categories: ["contact"],
          retained: ["invoices"],
          presumed: true,
          idempotencyKey: deriveIdempotencyKey({
            kind: "recipient",
            handler: "customer.mailer.mailchimp",
            subject: event.id,
            retryId: undefined,
          }),
          signal: expect.any(AbortSignal),
          mailer: "mailer port",
        },
      },
    ]);
    expect(accesses).toEqual([
      {
        operation: "recipientNotice",
        detail: {
          recipient: "customer.mailer.mailchimp",
          event: "PersonalDataForgotten",
          eventId: event.id,
          categories: ["contact", "invoices"],
          superseded: false,
        },
        actor: "ops-1",
        // Names no one: the event id ties it to the person, as the store holds it.
        persons: [],
        personCount: 1,
        outcome: "ok",
      },
    ]);
  });

  it("gives a retry another key, and an event other than a forgetting no retained categories", async () => {
    const event = await append("ProcessingRestricted", {
      recipients: [notice("customer.mailer")],
    });
    await notices().run({
      recipient: "customer.mailer.mailchimp",
      event,
      attempt: 2,
      retryId: "r-1",
      within: unit(),
    });
    expect(told[0]?.args).not.toHaveProperty("retained");
    expect(told[0]?.args.idempotencyKey).toBe(
      deriveIdempotencyKey({
        kind: "recipient",
        handler: "customer.mailer.mailchimp",
        subject: event.id,
        retryId: "r-1",
      }),
    );
    expect(accesses[0]?.actor).toBe("user-1");
  });

  it("tells what it is given, else what the event names, else what a recipient declared late is presumed to hold", async () => {
    const event = await append("PersonalDataRedacted", {
      categories: ["profile"],
      recipients: [notice("customer.newsletter", { categories: ["contact"] })],
    });
    await notices().run({
      recipient: "customer.mailer.mailchimp",
      event,
      attempt: 1,
      told: notice("customer.mailer", { categories: ["profile"], presumed: true }),
      within: unit(),
    });
    await notices().run({
      recipient: "customer.newsletter.mailchimp",
      event,
      attempt: 1,
      within: unit(),
    });
    await notices().run({
      recipient: "customer.mailer.mailchimp",
      event,
      attempt: 1,
      within: unit(),
    });
    await notices().run({ recipient: "customer.crm.mailchimp", event, attempt: 1, within: unit() });
    expect(told.map(({ args }) => [args.categories, args.presumed])).toEqual([
      [["profile"], true],
      [["contact"], false],
      [["profile"], true],
    ]);
  });

  it("hands a redaction written before a rename or of an event stored in an older shape the events it names under their current names, in the shape the code reads", async () => {
    const redacted = [
      {
        id: "e-1",
        aggregateType: "customer",
        aggregateId: "c-1",
        type: "CustomerSignedUp",
        fields: ["email"],
      },
      {
        id: "e-2",
        aggregateType: "customer",
        aggregateId: "c-1",
        type: "CustomerNoted",
        fields: ["note"],
      },
      {
        id: "e-3",
        aggregateType: "customer",
        aggregateId: "c-1",
        type: "CustomerNoted",
        fields: ["note"],
        schemaVersion: 1,
        current: { schemaVersion: 2, fields: ["remark"] },
      },
    ];
    const event = await append("PersonalDataRedacted", {
      events: redacted,
      categories: ["contact"],
      recipients: [notice("customer.mailer")],
    });
    const lineage = new Map([
      [
        "CustomerSignedUp",
        { type: "CustomerRegistered", retired: false, identity: "CustomerSignedUp", merged: false },
      ],
      [
        "CustomerRegistered",
        { type: "CustomerRegistered", retired: false, identity: "CustomerSignedUp", merged: false },
      ],
    ]);
    await createRecipientNotices({
      tracer,
      recipients: runtime,
      aggregates: {
        byName: { customer: { lineage, eventsByType: { CustomerNoted: { schemaVersion: 2 } } } },
      } as never,
      storage,
      config,
      clock,
      recordAccess,
    }).run({ recipient: "customer.mailer.mailchimp", event, attempt: 1, within: unit() });
    const handed = told[0]?.args.event as StoredEvent;
    const { current: _current, ...older } = redacted[2] ?? {};
    expect((handed.payload as { events: unknown }).events).toEqual([
      { ...redacted[0], type: "CustomerRegistered" },
      redacted[1],
      { ...older, fields: ["remark"], schemaVersion: 2 },
    ]);
    expect({ ...handed, payload: undefined }).toEqual({ ...event, payload: undefined });
  });

  it("tells a port presumed, for an event that names it not, what its stored declaration names, or its successor's once the two joined, else what the code declares", async () => {
    const event = await append("PersonalDataRedacted", { categories: ["invoices", "profile"] });
    const run = (port: string) =>
      notices().run({ recipient: `${port}.mailchimp`, event, attempt: 1, within: unit() });
    await run("customer.mailer");
    await storage.recipients.declare(
      [
        { port: "customer.newsletter", implementation: "mailchimp", categories: ["invoices"] },
        { port: "customer.mailer", implementation: "mailchimp", categories: ["contact"] },
        // Read before the mailer: a letter is told what its own port's declaration names.
        { port: "customer.crm", implementation: "mailchimp", categories: ["profile"] },
      ],
      0,
      "t",
    );
    await run("customer.newsletter");
    await run("customer.mailer");
    await storage.recipients.rename({
      from: { port: "customer.newsletter" },
      to: { port: "customer.mailer" },
    });
    await run("customer.newsletter");
    // The mailer's own declaration names neither category the redaction touches.
    expect(told.map(({ args }) => [args.categories, args.presumed])).toEqual([
      [["profile"], true],
      [["invoices"], true],
      [["invoices"], true],
    ]);
  });

  it("does nothing for an event no recipient is told of, and refuses a port the app no longer declares", async () => {
    const note = await append("Note", { recipients: [notice("customer.mailer")] });
    await notices().run({
      recipient: "customer.mailer.mailchimp",
      event: note,
      attempt: 1,
      within: unit(),
    });
    expect(told).toEqual([]);
    const event = await append("ProcessingRestricted", { recipients: [notice("order.sms")] });
    await expect(
      notices().run({ recipient: "order.sms.mailchimp", event, attempt: 1, within: unit() }),
    ).rejects.toEqual(
      new ConfigurationError(
        `Port order.sms is not declared any more, so the recipient of its implementation "mailchimp" cannot be told of ProcessingRestricted ${event.id}: declare it again, or name it in sendsPersonalData.formerly of the port that took over, and retry this letter, or tell the recipient by hand and discard it`,
      ),
    );
    const presumed = await append("ProcessingRestricted", {});
    await expect(
      notices().run({
        recipient: "order.sms.mailchimp",
        event: presumed,
        attempt: 1,
        within: unit(),
      }),
    ).resolves.toBeUndefined();
  });

  it("hands the handler the implementation that sent the data, by the name it has now, and refuses one the app has no more", async () => {
    const built: string[] = [];
    const mailer: RecipientRuntime = {
      ...MAILER,
      implementations: new Map([
        ["brevo", null],
        ["mailchimp-us", null],
      ]),
      formerImplementations: new Map([["mailchimp", "mailchimp-us"]]),
      implementation: async (name) => {
        built.push(name);
        return `${name} port`;
      },
    };
    const recipients: RecipientsRuntime = {
      ...runtime,
      byPort: { ...runtime.byPort, "customer.mailer": mailer, "customer.newsletter": mailer },
    };
    const event = await append("ProcessingRestricted", {
      recipients: [
        notice("customer.newsletter"),
        notice("customer.mailer", { implementation: "brevo" }),
        notice("customer.mailer", { implementation: "sendgrid" }),
      ],
    });
    const run = (recipient: string) =>
      createRecipientNotices({
        tracer,
        recipients,
        aggregates: { byName: {}, commandLineage: new Map() },
        storage,
        config,
        clock,
        recordAccess,
      }).run({ recipient, event, attempt: 1, within: unit() });
    await run("customer.newsletter.mailchimp");
    await run("customer.mailer.brevo");
    expect(built).toEqual(["mailchimp-us", "brevo"]);
    expect(told.map(({ args }) => args.mailer)).toEqual(["mailchimp-us port", "brevo port"]);
    expect(accesses.map(({ detail }) => (detail as { recipient: string }).recipient)).toEqual([
      "customer.mailer.mailchimp-us",
      "customer.mailer.brevo",
    ]);
    await expect(run("customer.mailer.sendgrid")).rejects.toEqual(
      new ConfigurationError(
        `Port customer.mailer has no implementation "sendgrid" any more, which sent its recipient what ProcessingRestricted ${event.id} touches: add it again, or name it in recipient.formerly of the implementation it was renamed to, and retry this letter, or tell the recipient by hand and discard it`,
      ),
    );
    expect(built).toHaveLength(2);
  });

  it("skips a notice only a forgetting told through the same implementation supersedes", async () => {
    const recipients = [notice("customer.mailer")];
    const restricted = await append("ProcessingRestricted", { recipients });
    await append("PersonalDataForgotten", {
      whole: true,
      recipients: [notice("customer.mailer", { implementation: "brevo" })],
    });
    await notices().run({
      recipient: "customer.mailer.mailchimp",
      event: restricted,
      attempt: 1,
      within: unit(),
    });
    expect(told).toHaveLength(1);
  });

  it("records a notice whose handler failed as failed, and throws its error", async () => {
    failing.add("customer.mailer");
    const event = await append("ProcessingRestricted", { recipients: [notice("customer.mailer")] });
    await expect(
      notices().run({ recipient: "customer.mailer.mailchimp", event, attempt: 1, within: unit() }),
    ).rejects.toThrow("customer.mailer is down");
    expect(accesses.map(({ outcome }) => outcome)).toEqual(["failed"]);
    // What it rejected with goes to the record, which names it without quoting it.
    expect((accesses[0] as unknown as { error: unknown }).error).toMatchObject({
      message: "customer.mailer is down",
    });
  });

  it("skips a notice a later forgetting of the person as a whole told the recipient, under any of its keys", async () => {
    const recipients = [notice("customer.mailer")];
    const forgottenFirst = await append("PersonalDataForgotten", { whole: true, recipients });
    const restricted = await append("ProcessingRestricted", { recipients });
    const lifted = await append("ProcessingRestrictionLifted", { recipients });
    await append("PersonalDataForgotten", { whole: false, recipients });
    await append("PersonalDataForgotten", { whole: true, recipients: [notice("customer.crm")] });
    await append("ProcessingRestricted", { recipients: [notice("customer.newsletter")] });
    await notices().run({
      recipient: "customer.mailer.mailchimp",
      event: restricted,
      attempt: 1,
      within: unit(),
    });
    expect(told).toHaveLength(1);
    await append("PersonalDataForgotten", {
      whole: true,
      recipients: [notice("customer.newsletter")],
    });
    await notices().run({
      recipient: "customer.mailer.mailchimp",
      event: lifted,
      attempt: 1,
      within: unit(),
    });
    await notices().run({
      recipient: "customer.mailer.mailchimp",
      event: forgottenFirst,
      attempt: 1,
      within: unit(),
    });
    expect(told.map(({ args }) => (args.event as StoredEvent).type)).toEqual([
      "ProcessingRestricted",
      "PersonalDataForgotten",
    ]);
    expect(accesses.map(({ detail }) => (detail as { superseded: boolean }).superseded)).toEqual([
      false,
      true,
      false,
    ]);
  });
});

describe("createRecipientNotices, superseded", () => {
  it("is superseded by a later forgetting as a whole that told it among others, and by no other event", async () => {
    const recipients = [notice("customer.mailer")];
    const restricted = await append("ProcessingRestricted", { recipients });
    await append("ProcessingRestricted", { whole: true, recipients });
    await notices().run({
      recipient: "customer.mailer.mailchimp",
      event: restricted,
      attempt: 1,
      within: unit(),
    });
    expect(told).toHaveLength(1);
    await append("PersonalDataForgotten", {
      whole: true,
      recipients: [notice("customer.crm"), notice("customer.mailer")],
    });
    await notices().run({
      recipient: "customer.mailer.mailchimp",
      event: restricted,
      attempt: 1,
      within: unit(),
    });
    expect(told).toHaveLength(1);
    expect(accesses.at(-1)).toMatchObject({ outcome: "ok", detail: { superseded: true } });
  });

  it("runs the handler within its time, in a span named after the port", async () => {
    const telemetry = installFakeTelemetry();
    try {
      const event = await append("ProcessingRestricted", {
        recipients: [notice("customer.mailer")],
      });
      await notices().run({
        recipient: "customer.mailer.mailchimp",
        event,
        attempt: 3,
        actor: "ops-1",
        within: unit(),
      });
      expect(telemetry.spans).toContainEqual(
        expect.objectContaining({
          name: "bounda.recipient customer.mailer.mailchimp",
          attributes: expect.objectContaining({
            "bounda.recipient": "customer.mailer.mailchimp",
            "bounda.event.id": event.id,
            "bounda.event.type": "ProcessingRestricted",
            "bounda.correlation_id": testMetadata.correlationId,
            "bounda.attempt": 3,
            "bounda.actor": "ops-1",
          }),
        }),
      );
    } finally {
      telemetry.restore();
    }
    let reach: () => void = () => {};
    const reached = new Promise<void>((resolve) => {
      reach = resolve;
    });
    const slow = {
      ...runtime,
      byPort: {
        ...runtime.byPort,
        "customer.mailer": {
          ...MAILER,
          handlers: {
            ...MAILER.handlers,
            onProcessingRestricted: () => {
              reach();
              return new Promise(() => {});
            },
          },
        } as unknown as RecipientRuntime,
      },
    };
    const event = await append("ProcessingRestricted", { recipients: [notice("customer.mailer")] });
    const running = createRecipientNotices({
      aggregates: { byName: {}, commandLineage: new Map() },
      tracer,
      recipients: slow,
      storage,
      config,
      clock,
      recordAccess,
    }).run({ recipient: "customer.mailer.mailchimp", event, attempt: 1, within: unit() });
    await reached;
    clock.advance(config.forAggregate("customer").policies.timeoutMs);
    await expect(running).rejects.toThrow(
      `recipient customer.mailer.mailchimp did not finish within ${config.forAggregate("customer").policies.timeoutMs}ms`,
    );
  });
});

describe("createRecipientDelivery", () => {
  const deliveryOf = (logger = createRecordingLogger().logger) =>
    createRecipientDelivery({
      recipients: runtime,
      notices: notices(),
      storage,
      config,
      clock,
      pendingRetries: ignoredRetries,
      logger,
    });

  it("tells a recipient once, through a claim of its own", async () => {
    const event = await append("ProcessingRestricted", { recipients: [notice("customer.mailer")] });
    const delivery = deliveryOf();
    expect(await delivery.deliver("customer.mailer.mailchimp", event)).toBe("done");
    expect(await delivery.deliver("customer.mailer.mailchimp", event)).toBe("done");
    expect(told).toHaveLength(1);
    expect(
      await storage.inboxLedger.get({
        handler: "recipient:customer.mailer.mailchimp",
        eventId: event.id,
      }),
    ).toMatchObject({
      status: "succeeded",
    });
  });

  it("holds an event another delivery claimed, for as long as twice the handler's time", async () => {
    let reach: () => void = () => {};
    const reached = new Promise<void>((resolve) => {
      reach = resolve;
    });
    const slow = {
      ...runtime,
      byPort: {
        ...runtime.byPort,
        "customer.mailer": {
          ...MAILER,
          handlers: {
            ...MAILER.handlers,
            onProcessingRestricted: () => {
              reach();
              return new Promise(() => {});
            },
          },
        } as unknown as RecipientRuntime,
      },
    };
    const event = await append("ProcessingRestricted", { recipients: [notice("customer.mailer")] });
    const deliveryOn = () =>
      createRecipientDelivery({
        recipients: slow,
        notices: createRecipientNotices({
          aggregates: { byName: {}, commandLineage: new Map() },
          tracer,
          recipients: slow,
          storage,
          config,
          clock,
          recordAccess,
        }),
        storage,
        config,
        clock,
        pendingRetries: ignoredRetries,
        logger: createRecordingLogger().logger,
      });
    void deliveryOn().deliver("customer.mailer.mailchimp", event);
    await reached;
    const { timeoutMs } = config.forAggregate("customer").policies;
    clock.advance(timeoutMs * 2 - 1);
    expect(await deliveryOn().deliver("customer.mailer.mailchimp", event)).toBe("hold");
  });

  it("files a dead letter of a recipient once its attempts run out, and says so", async () => {
    const telemetry = installFakeTelemetry();
    failing.add("customer.mailer");
    const recording = createRecordingLogger("omit");
    const event = await append("ProcessingRestricted", { recipients: [notice("customer.mailer")] });
    expect(await deliveryOf(recording.logger).deliver("customer.mailer.mailchimp", event)).toBe(
      "done",
    );
    const id = deriveDeadLetterId({
      kind: "recipient",
      handler: "customer.mailer.mailchimp",
      subject: event.id,
    });
    expect(await storage.deadLetterStore.get(id)).toMatchObject({
      id,
      kind: "recipient",
      handler: "customer.mailer.mailchimp",
      eventId: event.id,
      eventType: "ProcessingRestricted",
      aggregateType: "bounda",
      aggregateId: "c-1",
      person: "c-1",
      errorType: "retriable_exhausted",
      errorName: "Error",
      attempts: 1,
      firstFailedAt: "2026-03-01T00:00:00.000Z",
      lastFailedAt: "2026-03-01T00:00:00.000Z",
      status: "failed",
    });
    expect(telemetry.counts).toContainEqual({
      metric: "bounda.dead_letters",
      value: 1,
      attributes: {
        "bounda.handler.kind": "recipient",
        "bounda.handler": "customer.mailer.mailchimp",
        "bounda.outcome": "retriable_exhausted",
      },
    });
    telemetry.restore();
    expect(recording.entries).toContainEqual({
      level: "warn",
      message: "recipient notice dead-lettered",
      fields: expect.objectContaining({
        recipient: "customer.mailer.mailchimp",
        eventId: event.id,
        letterId: id,
        errorType: "retriable_exhausted",
        attempts: 1,
      }),
    });
  });

  it("files at once, terminal, what is to be told to a port the app no longer declares, by its owner's settings", async () => {
    const event = await append("ProcessingRestricted", { recipients: [notice("order.sms")] });
    await deliveryOf().deliver("order.sms.mailchimp", event);
    expect(
      await storage.deadLetterStore.get(
        deriveDeadLetterId({
          kind: "recipient",
          handler: "order.sms.mailchimp",
          subject: event.id,
        }),
      ),
    ).toMatchObject({ errorType: "terminal", errorName: "ConfigurationError" });
  });

  it("retries as the policies of the port's owner are set", async () => {
    failing.add("customer.mailer");
    const event = await append("ProcessingRestricted", { recipients: [notice("customer.mailer")] });
    const owned = createRecipientDelivery({
      recipients: runtime,
      notices: notices(),
      storage,
      config: resolveConfig(
        {
          storage: memory(),
          runtime: { overrides: { customer: { policies: { retry: { strategy: "none" } } } } },
        },
        [gdpr],
        null,
      ),
      clock,
      pendingRetries: ignoredRetries,
      logger: createRecordingLogger().logger,
    });
    expect(await owned.deliver("customer.mailer.mailchimp", event)).toBe("done");
    expect(await storage.deadLetterStore.count({ kind: "recipient" })).toBe(1);
  });

  it("says when a failed notice will be retried", async () => {
    failing.add("customer.mailer");
    const recording = createRecordingLogger("omit");
    const event = await append("ProcessingRestricted", { recipients: [notice("customer.mailer")] });
    const retrying = createRecipientDelivery({
      recipients: runtime,
      notices: notices(),
      storage,
      config: resolveConfig({ storage: memory() }, [gdpr], null),
      clock,
      pendingRetries: ignoredRetries,
      logger: recording.logger,
    });
    expect(await retrying.deliver("customer.mailer.mailchimp", event)).toBe("hold");
    expect(recording.entries).toContainEqual({
      level: "warn",
      message: "recipient notice failed; will retry",
      fields: expect.objectContaining({
        recipient: "customer.mailer.mailchimp",
        eventId: event.id,
        attempts: 1,
      }),
    });
  });
});

describe("createRecipientSubscriber", () => {
  const recordingDelivery = (holding: ReadonlySet<string> = new Set()) => {
    const delivered: [string, string][] = [];
    const delivery: RecipientDelivery = {
      deliver: async (recipient, event) => {
        delivered.push([recipient, event.id]);
        return holding.has(recipient) ? "hold" : "done";
      },
    };
    return { delivered, delivery };
  };

  it("delivers each event's notices in order, holding a recipient's later ones after one it holds", async () => {
    const one = await append("ProcessingRestricted", {
      recipients: [notice("customer.newsletter"), notice("customer.crm")],
    });
    const other = await append("Note", { recipients: [notice("customer.crm")] });
    const two = await append("ProcessingRestricted", {
      recipients: [notice("customer.mailer"), notice("customer.crm")],
    });
    const { delivered, delivery } = recordingDelivery(new Set(["customer.newsletter.mailchimp"]));
    const subscriber = createRecipientSubscriber({ recipients: runtime, delivery, storage });
    expect(subscriber).toMatchObject({ name: "recipients", kind: "policy" });
    expect(await subscriber.process([one, other, two], span)).toBe(0);
    expect(delivered).toEqual([
      ["customer.newsletter.mailchimp", one.id],
      ["customer.crm.mailchimp", one.id],
      ["customer.crm.mailchimp", two.id],
    ]);
    const all = recordingDelivery();
    expect(
      await createRecipientSubscriber({
        recipients: runtime,
        delivery: all.delivery,
        storage,
      }).process([one, other, two], span),
    ).toBe(3);
  });

  it("holds a recipient still being told what came before it was declared", async () => {
    const one = await append("ProcessingRestricted", {
      recipients: [notice("customer.crm"), notice("customer.mailer")],
    });
    await storage.recipients.declare(
      [{ port: "customer.mailer", implementation: "mailchimp", categories: ["contact"] }],
      9,
      "t",
    );
    await storage.recipients.declare(
      [{ port: "customer.crm", implementation: "mailchimp", categories: ["invoices"] }],
      2,
      "t",
    );
    await storage.recipients.caughtUp({ port: "customer.crm", implementation: "mailchimp" }, 2);
    const { delivered, delivery } = recordingDelivery();
    expect(
      await createRecipientSubscriber({ recipients: runtime, delivery, storage }).process(
        [one],
        span,
      ),
    ).toBe(0);
    expect(delivered).toEqual([["customer.crm.mailchimp", one.id]]);
  });
});

describe("checkCatchUpsNamed", () => {
  const row = (port: string, presumedThrough: number, caughtUpThrough: number) => ({
    port,
    implementation: "mailchimp",
    categories: ["contact"],
    presumedThrough,
    caughtUpThrough,
    declaredAt: "t",
  });

  it("refuses every port still behind that no port declares or names in sendsPersonalData.formerly, and only those", () => {
    expect(() =>
      checkCatchUpsNamed({
        declared: [
          row("customer.gone", 4, 2),
          row("customer.mailer", 4, 2),
          row("customer.newsletter", 4, 2),
          row("customer.sms", 4, 4),
          row("order.left", 4, 0),
        ],
        recipients: runtime,
      }),
    ).toThrow(
      new ConfigurationError(
        "No port of the app declares or names in sendsPersonalData.formerly these ports, still to be told, presumed, of what came before they were declared: customer.gone, order.left. Keep each declared, or named in sendsPersonalData.formerly of the port that took it over, until bounda status no longer says it is catching up",
      ),
    );
    expect(() =>
      checkCatchUpsNamed({ declared: [row("customer.sms", 4, 4)], recipients: runtime }),
    ).not.toThrow();
  });
});

describe("createRecipientCatchUp", () => {
  const catchUpOf = (delivery: RecipientDelivery, batchSize = 2) =>
    createRecipientCatchUp({ recipients: runtime, delivery, storage, batchSize });

  const recorded = (holdOn?: string) => {
    const delivered: [string, string, boolean][] = [];
    const delivery: RecipientDelivery = {
      deliver: async (recipient, event, told) => {
        delivered.push([recipient, event.type, told?.presumed ?? false]);
        return event.id === holdOn ? "hold" : "done";
      },
    };
    return { delivered, delivery };
  };

  const caughtUp = async (port: string) =>
    (await storage.recipients.declared()).find((row) => row.port === port)?.caughtUpThrough;

  it("tells a recipient declared late, a batch a pass, of what its declaration names, through the position it was declared at, a former port under its own key until the store joins the two", async () => {
    await append("ProcessingRestricted", { categories: ["contact"] });
    await append("Note", {}, "c-1", "customer");
    await append("ProcessingRestricted", { categories: ["invoices"] });
    await append("PersonalDataRedacted", { categories: ["profile"] });
    await append("PersonalDataRedacted", { categories: ["profile"] });
    await storage.recipients.declare(
      [
        {
          port: "customer.mailer",
          implementation: "mailchimp",
          categories: ["contact", "profile"],
        },
      ],
      4,
      "t",
    );
    await storage.recipients.declare(
      [{ port: "order.gone", implementation: "mailchimp", categories: ["contact"] }],
      4,
      "t",
    );
    await storage.recipients.declare(
      [{ port: "customer.newsletter", implementation: "mailchimp", categories: ["contact"] }],
      4,
      "t",
    );
    const { delivered, delivery } = recorded();
    // Each join the sweep asks the store for, which it asks only once the two can join.
    let joins = 0;
    const catchUp = createRecipientCatchUp({
      recipients: runtime,
      delivery,
      storage: {
        ...storage,
        transact: (work) => {
          joins += 1;
          return storage.transact(work);
        },
      },
      batchSize: 2,
    });
    expect(await catchUp.sweep()).toBe(2);
    expect(await caughtUp("customer.mailer")).toBe(2);
    expect(await caughtUp("customer.newsletter")).toBe(2);
    expect(joins).toBe(0);
    expect(await catchUp.sweep()).toBe(1);
    expect(joins).toBe(1);
    expect(await catchUp.sweep()).toBe(0);
    expect(joins).toBe(1);
    expect(delivered).toEqual([
      ["customer.mailer.mailchimp", "ProcessingRestricted", true],
      ["customer.newsletter.mailchimp", "ProcessingRestricted", true],
      ["customer.mailer.mailchimp", "PersonalDataRedacted", true],
    ]);
    expect(await caughtUp("order.gone")).toBe(0);
    expect(
      (await storage.recipients.declared()).map(({ port, categories, caughtUpThrough }) => [
        port,
        categories,
        caughtUpThrough,
      ]),
    ).toEqual([
      ["customer.mailer", ["contact", "profile"], 4],
      ["order.gone", ["contact"], 0],
    ]);
  });

  it("asks the store to join a former port to its successor only once both are caught up", async () => {
    const held = await append("ProcessingRestricted", { categories: ["contact"] });
    await storage.recipients.declare(
      [
        // Read first, and never behind: no reason to join the two others.
        { port: "customer.crm", implementation: "mailchimp", categories: ["contact"] },
        { port: "customer.newsletter", implementation: "mailchimp", categories: ["contact"] },
      ],
      0,
      "t",
    );
    await storage.recipients.declare(
      [{ port: "customer.mailer", implementation: "mailchimp", categories: ["contact"] }],
      1,
      "t",
    );
    let joins = 0;
    const counted = {
      ...storage,
      transact: <T>(work: Parameters<typeof storage.transact<T>>[0]) => {
        joins += 1;
        return storage.transact(work);
      },
    };
    const sweepWith = (delivery: RecipientDelivery) =>
      createRecipientCatchUp({
        recipients: runtime,
        delivery,
        storage: counted,
        batchSize: 2,
      }).sweep();
    await sweepWith(recorded(held.id).delivery);
    expect(await caughtUp("customer.mailer")).toBe(0);
    expect(joins).toBe(0);
    await sweepWith(recorded().delivery);
    expect(joins).toBe(1);
    expect((await storage.recipients.declared()).map(({ port }) => port)).toEqual([
      "customer.crm",
      "customer.mailer",
    ]);
  });

  it("moves a former port's declaration whole to a successor that holds none", async () => {
    await storage.recipients.declare(
      [{ port: "customer.newsletter", implementation: "mailchimp", categories: ["invoices"] }],
      0,
      "t",
    );
    await catchUpOf(recorded().delivery).sweep();
    expect(
      (await storage.recipients.declared()).map(({ port, categories }) => [port, categories]),
    ).toEqual([["customer.mailer", ["invoices"]]]);
  });

  it("stops before an event it holds, and is done at once with a store that ends before the position", async () => {
    const first = await append("ProcessingRestricted", { categories: ["contact"] });
    const second = await append("ProcessingRestricted", { categories: ["contact"] });
    await storage.recipients.declare(
      [{ port: "customer.mailer", implementation: "mailchimp", categories: ["contact"] }],
      9,
      "t",
    );
    const held = recorded(second.id);
    expect(await catchUpOf(held.delivery, 5).sweep()).toBe(1);
    expect(await caughtUp("customer.mailer")).toBe(first.position);
    const rest = recorded();
    expect(await catchUpOf(rest.delivery, 5).sweep()).toBe(1);
    expect(await caughtUp("customer.mailer")).toBe(9);
    expect(rest.delivered).toEqual([["customer.mailer.mailchimp", "ProcessingRestricted", true]]);
  });

  it("tells nothing past the position it was declared at, nor an event of the app's named like the runtime's", async () => {
    await append("ProcessingRestricted", { categories: ["contact"] });
    await append("ProcessingRestricted", { categories: ["contact"] }, "c-1", "customer");
    await append("ProcessingRestricted", { categories: ["contact"] });
    await storage.recipients.declare(
      [{ port: "customer.mailer", implementation: "mailchimp", categories: ["contact"] }],
      2,
      "t",
    );
    const { delivered, delivery } = recorded();
    expect(await catchUpOf(delivery, 5).sweep()).toBe(1);
    expect(delivered).toHaveLength(1);
    expect(await caughtUp("customer.mailer")).toBe(2);
  });

  it("tells up to an event newer code wrote and waits before it, passing it only once this code reads it", async () => {
    const first = await append("ProcessingRestricted", { categories: ["contact"] });
    const ahead = await append("ProcessingRestricted", { categories: ["contact"] });
    await append("ProcessingRestricted", { categories: ["contact"] });
    await storage.recipients.declare(
      [{ port: "customer.mailer", implementation: "mailchimp", categories: ["contact"] }],
      9,
      "t",
    );
    const error = new SchemaAheadError({
      eventId: ahead.id,
      aggregateType: ahead.aggregateType,
      aggregateId: ahead.aggregateId,
      type: ahead.type,
      position: ahead.position,
      schemaVersion: 2,
      known: 1,
    });
    let reads = false;
    const older: AppStorage = {
      ...storage,
      eventStore: {
        ...storage.eventStore,
        readReadable: async (args) => {
          const { events } = await storage.eventStore.readReadable(args);
          const at = reads ? -1 : events.findIndex(({ id }) => id === ahead.id);
          const unreadable = events[at];
          return unreadable === undefined
            ? { events }
            : { events: events.slice(0, at), unreadable: { event: unreadable, error } };
        },
      },
    };
    const { delivered, delivery } = recorded();
    const catchUp = createRecipientCatchUp({
      recipients: runtime,
      delivery,
      storage: older,
      batchSize: 5,
    });
    expect(await catchUp.sweep()).toBe(1);
    expect(await caughtUp("customer.mailer")).toBe(first.position);
    expect(await catchUp.sweep()).toBe(0);
    expect(await caughtUp("customer.mailer")).toBe(first.position);
    reads = true;
    expect(await catchUp.sweep()).toBe(2);
    expect(await caughtUp("customer.mailer")).toBe(9);
    expect(delivered).toHaveLength(3);
  });

  it("stops before the first event it holds in a full batch", async () => {
    await append("ProcessingRestricted", { categories: ["contact"] });
    const second = await append("ProcessingRestricted", { categories: ["contact"] });
    await append("ProcessingRestricted", { categories: ["contact"] });
    await storage.recipients.declare(
      [{ port: "customer.mailer", implementation: "mailchimp", categories: ["contact"] }],
      9,
      "t",
    );
    expect(await catchUpOf(recorded(second.id).delivery).sweep()).toBe(1);
    expect(await caughtUp("customer.mailer")).toBe(second.position - 1);
  });
});
