import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import type { ForgetLedgerEntry } from "../../adapter/storage/forget-ledger.ts";
import { DEFAULT_FORGET_LEDGER_RECONCILE_EVERY_MS } from "../../config/defaults.ts";
import type { Config } from "../../config/types.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { ConfigurationError, ValidationError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import { createMemoryTenantKeyStore } from "../../memory/tenant-key-store.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import { stamped } from "../../testing/stamped.ts";
import { type BoundaApp, createApp } from "../app.ts";
import type { ExportedEvent } from "./export.ts";
import { pruneTenantForgetLedger } from "./ledger-prune.ts";
import { masterKey } from "./master-key.ts";
import { refusalRowOf } from "./redaction-withdrawal.ts";
import type { TenantExportedEvent } from "./tenant-export.ts";
import { defineTenantKeyStore } from "./tenant-key-source.ts";
import { DEFAULT_TENANT } from "./tenant-keys.ts";

const START = new Date("2026-03-01T00:00:00.000Z");
const DAY = 24 * 60 * 60_000;
const LATER = new Date(START.getTime() + 32 * DAY);

const env = {
  BOUNDA_MASTER_KEY: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64"),
};

type Handler = (args: {
  readonly command: { readonly payload: Record<string, unknown> };
  readonly events: Record<string, (payload: unknown) => unknown>;
}) => unknown[];

const same = ({ state }: { readonly state: object }) => state;

const command = (payload: (args: CommandPayloadArgs) => unknown, handler: Handler) => ({
  module: { payload, handler },
});

const joinConversation = command(
  ({ z, notPersonal }) =>
    z.object({
      conversationId: notPersonal(z.string()),
      participantId: notPersonal(z.string()),
      nickname: notPersonal(z.string()),
      motto: notPersonal(z.string()),
    }),
  ({ command: { payload }, events }) => [
    events.participantJoined?.({
      participantId: payload.participantId,
      nickname: payload.nickname,
      motto: payload.motto,
    }),
  ],
);

const postMessage = command(
  ({ z, notPersonal }) =>
    z.object({
      conversationId: notPersonal(z.string()),
      authorId: notPersonal(z.string()),
      body: notPersonal(z.string()),
      phone: notPersonal(z.string()).optional(),
      topic: notPersonal(z.string()),
    }),
  ({ command: { payload }, events }) => [
    events.messagePosted?.({
      authorId: payload.authorId,
      body: payload.body,
      ...(payload.phone === undefined ? {} : { phone: payload.phone }),
      topic: payload.topic,
    }),
  ],
);

const personalData = {
  laws: ["gdpr"],
  automatedDecisions: {},
  categories: {
    invoices: {
      basis: "legal-obligation",
      retention: "6y",
      purposes: ["Bill the person"],
      holds: ["identifiers"],
      sources: ["data-subject"],
    },
  },
};

// A conversation whose participants post messages, each naming its author: the messages hold the
// author's body and phone, under two categories, and the topic in the clear.
const messagePosted = {
  payload: ({ z, person, personal, notPersonal }: EventPayloadArgs) =>
    z.object({
      authorId: person(z.string()),
      body: personal(z.string()),
      phone: personal(z.string(), { category: "invoices" as never }).optional(),
      topic: notPersonal(z.string()),
    }),
  evolve: same,
};

const participantJoined = (motto: "personal" | "notPersonal") => ({
  payload: (args: EventPayloadArgs) =>
    args.z.object({
      participantId: args.person(args.z.string()),
      nickname: args.personal(args.z.string()),
      motto: args[motto](args.z.string()),
    }),
  evolve: same,
});

const before = stamped({
  personalData,
  aggregates: {
    conversation: {
      state: { initialState: {} },
      events: { participantJoined: participantJoined("personal"), messagePosted },
      commands: { joinConversation, postMessage },
      policies: {},
      processes: {},
    },
  },
  readModels: {},
} as unknown as Registry);

// Messages are no longer posted, and a participant's motto is no longer marked personal.
const retired = stamped({
  personalData,
  aggregates: {
    conversation: {
      state: { initialState: {} },
      events: { participantJoined: participantJoined("notPersonal") },
      retired: { messagePosted: { retired: true } },
      commands: { joinConversation },
      policies: {},
      processes: {},
    },
  },
  readModels: {},
} as unknown as Registry);

// The app once the messages' module is deleted without retiring their type.
const dropped = {
  ...retired,
  aggregates: { conversation: { ...retired.aggregates.conversation, retired: undefined } },
} as unknown as Registry;

interface Deployment {
  readonly file: string;
  readonly copy: string;
  readonly tenantKeys: ReturnType<typeof createMemoryTenantKeyStore>;
  readonly ledger: ReturnType<typeof memory>;
}

const directories: string[] = [];
const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

const deployment = (): Deployment => {
  const directory = mkdtempSync(join(tmpdir(), "bounda-retired-personal-"));
  directories.push(directory);
  return {
    file: join(directory, "store.db"),
    copy: join(directory, "copy.db"),
    tenantKeys: createMemoryTenantKeyStore(),
    ledger: memory(),
  };
};

// Every connection to a deployment's database is closed before a backup is copied over it.
const open = (at: Deployment) => {
  const sqlite = createNodeSqliteAdapter(at.file);
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    if (sqlite.db.isOpen) sqlite.db.close();
  };
  stops.push(async () => close());
  return { ...sqlite, close };
};

const configOf = (at: Deployment, storage: Config["storage"]): Config =>
  ({
    storage,
    runtime: {
      personalData: {
        keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY" }),
        tenantKeys: defineTenantKeyStore(() => at.tenantKeys),
        forgetLedger: { store: at.ledger, keepFor: "30d" },
      },
    },
  }) as never;

let starts = 0;

// `pruneTenantForgetLedger` with the deployment's configuration, on a connection of its own.
const pruneWith = async (at: Deployment, registry: Registry) => {
  const sqlite = open(at);
  try {
    return await pruneTenantForgetLedger({
      logger: silentLogger,
      registry,
      config: configOf(at, sqlite.adapter),
      env,
      now: LATER,
    });
  } finally {
    sqlite.close();
  }
};

interface StartOptions {
  // What the app's database is seen through.
  readonly through?: (adapter: Adapter) => Adapter;
  readonly now?: Date;
}

// The app on the deployment's database; `stop` stops it and closes the database.
const start = async (at: Deployment, registry: Registry, { through, now }: StartOptions = {}) => {
  starts += 1;
  const sqlite = open(at);
  const clock = createFixedClock(now ?? START);
  const app = await createApp({
    registry,
    config: configOf(at, through === undefined ? sqlite.adapter : through(sqlite.adapter)),
    env,
    clock,
    ids: createSequentialIdGenerator({ prefix: `app-${starts}` }),
    logger: silentLogger,
  });
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await app.stop();
    sqlite.close();
  };
  stops.unshift(stop);
  return { app, db: sqlite.db, stop, clock };
};

// An intention whose commit never happened, which only the store can tell applies or not: what
// makes the prune of the forget ledger open the store.
const lostIntention = async (at: Deployment) => {
  const ledger = await at.ledger.createForgetLedger({ tenant: DEFAULT_TENANT });
  await ledger.append([
    {
      personId: "ana",
      categories: null,
      eventId: "redaction-lost",
      forgottenAt: START.toISOString(),
      reason: "requested",
      committed: false,
      redaction: {
        events: [
          {
            id: "lost",
            aggregateType: "conversation",
            aggregateId: "c-1",
            type: "MessagePosted",
            fields: ["body"],
          },
        ],
      },
    },
  ]);
  return ledger;
};

// A periodic round of the app's reconciliation, and of its prune: past a retry the start left, a
// round after it.
const periodicRound = async ({ app, clock }: Awaited<ReturnType<typeof start>>): Promise<void> => {
  await app.runUntilIdle();
  for (let round = 0; round < 2; round += 1) {
    clock.advance(DEFAULT_FORGET_LEDGER_RECONCILE_EVERY_MS + 1);
    await app.runUntilIdle();
  }
};

// The events `hidden` names gone by the time a transaction reads them, as under another instance.
const hiding =
  (hidden: ReadonlySet<string>) =>
  (adapter: Adapter): Adapter => ({
    ...adapter,
    createStorage: async () => {
      const storage = await adapter.createStorage();
      return {
        ...storage,
        transact: (work) =>
          storage.transact((transaction) =>
            work({
              ...transaction,
              eventStore: {
                ...transaction.eventStore,
                readOne: async (args) =>
                  hidden.has(args.eventId) ? null : transaction.eventStore.readOne(args),
              },
            }),
          ),
      };
    },
  });

// What the deployment's database holds in the row, read on a connection of its own.
const rowOf = async (at: Deployment, row: string): Promise<number> => {
  const sqlite = open(at);
  try {
    return await (await sqlite.adapter.createStorage()).checkpointStore.get(row);
  } finally {
    sqlite.close();
  }
};

const send = (app: BoundaApp, type: string, payload: object) =>
  (app.commands as unknown as Record<string, (payload: object) => Promise<unknown>>)[type]?.(
    payload,
  );

// Ana joins and posts twice, the second time without a phone; Bo posts once in between.
const writeHistory = async (at: Deployment) => {
  const { app, stop } = await start(at, before);
  await send(app, "joinConversation", {
    conversationId: "c-1",
    participantId: "ana",
    nickname: "Ana",
    motto: "carpe diem",
  });
  for (const [authorId, body, phone] of [
    ["ana", "hi from ana", "600 100 100"],
    ["bo", "hi from bo", "600 200 200"],
    ["ana", "see you", undefined],
  ] as const) {
    await send(app, "postMessage", {
      conversationId: "c-1",
      authorId,
      body,
      phone,
      topic: "lunch",
    });
  }
  await app.runUntilIdle();
  const exported = {
    ana: (await app.exportPersonalData("ana")).events.filter(inConversation),
    bo: (await app.exportPersonalData("bo")).events.filter(inConversation),
  };
  await stop();
  return exported;
};

const inConversation = ({ aggregateType }: { readonly aggregateType: string }) =>
  aggregateType === "conversation";

const messages = async (app: BoundaApp): Promise<readonly StoredEvent[]> =>
  (await app.events.read({ limit: 100 })).filter(({ type }) => type === "MessagePosted");

const targetOf = (event: StoredEvent | undefined, fields: readonly string[]) => {
  if (event === undefined) throw new Error("no such message");
  return {
    id: event.id,
    aggregateType: event.aggregateType,
    aggregateId: event.aggregateId,
    type: event.type,
    fields: [...fields],
  };
};

const shown = ({ type, data, categories, restricted, redacted }: ExportedEvent) => ({
  type,
  data,
  categories,
  restricted,
  redacted,
});

const anaFirst = {
  type: "MessagePosted",
  data: { body: "hi from ana", phone: "600 100 100" },
  categories: { body: "default", phone: "invoices" },
  restricted: [],
  redacted: [],
};

const anaJoined = {
  type: "ParticipantJoined",
  data: { nickname: "Ana", motto: "carpe diem" },
  categories: { nickname: "default", motto: "default" },
  restricted: [],
  redacted: [],
};

describe("a retired event type's personal data", () => {
  it("is exported to its person as their sealed fields and categories, as while the type was current, another person's left out", async () => {
    const at = deployment();
    const current = await writeHistory(at);
    const { app } = await start(at, retired);

    const ana = (await app.exportPersonalData("ana")).events.filter(inConversation);
    const bo = (await app.exportPersonalData("bo")).events.filter(inConversation);
    expect(ana).toEqual(current.ana);
    expect(bo).toEqual(current.bo);
    expect(ana.map(shown)).toEqual([
      anaJoined,
      anaFirst,
      {
        type: "MessagePosted",
        data: { body: "see you" },
        categories: { body: "default" },
        restricted: [],
        redacted: [],
      },
    ]);
    expect(bo.map(shown)).toEqual([
      {
        type: "MessagePosted",
        data: { body: "hi from bo", phone: "600 200 200" },
        categories: { body: "default", phone: "invoices" },
        restricted: [],
        redacted: [],
      },
    ]);
  });

  it("is exported restricted by the category its envelope names, and redacted as the envelope says", async () => {
    const at = deployment();
    await writeHistory(at);
    const { app } = await start(at, retired);
    const [, , seeYou] = await messages(app);
    await app.restrict("ana", { ground: "unlawful-processing", categories: ["invoices"] });
    await app.redact("ana", { events: [targetOf(seeYou, ["body"])] } as never);

    const ana = (await app.exportPersonalData("ana")).events.filter(inConversation);
    expect(ana.map(shown)).toEqual([
      anaJoined,
      { ...anaFirst, restricted: ["phone"] },
      {
        type: "MessagePosted",
        data: { body: null },
        categories: { body: "default" },
        restricted: [],
        redacted: ["body"],
      },
    ]);
  });

  it("is listed in a tenant export with every field's category, restriction and redaction", async () => {
    const at = deployment();
    await writeHistory(at);
    const { app } = await start(at, retired);
    const [, , seeYou] = await messages(app);
    await app.restrict("ana", { ground: "unlawful-processing", categories: ["invoices"] });
    await app.redact("ana", { events: [targetOf(seeYou, ["body"])] } as never);
    await app.freezeTenant(DEFAULT_TENANT);

    const events: TenantExportedEvent[] = [];
    for await (const part of await app.exportTenant(DEFAULT_TENANT)) {
      if (part.kind === "event" && part.event.aggregateType === "conversation") {
        events.push(part.event);
      }
    }
    expect(
      events.map(({ type, person, payload, categories, restricted, redacted }) => ({
        type,
        person,
        payload,
        categories,
        restricted,
        redacted,
      })),
    ).toEqual([
      {
        type: "ParticipantJoined",
        person: "ana",
        payload: { participantId: "ana", nickname: "Ana", motto: "carpe diem" },
        categories: { nickname: "default", motto: "default" },
        restricted: [],
        redacted: [],
      },
      {
        type: "MessagePosted",
        person: "ana",
        payload: { authorId: "ana", body: "hi from ana", phone: "600 100 100", topic: "lunch" },
        categories: { body: "default", phone: "invoices" },
        restricted: ["phone"],
        redacted: [],
      },
      {
        type: "MessagePosted",
        person: "bo",
        payload: { authorId: "bo", body: "hi from bo", phone: "600 200 200", topic: "lunch" },
        categories: { body: "default", phone: "invoices" },
        restricted: [],
        redacted: [],
      },
      {
        type: "MessagePosted",
        person: "ana",
        payload: { authorId: "ana", body: null, topic: "lunch" },
        categories: { body: "default" },
        restricted: [],
        redacted: ["body"],
      },
    ]);
  });

  it("is redacted where the stored event holds it sealed for the person, under the category its envelope names", async () => {
    const at = deployment();
    await writeHistory(at);
    const { app } = await start(at, retired);
    const [first] = await messages(app);

    const dispatch = await app.redact("ana", {
      events: [targetOf(first, ["phone", "body"])],
    } as never);
    const [redaction] = (await app.events.read({ limit: 100 })).filter(
      ({ id }) => id === dispatch.eventIds[0],
    );
    expect(redaction?.payload).toMatchObject({
      personId: "ana",
      events: [targetOf(first, ["phone", "body"])],
      categories: ["default", "invoices"],
    });
    const [exported] = (await app.exportPersonalData("ana")).events.filter(
      ({ type }) => type === "MessagePosted",
    );
    expect(exported && shown(exported)).toEqual({
      ...anaFirst,
      data: { body: null, phone: null },
      redacted: ["body", "phone"],
    });
  });

  it("refuses a field the stored event holds in the clear, or not at all, and an event of another person", async () => {
    const at = deployment();
    await writeHistory(at);
    const { app } = await start(at, retired);
    const [first, bos, seeYou] = await messages(app);

    for (const [target, why] of [
      [targetOf(first, ["body", "topic"]), 'it holds "topic" in the clear'],
      [targetOf(seeYou, ["phone"]), 'it holds no "phone"'],
      [targetOf(bos, ["body"]), "it does not name the person ana"],
    ] as const) {
      const refused = app.redact("ana", { events: [target] } as never);
      await expect(refused).rejects.toThrow(ValidationError);
      await expect(refused).rejects.toThrow(`redact cannot reach the event ${target.id}: ${why}`);
    }
    expect((await app.events.read({ limit: 100 })).map(({ type }) => type)).not.toContain(
      "PersonalDataRedacted",
    );
    const ana = (await app.exportPersonalData("ana")).events.filter(inConversation);
    expect(ana.map(shown)[1]).toEqual(anaFirst);
  });

  it("is redacted again by the reconciliation once a backup from before the redaction is restored", async () => {
    const at = deployment();
    await writeHistory(at);
    const first = await start(at, retired);
    first.db.exec(`VACUUM INTO '${at.copy}'`);
    const [message] = await messages(first.app);
    const redacted = await first.app.redact("ana", {
      events: [targetOf(message, ["body", "phone"])],
    } as never);
    await first.app.runUntilIdle();
    await first.stop();
    copyFileSync(at.copy, at.file);

    const { app } = await start(at, retired);
    await app.runUntilIdle();
    const events = await app.events.read({ limit: 100 });
    expect(events.filter(({ type }) => type === "PersonalDataRedacted")).toMatchObject([
      { id: redacted.eventIds[0] },
    ]);
    const ana = (await app.exportPersonalData("ana")).events.filter(inConversation);
    expect(ana.map(shown)[1]).toEqual({
      ...anaFirst,
      data: { body: null, phone: null },
      redacted: ["body", "phone"],
    });
  });

  it("is redacted by no reconciliation when its transaction refused it, though a backup that holds the event as it was is restored", async () => {
    const at = deployment();
    await writeHistory(at);
    const hidden = new Set<string>();
    const first = await start(at, before, { through: hiding(hidden) });
    first.db.exec(`VACUUM INTO '${at.copy}'`);
    const [message] = await messages(first.app);
    if (message === undefined) throw new Error("no message");
    hidden.add(message.id);
    await expect(
      first.app.redact("ana", { events: [targetOf(message, ["body", "phone"])] } as never),
    ).rejects.toThrow(`redact cannot reach the event ${message.id}: the store holds no such event`);
    const ledger = await at.ledger.createForgetLedger({ tenant: DEFAULT_TENANT });
    const [intention, withdrawal] = (await ledger.read({ limit: 100 })).filter(
      ({ redaction }) => redaction !== undefined,
    );
    expect(withdrawal?.eventId).toBe(`${intention?.eventId}:refused`);
    await first.stop();
    copyFileSync(at.copy, at.file);

    // Past the grace an intention whose commit never came waits for, read from before it.
    const { app } = await start(at, before, { now: LATER });
    await app.runUntilIdle();
    expect((await app.getLag()).forgetLedger).toEqual({ reconciled: true });
    expect((await app.events.read({ limit: 100 })).map(({ type }) => type)).not.toContain(
      "PersonalDataRedacted",
    );
    const [kept] = (await app.exportPersonalData("ana")).events.filter(
      ({ id }) => id === message.id,
    );
    expect(kept).toMatchObject({ data: { body: "hi from ana", phone: "600 100 100" } });
  });

  it("keeps a refused redaction's row while its intention is in the ledger, removes it once the prune took the intention, and applies nothing after a restore of a copy that holds it", async () => {
    const at = deployment();
    await writeHistory(at);
    const hidden = new Set<string>();
    const first = await start(at, before, { through: hiding(hidden) });
    const [message] = await messages(first.app);
    if (message === undefined) throw new Error("no message");
    hidden.add(message.id);
    await expect(
      first.app.redact("ana", { events: [targetOf(message, ["body", "phone"])] } as never),
    ).rejects.toThrow(`redact cannot reach the event ${message.id}: the store holds no such event`);
    await first.stop();
    const ledger = await at.ledger.createForgetLedger({ tenant: DEFAULT_TENANT });
    const redactions = async () =>
      (await ledger.read({ limit: 100 })).filter(({ redaction }) => redaction !== undefined);
    const [intention] = await redactions();
    if (intention === undefined) throw new Error("no intention");
    const row = refusalRowOf(intention.eventId);

    // A periodic round with the intention in the ledger, younger than keepFor.
    const round = await start(at, before);
    await periodicRound(round);
    await round.stop();
    expect(await redactions()).toHaveLength(2);
    expect(await rowOf(at, row)).toBe(Date.parse(intention.forgottenAt));
    const copy = open(at);
    copy.db.exec(`VACUUM INTO '${at.copy}'`);
    copy.close();

    // Past keepFor, the prune takes the intention and its withdrawal, and the round the row.
    const pruned = await start(at, before, { now: LATER });
    await periodicRound(pruned);
    await pruned.stop();
    expect(await redactions()).toEqual([]);
    expect(await rowOf(at, row)).toBe(0);

    // A copy that holds the row, restored: the ledger holds the intention no more.
    copyFileSync(at.copy, at.file);
    const restored = await start(at, before, { now: new Date(LATER.getTime() + DAY) });
    await periodicRound(restored);
    const { app } = restored;
    expect((await app.events.read({ limit: 100 })).map(({ type }) => type)).not.toContain(
      "PersonalDataRedacted",
    );
    const [kept] = (await app.exportPersonalData("ana")).events.filter(
      ({ id }) => id === message.id,
    );
    expect(kept).toMatchObject({ data: { body: "hi from ana", phone: "600 100 100" } });
    await restored.stop();
    expect(await rowOf(at, row)).toBe(0);
  });

  it("is redacted again by the reconciliation in a field its type no longer marks, once a backup from before the redaction is restored", async () => {
    const at = deployment();
    await writeHistory(at);
    const marked = await start(at, before);
    marked.db.exec(`VACUUM INTO '${at.copy}'`);
    const [joined] = (await marked.app.events.read({ limit: 100 })).filter(
      ({ type }) => type === "ParticipantJoined",
    );
    await marked.app.redact("ana", { events: [targetOf(joined, ["motto"])] } as never);
    await marked.app.runUntilIdle();
    await marked.stop();
    copyFileSync(at.copy, at.file);

    const { app } = await start(at, retired);
    await app.runUntilIdle();
    const [exported] = (await app.exportPersonalData("ana")).events.filter(inConversation);
    expect(exported && shown(exported)).toEqual({
      ...anaJoined,
      data: { nickname: "Ana", motto: null },
      redacted: ["motto"],
    });
  });

  it("keeps a redaction's intention in the forget ledger while it would seal a field, and lets the prune remove it once redacted", async () => {
    const at = deployment();
    await writeHistory(at);
    const { app, stop } = await start(at, retired);
    const [message] = await messages(app);
    const target = targetOf(message, ["body"]);
    const ledger = await at.ledger.createForgetLedger({ tenant: DEFAULT_TENANT });
    const intention: ForgetLedgerEntry = {
      personId: "ana",
      categories: null,
      eventId: "redaction-ana",
      forgottenAt: START.toISOString(),
      reason: "requested",
      committed: false,
      redaction: { events: [target] },
    };
    await ledger.append([intention]);
    await stop();
    const prune = () => pruneWith(at, retired);
    expect(await prune()).toMatchObject({ before: START.toISOString(), unapplied: true });

    const again = await start(at, retired);
    await again.app.redact("ana", { events: [target] } as never);
    await again.app.runUntilIdle();
    await again.stop();
    expect(await prune()).toMatchObject({ unapplied: false });
    expect((await ledger.read({ limit: 100 })).map(({ eventId }) => eventId)).not.toContain(
      "redaction-ana",
    );
  });

  it("lets the prune of the forget ledger read the store with the type retired, which it refuses with the module deleted, naming the type", async () => {
    const at = deployment();
    await writeHistory(at);
    const ledger = await lostIntention(at);
    const prune = (registry: Registry) => pruneWith(at, registry);
    const refused = prune(dropped);
    await expect(refused).rejects.toThrow(ConfigurationError);
    await expect(refused).rejects.toThrow(
      'conversation.MessagePosted: no module of the aggregate "conversation" names it',
    );
    await expect(prune(retired)).resolves.toMatchObject({ unapplied: false });
    expect(await ledger.read({ limit: 100 })).toEqual([]);
  });

  it("refuses the type back under its own name once a start retired it, in the prune of the forget ledger as at the start", async () => {
    const at = deployment();
    await writeHistory(at);
    await (await start(at, retired)).stop();
    await lostIntention(at);
    const unretired =
      'conversation.MessagePosted: "MessagePosted" was retired, so no event takes its name again: give the event another, with "MessagePosted" in its formerly if it reads the events retired under it';
    await expect(pruneWith(at, before)).rejects.toThrow(unretired);
    await expect(start(at, before)).rejects.toThrow(unretired);
    await expect(pruneWith(at, retired)).resolves.toMatchObject({ unapplied: false });
  });

  it("is redacted again when an instance not yet upgraded writes an old value after the redaction", async () => {
    const at = deployment();
    await writeHistory(at);
    // Started before the upgrade, which it could not start after.
    const old = await start(at, before);
    const upgraded = await start(at, retired);
    const [message] = await messages(upgraded.app);
    await upgraded.app.redact("ana", { events: [targetOf(message, ["body"])] } as never);
    await send(old.app, "postMessage", {
      conversationId: "c-1",
      authorId: "ana",
      body: "hi from ana",
      topic: "dinner",
    });
    await old.stop();

    await upgraded.app.runUntilIdle();
    const ana = (await upgraded.app.exportPersonalData("ana")).events.filter(inConversation);
    expect(ana.map(shown).slice(1)).toEqual([
      { ...anaFirst, data: { body: null, phone: "600 100 100" }, redacted: ["body"] },
      expect.objectContaining({ data: { body: "see you" } }),
      {
        type: "MessagePosted",
        data: { body: null },
        categories: { body: "default" },
        restricted: [],
        redacted: ["body"],
      },
    ]);
  });
});
