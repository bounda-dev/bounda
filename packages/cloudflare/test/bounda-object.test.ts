import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  createApp,
  type PersonalDataExportOptions,
  type PersonalDataExportPart,
  personalDataExportJson,
  readTenantExport,
  type TenantExportPart,
  tenantExportJsonLines,
  UNWRAPPED_KEY_TTL_MS,
} from "@bounda-dev/core";
import { createSqliteAdapter } from "@bounda-dev/core/adapter/sqlite";
import { masterKey } from "@bounda-dev/core/config";
import { memory } from "@bounda-dev/core/memory";
import { expectForgotten, expectRedacted } from "@bounda-dev/core/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { durableObjectAdapter } from "../src/adapter.ts";
import { configForObject, createBoundaObject } from "../src/bounda-object.ts";
import { connect } from "../src/client.ts";
import { cloudflare } from "../src/definition.ts";
import { kvTenantKeys } from "../src/tenant-keys.ts";
import {
  type categorizedRegistry,
  outage,
  type processRegistry,
  quietRegistry,
  type registry,
  type slicedRegistry,
} from "./app.ts";
import { clock } from "./clock.ts";
import { holdAlarm } from "./hold-alarm.ts";
import { logs, recordingLogger } from "./logs.ts";
import { QuietStore, type WrappedStore } from "./test-worker.ts";

const fresh = () => env.STORE.get(env.STORE.newUniqueId());

const alarmOf = (stub: ReturnType<typeof fresh>) =>
  runInDurableObject(stub as unknown as DurableObjectStub, (_instance, state) =>
    state.storage.getAlarm(),
  );

// An alarm already due is one the runtime is running on its own, and its handler clears or re-arms
// it when done; only a later one, or none, is the object's settled answer.
const settledAlarm = async (stub: ReturnType<typeof fresh>) => {
  for (;;) {
    const at = await alarmOf(stub);
    if (at === null || at > Date.now()) return at;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

// The object arms its alarm for now after a request, so the runtime may fire it on its own before
// `runDurableObjectAlarm` looks, which then runs nothing and returns while that alarm is still
// under way. The handler called inside the object returns once the work is done, whichever ran it.
const runAlarm = <O extends Rpc.DurableObjectBranded & { alarm(): Promise<void> }>(
  stub: DurableObjectStub<O>,
) => runInDurableObject(stub, (instance) => instance.alarm());

const rejection = async (
  pending: Promise<unknown>,
): Promise<Error & { readonly code?: string }> => {
  try {
    await pending;
  } catch (error) {
    return error as Error & { readonly code?: string };
  }
  throw new Error("expected a rejection");
};

const open = (stub = fresh()) => ({ stub, store: connect<typeof registry>(stub) });

const sliced = () => env.SLICED_STORE.get(env.SLICED_STORE.newUniqueId());

// What the object itself logs about its rebuilds and alarms, apart from the app's own entries.
const objectLogs = (entries: readonly unknown[][]) =>
  entries.filter(([message]) => /^bounda (rebuild|alarm)/.test(String(message)));

// Runs alarms until the walk over what was written before the personal data marks has caught up,
// so a test of what an alarm wakes for next sees nothing else due.
const backfilled = async (instance: {
  lag(): Promise<{
    ok: boolean;
    value?: { personalDataBackfill: { caughtUp: boolean } | { unreadable: true } | null };
  }>;
  alarm(): Promise<void>;
}): Promise<void> => {
  for (;;) {
    const backfill = (await instance.lag()).value?.personalDataBackfill;
    if (backfill !== undefined && backfill !== null && "unreadable" in backfill) {
      throw new Error("the backfill could not be read");
    }
    if (backfill?.caughtUp !== false) return;
    await instance.alarm();
  }
};

beforeEach(() => {
  logs.info.length = 0;
  logs.error.length = 0;
});

afterEach(() => {
  outage.archive = true;
  outage.projection = false;
});

describe("a Bounda Durable Object", () => {
  it("stores a command and answers the next query with it", async () => {
    const { store } = open();
    const placed = await store.commands.placeOrder({ orderId: "o-1", total: 42, customer: "ada" });
    expect(placed).toMatchObject({ scheduled: false, aggregateId: "o-1", version: 1 });
    expect(await store.queries.getOrder({ orderId: "o-1" })).toEqual({
      orderId: "o-1",
      status: "placed",
      total: 42,
    });
  });

  it("seals personal fields in its SQLite, projects them in the clear, and forgets a person", async () => {
    const { stub, store } = open();
    await store.commands.placeOrder({ orderId: "o-1", total: 7, customer: "ada", note: "no bell" });
    expect(await store.queries.getOrder({ orderId: "o-1" })).toMatchObject({ note: "no bell" });
    const [raw] = await store.events.read();
    expect(raw?.payload).toMatchObject({ total: 7, customer: "ada" });
    expect(JSON.stringify(raw)).not.toContain("no bell");
    const sealed = await runInDurableObject(stub as unknown as DurableObjectStub, (_i, state) =>
      state.storage.sql.exec(`SELECT "person" FROM bounda_personal_keys`).toArray(),
    );
    expect(sealed).toEqual([{ person: "ada" }]);

    const before = await store.exportPersonalData("ada");
    const forgotten = await store.forget("ada");
    expect(forgotten).toMatchObject({
      aggregateType: "bounda",
      aggregateId: "ada",
      eventTypes: ["PersonalDataForgotten"],
      position: 2,
    });
    expect((await store.events.read()).map((event) => event.type)).toEqual([
      "OrderPlaced",
      "PersonalDataForgotten",
    ]);
    expect(await store.rebuildReadModel("orders")).toMatchObject({ done: true });
    expect(await store.queries.getOrder({ orderId: "o-1" })).toEqual({
      orderId: "o-1",
      status: "placed",
      total: 7,
    });
    const search = (values: readonly unknown[] = []) =>
      runInDurableObject(stub as unknown as DurableObjectStub, (_i, state) =>
        expectForgotten(durableObjectAdapter({ storage: state.storage }), "ada", {
          before,
          values,
          places: { logs: logs.info, errors: logs.error },
        }).catch((error: unknown) => error),
      );
    expect(await search()).toBeUndefined();
    expect(await search(["7"])).toMatchObject({
      name: "NotForgottenError",
      found: expect.arrayContaining([
        { value: "7", store: "bounda_events", row: "position=1", field: "payload.total" },
      ]),
    });
  });

  it("exports a person's marked fields from its SQLite, before and after forgetting them", async () => {
    const { store } = open();
    await store.commands.placeOrder({ orderId: "o-1", total: 7, customer: "ada", note: "no bell" });
    const before = await store.exportPersonalData("ada");
    expect(before).toMatchObject({ personId: "ada", scheduledCommands: [], deadLetters: [] });
    expect(before.events).toEqual([
      expect.objectContaining({ type: "OrderPlaced", position: 1, data: { note: "no bell" } }),
    ]);
    await store.forget("ada");
    const after = await store.exportPersonalData("ada");
    expect(after.events.map((event) => [event.type, event.data])).toEqual([
      ["OrderPlaced", { note: null }],
      ["PersonalDataForgotten", {}],
    ]);
    expect(await store.recipientsOf("ada")).toEqual([]);
    expect(await rejection(store.recipientsOf(""))).toMatchObject({ name: "ValidationError" });
    const refused = await rejection(store.exportPersonalData(""));
    expect(refused).toMatchObject({ name: "ValidationError", code: "VALIDATION_FAILED" });
  });

  it("streams a person's export over RPC, as the export answers it, and the JSON of it", async () => {
    const { store } = open();
    await store.commands.placeOrder({ orderId: "o-1", total: 7, customer: "ada", note: "no bell" });
    await store.commands.placeOrder({ orderId: "o-2", total: 9, customer: "ada", note: "ring" });
    const whole = await store.exportPersonalData("ada");
    const parts: PersonalDataExportPart[] = [];
    for await (const part of await store.streamPersonalData("ada")) parts.push(part);
    expect(parts.map(({ kind }) => kind)).toEqual([
      "header",
      "event",
      "event",
      ...Object.values(whole.readModels).flatMap((rows) => rows.map(() => "row")),
    ]);
    const body = personalDataExportJson(await store.streamPersonalData("ada"));
    expect(JSON.parse(await new Response(body).text())).toEqual(whole);
    // Stopping early stops the export on the object, which records it so.
    for await (const part of await store.as("dpo").streamPersonalData("ada")) {
      if (part.kind === "event") break;
    }
    expect(await rejection(store.streamPersonalData(""))).toMatchObject({
      name: "ValidationError",
      code: "VALIDATION_FAILED",
    });
    // What the reader asks of the export reaches the object, whose access log records it.
    const logging = connect<typeof registry>(sliced());
    logs.info.length = 0;
    await logging.exportPersonalData("ada", { includeWithheld: true });
    for await (const _ of await logging.streamPersonalData("ada", { includeWithheld: true }));
    await logging.exportPersonalData("ada");
    const asked = logs.info.flatMap(([message, fields]) =>
      message === "personal data accessed" && (fields as { outcome?: string }).outcome === "ok"
        ? [(fields as { detail: { includeWithheld: boolean } }).detail.includeWithheld]
        : [],
    );
    expect(asked).toEqual([true, true, false]);
    // The laws it is asked under cross too, and so does the object's refusal of others.
    logs.info.length = 0;
    await logging.exportPersonalData("ada", { laws: ["gdpr"] });
    const refused = { laws: ["pipeda"] } as unknown as PersonalDataExportOptions;
    for (const asked of [
      logging.exportPersonalData("ada", refused),
      logging.streamPersonalData("ada", refused),
    ]) {
      expect(await rejection(asked)).toMatchObject({
        name: "ValidationError",
        code: "VALIDATION_FAILED",
        issues: [{ path: ["laws"] }],
      });
    }
    const under = logs.info.flatMap(([message, fields]) =>
      message === "personal data accessed"
        ? [
            [
              (fields as { outcome?: string }).outcome,
              (fields as { detail: { laws: unknown } }).detail.laws,
            ],
          ]
        : [],
    );
    expect(under).toEqual([
      ["started", ["gdpr"]],
      ["ok", ["gdpr"]],
      ["refused", []],
      ["refused", []],
    ]);
  });

  it("hands its tenant back over RPC, a part at a time, as JSON Lines that read back whole", async () => {
    const { stub, store } = open();
    const tenant = stub.id.toString();
    await store.commands.placeOrder({ orderId: "o-1", total: 7, customer: "ada", note: "no bell" });
    await store.commands.placeOrder({ orderId: "o-2", total: 9, customer: "bob", note: "ring" });
    await store.freezeTenant(tenant);
    const parts: TenantExportPart[] = [];
    for await (const part of await store.as("dpo").exportTenant(tenant)) parts.push(part);
    expect(parts[0]).toMatchObject({ kind: "header", header: { tenant, position: 2 } });
    expect(parts.flatMap((part) => (part.kind === "person" ? [part.person.personId] : []))).toEqual(
      ["ada", "bob"],
    );
    expect(parts.flatMap((part) => (part.kind === "event" ? [part.event.payload] : []))).toEqual([
      expect.objectContaining({ note: "no bell" }),
      expect.objectContaining({ note: "ring" }),
    ]);
    expect(parts.at(-1)).toMatchObject({ kind: "end", counts: { persons: 2, events: 2 } });
    const read: TenantExportPart[] = [];
    for await (const part of readTenantExport(
      tenantExportJsonLines(await store.exportTenant(tenant)),
    )) {
      read.push(part);
    }
    expect(read.slice(1)).toEqual(parts.slice(1));
    // Stopping early stops the export on the object.
    for await (const part of await store.exportTenant(tenant)) {
      if (part.kind === "person") break;
    }
    expect(await rejection(store.exportTenant("acme"))).toMatchObject({
      name: "ValidationError",
      code: "VALIDATION_FAILED",
    });
  });

  it("freezes its tenant, refusing every write and leaving its alarm unarmed until the freeze is lifted", async () => {
    const { stub, store } = open();
    const tenant = stub.id.toString();
    await store.commands.placeOrder({ orderId: "o-1", total: 42, customer: "ada" });
    const frozen = await store.freezeTenant(tenant);
    expect(frozen).toEqual({ tenant, frozenAt: expect.any(String) });
    expect(await settledAlarm(stub)).toBeNull();
    expect(await rejection(store.commands.payOrder({ orderId: "o-1" }))).toMatchObject({
      name: "TenantFrozenError",
      code: "TENANT_FROZEN",
      tenant,
      frozenAt: frozen.frozenAt,
    });
    expect(await store.queries.getOrder({ orderId: "o-1" })).toMatchObject({ status: "placed" });
    expect((await store.status()).frozenTenant).toEqual({
      frozenAt: frozen.frozenAt,
      whole: true,
    });
    expect((await store.getLag()).frozen).toBe(true);
    await store.unfreezeTenant(tenant);
    expect((await store.getLag()).frozen).toBe(false);
    await store.commands.payOrder({ orderId: "o-1" });
    await runAlarm(stub);
    expect(await store.queries.getOrder({ orderId: "o-1" })).toMatchObject({ status: "archived" });
  });

  it("arms no alarm while frozen, wakes at once for the work behind when the freeze lifts, and not without", async () => {
    const { stub } = open();
    const tenant = stub.id.toString();
    // Armed for now, its alarm would run between the call and the look, and leave none to read.
    await runInDurableObject(stub, (_object, state) => holdAlarm(state.storage));
    const frozen = await runInDurableObject(stub, async (instance, state) => {
      await instance.command(
        "placeOrder",
        { orderId: "o-1", total: 42, customer: "ada" },
        undefined,
        "eventual",
      );
      const outcome = await instance.freezeTenant(tenant);
      return { outcome, alarm: await state.storage.getAlarm() };
    });
    expect(frozen.outcome).toMatchObject({ ok: true });
    expect(frozen.alarm).toBeNull();
    const lifted = await runInDurableObject(stub, async (instance, state) => {
      const outcome = await instance.unfreezeTenant(tenant);
      return { outcome, alarm: await state.storage.getAlarm() };
    });
    expect(lifted.outcome).toEqual({ ok: true, value: undefined });
    expect(lifted.alarm).toBeLessThanOrEqual(Date.now());
    await runAlarm(stub);
    expect(await alarmOf(stub)).toBeNull();
    const again = await runInDurableObject(stub, async (instance, state) => {
      await instance.freezeTenant(tenant);
      const frozenAlarm = await state.storage.getAlarm();
      await instance.unfreezeTenant(tenant);
      return { frozenAlarm, alarm: await state.storage.getAlarm() };
    });
    expect(again).toEqual({ frozenAlarm: null, alarm: null });
    // A projection behind is new work, woken for at once, not after a retry's wait.
    const behind = await runInDurableObject(stub, async (instance, state) => {
      await instance.command(
        "placeOrder",
        { orderId: "o-2", total: 7, customer: "bo" },
        undefined,
        "eventual",
      );
      await instance.freezeTenant(tenant);
      await instance.unfreezeTenant(tenant);
      return state.storage.getAlarm();
    });
    expect(behind).toBeLessThanOrEqual(Date.now());
  });

  it("redacts a marked field in its SQLite, so the old value reads nowhere and the export lists the redaction", async () => {
    const { stub, store } = open();
    await store.commands.placeOrder({ orderId: "o-1", total: 7, customer: "ada", note: "no bell" });
    const [placed] = (await store.exportPersonalData("ada")).events;
    if (placed === undefined) throw new Error("not placed");
    const redacted = await store.redact("ada", {
      events: [
        {
          aggregateType: "order",
          aggregateId: placed.aggregateId,
          type: "OrderPlaced",
          id: placed.id,
          fields: ["note"],
        },
      ],
    });
    expect(redacted).toMatchObject({ aggregateId: "ada", eventTypes: ["PersonalDataRedacted"] });
    const after = await store.exportPersonalData("ada");
    expect(after.events.map((event) => [event.type, event.data, event.redacted])).toEqual([
      ["OrderPlaced", { note: null }, ["note"]],
      ["PersonalDataRedacted", {}, []],
    ]);
    expect(after.redactions).toEqual([
      {
        eventId: redacted.eventIds[0],
        at: expect.any(String),
        events: [{ id: placed.id, fields: ["note"] }],
      },
    ]);
    await runAlarm(stub);
    const search = () =>
      runInDurableObject(stub as unknown as DurableObjectStub, (_i, state) =>
        expectRedacted(durableObjectAdapter({ storage: state.storage }), "ada", {
          values: ["no bell"],
        }).catch((error: unknown) => error),
      );
    // The read model states it holds no personal data, yet keeps the note: the statement is the
    // app's, so nothing rebuilds it, and the search finds what it left out until a rebuild.
    expect(await search()).toMatchObject({
      name: "NotRedactedError",
      found: [{ value: "no bell", store: "bounda_rm_orders", row: "order_id=o-1", field: "note" }],
    });
    expect(await store.rebuildReadModel("orders")).toMatchObject({ done: true });
    expect(await search()).toBeUndefined();
    const refused = await rejection(store.redact("ada", { events: [] }));
    expect(refused).toMatchObject({ name: "ValidationError", code: "VALIDATION_FAILED" });
  });

  it("restricts a person's processing, refusing their commands, and lifts it, arming the alarm that retries what was refused", async () => {
    const { stub, store } = open();
    await store.commands.placeOrder({ orderId: "o-1", total: 7, customer: "ada" });
    const restricted = await store.restrict("ada", { ground: "accuracy-contested" });
    expect(restricted).toMatchObject({
      aggregateType: "bounda",
      aggregateId: "ada",
      eventTypes: ["ProcessingRestricted"],
      position: 2,
    });
    const refused = await store.commands
      .placeOrder({ orderId: "o-2", total: 3, customer: "ada" })
      .catch((error: unknown) => error);
    expect(refused).toMatchObject({
      code: "PROCESSING_RESTRICTED",
      message: "The processing of this person's data is restricted",
    });
    expect(
      (await store.commands.placeOrder({ orderId: "o-3", total: 3, customer: "bo" })).eventTypes,
    ).toEqual(["OrderPlaced"]);

    // In one event of the object, so its alarm cannot run between the lift and the look.
    const lifted = await runInDurableObject(stub, async (instance, state) => ({
      outcome: await instance.unrestrict("ada", undefined, undefined, { notice: "given" }),
      alarm: await state.storage.getAlarm(),
    }));
    expect(lifted.outcome).toMatchObject({
      ok: true,
      value: { eventTypes: ["ProcessingRestrictionLifted"], position: 4 },
    });
    expect(lifted.alarm).toBeLessThanOrEqual(Date.now());
    await runAlarm(stub);
    expect(await alarmOf(stub)).toBeNull();
    expect(
      (await store.commands.placeOrder({ orderId: "o-2", total: 3, customer: "ada" })).eventTypes,
    ).toEqual(["OrderPlaced"]);
    expect((await store.events.read()).map((event) => event.type)).toEqual([
      "OrderPlaced",
      "ProcessingRestricted",
      "OrderPlaced",
      "ProcessingRestrictionLifted",
      "OrderPlaced",
    ]);
  });

  it("forgets with the caller's consistency, and leaves its alarm clear once the read models caught up", async () => {
    const stub = sliced();
    // Held, so only the alarms the test runs take the object forward.
    await runInDurableObject(stub, (_object, state) => holdAlarm(state.storage));
    const store = connect<typeof slicedRegistry>(stub);
    await store.commands.placeOrder({ orderId: "o-1", total: 5, customer: "ada" });
    await store.commands.placeOrder({ orderId: "o-2", total: 5, customer: "bo" });
    const seen = await runInDurableObject(stub, async (instance, state) => ({
      forgotten: await instance.forget("ada", "eventual"),
      found: await instance.query("getCustomer", { customer: "ada" }),
      alarm: await state.storage.getAlarm(),
    }));
    expect(seen.forgotten).toMatchObject({ ok: true, value: { aggregateId: "ada", version: 1 } });
    expect(seen.found).toEqual({ ok: true, value: { customer: "ada", lastOrderId: "o-1" } });
    expect(seen.alarm).toBeLessThanOrEqual(Date.now());
    await runAlarm(stub);
    expect(await store.queries.getCustomer({ customer: "ada" })).toBeNull();

    // Under read-your-writes the forget waits for the read models that handle it; the others
    // catch up in the alarm, which is armed for them.
    const forgotten = await runInDurableObject(stub, async (instance, state) => ({
      outcome: await instance.forget("bo"),
      found: await instance.query("getCustomer", { customer: "bo" }),
      lag: await instance.lag(),
      alarm: await state.storage.getAlarm(),
    }));
    expect(forgotten.outcome).toMatchObject({ ok: true, value: { aggregateId: "bo", version: 1 } });
    expect(forgotten.found).toEqual({ ok: true, value: null });
    expect(forgotten.lag).toMatchObject({
      ok: true,
      value: {
        subscribers: expect.arrayContaining([
          expect.objectContaining({ subscriber: "projection:customers", lag: 0 }),
          expect.objectContaining({ subscriber: "projection:orders", lag: 1 }),
        ]),
      },
    });
    expect(forgotten.alarm).toBeLessThanOrEqual(Date.now());
    // `customers` marks `.person()`, so it also keeps which of its rows are restricted, through a
    // subscriber no read-your-writes waits for: three events behind here, and one event an
    // alarm in this object, each alarm arming the next at once while it lags.
    const restrictions = async () => {
      const found = (await store.getLag()).subscribers.find(
        ({ subscriber }) => subscriber === "restrictions:customers",
      );
      if (found !== undefined && "unreadable" in found) throw new Error("its checkpoint is unread");
      return found?.lag ?? 0;
    };
    expect(await restrictions()).toBe(3);
    for (const behind of [2, 1, 0]) {
      const armed = await alarmOf(stub);
      expect(armed).not.toBeNull();
      expect(armed).toBeLessThanOrEqual(Date.now());
      await runAlarm(stub);
      expect(await restrictions()).toBe(behind);
    }
    expect((await store.getLag()).maxLag).toBe(0);
    // The last pass did work, so it arms one more, which finds none.
    await runAlarm(stub);
    expect(await alarmOf(stub)).toBeNull();
  });

  it("checks a command's signal before calling the object, which cannot receive it", async () => {
    const { store } = open();
    const reason = new Error("client gave up");
    await expect(
      store.commands.placeOrder(
        { orderId: "o-1", total: 42, customer: "ada" },
        { signal: AbortSignal.abort(reason) },
      ),
    ).rejects.toBe(reason);
    const placed = await store.commands.placeOrder(
      { orderId: "o-1", total: 42, customer: "ada" },
      { signal: new AbortController().signal },
    );
    expect(placed).toMatchObject({ scheduled: false, aggregateId: "o-1", version: 1 });
  });

  it("leaves policies to its alarm and clears the alarm once nothing is pending", async () => {
    const { stub, store } = open();
    await store.commands.placeOrder({ orderId: "o-1", total: 42, customer: "ada" });
    const paid = await store.commands.payOrder({ orderId: "o-1" });
    expect(paid).toMatchObject({ scheduled: false, version: 2 });
    await runAlarm(stub);
    expect(await store.queries.getOrder({ orderId: "o-1" })).toMatchObject({ status: "archived" });
    expect((await store.getLag()).maxLag).toBe(0);
    expect(await settledAlarm(stub)).toBeNull();
  });

  it("arms no alarm after a command when the app has no policies or processes", async () => {
    const stub = env.QUIET_STORE.get(env.QUIET_STORE.newUniqueId());
    const store = connect<typeof quietRegistry>(stub);
    await store.commands.placeOrder({ orderId: "o-1", total: 42, customer: "ada" });
    expect(await store.queries.getOrder({ orderId: "o-1" })).toMatchObject({ status: "placed" });
    expect((await store.getLag()).maxLag).toBe(0);
    expect(await settledAlarm(stub)).toBeNull();
  });

  it("arms its alarm for a person's retention deadline and forgets them when it comes", async () => {
    const stub = env.RETAINED_STORE.get(env.RETAINED_STORE.newUniqueId());
    const store = connect<typeof quietRegistry>(stub);
    await store.commands.placeOrder({ orderId: "o-1", total: 42, customer: "ada", note: "ring" });
    await runAlarm(stub);
    const before = Date.now();
    const armed = await settledAlarm(stub);
    expect(armed).toBeGreaterThanOrEqual(before + 3_600_000 - 1_000);
    expect(armed).toBeLessThanOrEqual(Date.now() + 3_600_000 + 1_000);

    clock.advance(3_600_000);
    await runAlarm(stub);
    const forgotten = (await store.events.read()).filter(
      (event) => event.type === "PersonalDataForgotten",
    );
    expect(forgotten.map((event) => event.payload)).toMatchObject([
      { personId: "ada", reason: "retention" },
    ]);
    const keys = await runInDurableObject(stub as unknown as DurableObjectStub, (_i, state) =>
      state.storage.sql.exec(`SELECT "person" FROM bounda_personal_keys`).toArray(),
    );
    expect(keys).toEqual([]);
    expect(await settledAlarm(stub)).toBeNull();
  });

  it.each([
    ["contact", ["contact", "records"], 1],
    ["records", ["records"], null],
  ] as const)(
    "sleeps past a category's retention while %s is restricted, until another one is due",
    async (restricted, held, hoursLeft) => {
      const stub = env.CATEGORIZED_STORE.get(env.CATEGORIZED_STORE.newUniqueId());
      const store = connect<typeof categorizedRegistry>(stub);
      await store.commands.invoiceCustomer?.({ customerId: "ada" });
      await store.restrict("ada", {
        ground: "accuracy-contested",
        categories: [restricted] as never,
      });
      await runInDurableObject(stub, (instance) => backfilled(instance));
      clock.advance(3_600_000);
      await runAlarm(stub);
      const keys = await runInDurableObject(stub as unknown as DurableObjectStub, (_i, state) =>
        state.storage.sql
          .exec(`SELECT "category" FROM bounda_personal_keys ORDER BY "category"`)
          .toArray(),
      );
      expect(keys.map(({ category }) => category)).toEqual(held);
      const armed = await settledAlarm(stub);
      if (hoursLeft === null) return expect(armed).toBeNull();
      expect(Math.abs((armed ?? 0) - Date.now() - hoursLeft * 3_600_000)).toBeLessThan(5_000);
    },
  );

  it("wraps its persons' keys under its tenant's key, kept in KV under the master key in the Worker's secret", async () => {
    const id = env.WRAPPED_STORE.newUniqueId();
    const stub = env.WRAPPED_STORE.get(id);
    const store = connect<typeof quietRegistry>(stub);
    // Started first, so the master key is read and imported before the watch begins.
    await store.exportPersonalData("nobody");
    const exported = vi.spyOn(crypto.subtle, "exportKey");
    const imported = vi.spyOn(crypto.subtle, "importKey");
    const sealed = vi.spyOn(crypto.subtle, "encrypt");
    await store.commands.placeOrder({ orderId: "o-1", total: 42, customer: "ada", note: "ring" });
    expect((await store.exportPersonalData("ada")).events.map((event) => event.data)).toEqual([
      { note: "ring" },
    ]);
    // The watch sees inside the object, which sealed the note, yet no raw key reached JavaScript.
    expect(sealed).toHaveBeenCalled();
    expect(exported).not.toHaveBeenCalled();
    expect(imported).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    const stored = (await env.TENANT_KEYS.get(`bounda/tenant-keys/${id.toString()}`, "json")) as {
      readonly record: string;
    };
    const [version] = (
      JSON.parse(stored.record) as {
        keys: { kid: string; key: string; wrappedBy: string }[];
      }
    ).keys;
    const rows = await runInDurableObject(stub as unknown as DurableObjectStub, (_i, state) =>
      state.storage.sql
        .exec(`SELECT "person", "key", "fingerprint", "kid" FROM bounda_personal_keys`)
        .toArray(),
    );
    expect(rows).toEqual([
      {
        person: "ada",
        key: expect.any(String),
        fingerprint: expect.any(String),
        kid: version?.kid,
      },
    ]);
    const bytes = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
    const master = bytes(env.BOUNDA_MASTER_KEY);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", master));
    const kid = btoa(String.fromCharCode(...digest.slice(0, 12)))
      .replaceAll("+", "-")
      .replaceAll("/", "_");
    expect(version?.wrappedBy).toBe(kid);
    // The master key opens the tenant's key, which opens the person's, each a key WebCrypto never
    // lets out, checked by the AES-GCM tag of nothing under the all-zero nonce.
    const wrapping = await crypto.subtle.importKey("raw", master, "AES-KW", false, ["unwrapKey"]);
    const tenantKey = await crypto.subtle.unwrapKey(
      "raw",
      bytes(version?.key ?? ""),
      wrapping,
      "AES-KW",
      "AES-KW",
      false,
      ["wrapKey", "unwrapKey"],
    );
    const [row] = rows as { key: string; fingerprint: string }[];
    const key = await crypto.subtle.unwrapKey(
      "raw",
      bytes(row?.key ?? ""),
      tenantKey,
      "AES-KW",
      "AES-GCM",
      false,
      ["encrypt", "decrypt"],
    );
    await expect(crypto.subtle.exportKey("raw", key)).rejects.toThrow();
    const tag = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: "AES-GCM", iv: new Uint8Array(12) },
        key,
        new Uint8Array(),
      ),
    );
    expect(btoa(String.fromCharCode(...tag))).toBe(row?.fingerprint);
  });

  it("lists and accepts what its code keeps for less than it accepted, arming its alarm at once", async () => {
    const stub = env.WRAPPED_STORE.get(env.WRAPPED_STORE.newUniqueId());
    // Accepting arms its alarm for now: held, it is still there to read.
    await runInDurableObject(stub as unknown as DurableObjectStub, (_object, state) =>
      holdAlarm(state.storage),
    );
    const store = connect<typeof quietRegistry>(stub);
    await store.commands.placeOrder({ orderId: "o-1", total: 42, customer: "ada", note: "ring" });
    expect(await store.personalDataChanges()).toEqual([]);
    // As earlier code that kept the category past a forgetting left it.
    await runInDurableObject(stub as unknown as DurableObjectStub, (_i, state) =>
      state.storage.sql.exec(
        `UPDATE bounda_accepted_declaration SET "declaration" = json_set("declaration", '$.categories.default.survivesRequest', json('true'))`,
      ),
    );
    const waiting = [
      {
        category: "default",
        acceptedAt: expect.any(String),
        retention: null,
        erasedBy: ["requested"],
        moved: null,
        laws: [],
      },
    ];
    expect(await store.personalDataChanges()).toEqual(waiting);
    expect((await store.status()).personalDataChanges).toEqual(waiting);
    const before = Date.now();
    const { accepted, alarm } = await runInDurableObject(
      stub as unknown as DurableObjectStub,
      async (object, state) => ({
        accepted: await (object as InstanceType<typeof WrappedStore>).acceptPersonalDataChanges(
          "ops-1",
        ),
        alarm: await state.storage.getAlarm(),
      }),
    );
    expect(accepted).toEqual({ ok: true, value: waiting });
    expect(alarm).toBeGreaterThanOrEqual(before);
    expect(alarm).toBeLessThanOrEqual(Date.now());
    expect(await store.acceptPersonalDataChanges()).toEqual([]);
  });

  it("forgets its tenant: the key goes from KV, and the object serves nothing more", async () => {
    const id = env.WRAPPED_STORE.newUniqueId();
    const stub = env.WRAPPED_STORE.get(id);
    const store = connect<typeof quietRegistry>(stub);
    await store.commands.placeOrder({ orderId: "o-1", total: 42, customer: "ada", note: "ring" });
    const before = Date.now();
    // Its alarm is armed at once after each, so the worker rewraps the keys and tells the
    // recipients.
    const { rotated, rotatedAlarm } = await runInDurableObject(
      stub as unknown as DurableObjectStub,
      async (object, state) => {
        // Held, or an alarm due at once may run before it is read.
        holdAlarm(state.storage);
        const outcome = await (object as InstanceType<typeof WrappedStore>).rotateTenantKey();
        return { rotated: outcome, rotatedAlarm: await state.storage.getAlarm() };
      },
    );
    expect(rotated).toMatchObject({ ok: true, value: { previous: [expect.any(String)] } });
    expect(rotatedAlarm).toBeGreaterThanOrEqual(before);
    expect(rotatedAlarm).toBeLessThanOrEqual(Date.now());
    const again = await store.rotateTenantKey();
    expect(again.previous).toHaveLength(2);
    await expect(store.retireTenantKeys()).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(store.forgetTenant("acme")).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    const settledAt = Date.now();
    const { outcome, alarm } = await runInDurableObject(
      stub as unknown as DurableObjectStub,
      async (object, state) => ({
        outcome: await (object as InstanceType<typeof WrappedStore>).forgetTenant(id.toString()),
        alarm: await state.storage.getAlarm(),
      }),
    );
    expect(alarm).toBeGreaterThanOrEqual(settledAt);
    expect(alarm).toBeLessThanOrEqual(Date.now());
    if (!outcome.ok) throw new Error("the tenant was not forgotten");
    const forgotten = outcome.value;
    expect(forgotten).toMatchObject({ tenant: id.toString() });
    const stored = (await env.TENANT_KEYS.get(`bounda/tenant-keys/${id.toString()}`, "json")) as {
      readonly record: string;
    };
    expect(JSON.parse(stored.record)).toMatchObject({
      keys: [],
      forgotten: { at: forgotten.forgottenAt, eventId: forgotten.eventId },
    });
    await expect(store.exportPersonalData("ada")).rejects.toMatchObject({
      code: "TENANT_FORGOTTEN",
    });
    await expect(
      store.commands.placeOrder({ orderId: "o-2", total: 1, customer: "bob", note: "x" }),
    ).rejects.toMatchObject({ code: "TENANT_FORGOTTEN" });
    expect((await store.status()).tenant).toMatchObject({ forgottenAt: forgotten.forgottenAt });
    expect(await store.forgetTenant(id.toString())).toEqual(forgotten);
    const left = await runInDurableObject(stub as unknown as DurableObjectStub, (_i, state) =>
      state.storage.sql.exec(`SELECT count(*) AS "left" FROM bounda_personal_keys`).one(),
    );
    expect(left).toEqual({ left: 0 });

    // Once its recipients are told, the object empties its storage, whose copies Cloudflare keeps
    // under keys of its own, and holds the forgetting alone.
    await runAlarm(stub);
    const kept = await runInDurableObject(stub as unknown as DurableObjectStub, (_i, state) =>
      state.storage.sql.exec(`SELECT "id" FROM bounda_events`).toArray(),
    );
    expect(kept).toEqual([{ id: forgotten.eventId }]);
    await expect(store.exportPersonalData("ada")).rejects.toMatchObject({
      code: "TENANT_FORGOTTEN",
    });
    expect((await store.status()).tenant).toMatchObject({ forgottenAt: forgotten.forgottenAt });
    await runAlarm(stub);
    expect(
      await runInDurableObject(stub as unknown as DurableObjectStub, (_i, state) =>
        state.storage.sql.exec(`SELECT count(*) AS "events" FROM bounda_events`).one(),
      ),
    ).toEqual({ events: 1 });
  });

  it("answers an eventual command once its events are stored and projects them in its alarm", async () => {
    const stub = env.QUIET_STORE.get(env.QUIET_STORE.newUniqueId());
    const before = Date.now();
    // In one event of the object, its alarm cannot run between the command and the query.
    const seen = await runInDurableObject(stub, async (instance, state) => ({
      placed: await instance.command(
        "placeOrder",
        { orderId: "o-1", total: 42, customer: "ada" },
        undefined,
        "eventual",
      ),
      found: await instance.query("getOrder", { orderId: "o-1" }),
      alarm: await state.storage.getAlarm(),
    }));
    expect(seen.placed).toMatchObject({ ok: true, value: { scheduled: false, version: 1 } });
    expect(seen.found).toEqual({ ok: true, value: null });
    expect(seen.alarm).toBeGreaterThanOrEqual(before);
    expect(seen.alarm).toBeLessThanOrEqual(Date.now());

    await runAlarm(stub);
    const store = connect<typeof quietRegistry>(stub);
    expect(await store.queries.getOrder({ orderId: "o-1" })).toMatchObject({ status: "placed" });
    expect((await store.getLag()).maxLag).toBe(0);
    expect(await settledAlarm(stub)).toBeNull();
  });

  it("arms its alarm for a scheduled command and runs it once the clock gets there", async () => {
    const { stub, store } = open();
    await store.commands.placeOrder({ orderId: "o-2", total: 7, customer: "ada" });
    await runAlarm(stub);
    const before = Date.now();
    const scheduled = await store.commands.archiveOrder({ orderId: "o-2" }, { delay: "10m" });
    expect(scheduled).toMatchObject({ scheduled: true });
    const armed = await alarmOf(stub);
    expect(armed).toBeGreaterThanOrEqual(before + 600_000 - 1_000);
    expect(armed).toBeLessThanOrEqual(Date.now() + 600_000 + 1_000);

    await runAlarm(stub);
    expect(await store.queries.getOrder({ orderId: "o-2" })).toMatchObject({ status: "placed" });
    clock.advance(600_000);
    await runAlarm(stub);
    expect(await store.queries.getOrder({ orderId: "o-2" })).toMatchObject({ status: "archived" });
    expect(await settledAlarm(stub)).toBeNull();
  });

  it("runs a process step, its deadline and the policy after it, each committed whole in the object", async () => {
    const stub = env.PROCESS_STORE.get(env.PROCESS_STORE.newUniqueId());
    const store = connect<typeof processRegistry>(stub);
    const lifecycle = () =>
      runInDurableObject(stub as unknown as DurableObjectStub, (_instance, state) =>
        state.storage.sql
          .exec(
            `SELECT "type" FROM "bounda_events" WHERE "aggregate_type" = 'process:order.settlement' ORDER BY "position"`,
          )
          .toArray()
          .map((row) => row.type),
      );
    const before = Date.now();
    await store.commands.placeOrder({ orderId: "o-1", total: 42, customer: "ada" });
    await runAlarm(stub);
    expect(await lifecycle()).toEqual(["ProcessStarted", "ProcessHandled"]);
    const armed = await alarmOf(stub);
    expect(armed).toBeGreaterThanOrEqual(before + 3_600_000 - 1_000);
    expect(armed).toBeLessThanOrEqual(Date.now() + 3_600_000 + 1_000);

    clock.advance(3_600_000);
    await runAlarm(stub);
    expect(await store.queries.getOrder({ orderId: "o-1" })).toMatchObject({ status: "archived" });
    expect(await lifecycle()).toEqual([
      "ProcessStarted",
      "ProcessHandled",
      "ProcessDeadlineReached",
      "ProcessCompleted",
    ]);
    expect((await store.getLag()).maxLag).toBe(0);
    expect(await settledAlarm(stub)).toBeNull();
  });

  it("reads its global stream by position, process lifecycle events included", async () => {
    const stub = env.PROCESS_STORE.get(env.PROCESS_STORE.newUniqueId());
    const store = connect<typeof processRegistry>(stub);
    await store.commands.placeOrder({ orderId: "o-1", total: 42, customer: "ada" });
    await runAlarm(stub);

    const events = await store.events.read();
    expect(events.map((event) => [event.position, event.aggregateType, event.type])).toEqual([
      [1, "order", "OrderPlaced"],
      [2, "process:order.settlement", "ProcessStarted"],
      [3, "process:order.settlement", "ProcessHandled"],
    ]);
    expect(events[0]).toMatchObject({
      aggregateId: "o-1",
      payload: { total: 42, customer: "ada" },
      metadata: { schemaVersion: 1, system: false },
    });
    expect(events[2]?.metadata.causationId).toBe(events[0]?.id);
    expect(await store.events.read({ after: 1, limit: 1 })).toEqual(events.slice(1, 2));
    const refused = await rejection(store.events.read({ limit: 1_001 }));
    expect(refused).toMatchObject({ name: "ValidationError", code: "VALIDATION_FAILED" });
    expect(Reflect.get(refused, "issues")).toEqual([
      { path: ["limit"], message: "Expected a whole number from 1 to 1000" },
    ]);
  });

  it("returns the domain's refusals and names what it does not know", async () => {
    const { stub, store } = open();
    await store.commands.placeOrder({ orderId: "o-3", total: 1, customer: "ada" });
    const refused = await rejection(
      store.commands.placeOrder({ orderId: "o-3", total: 1, customer: "ada" }),
    );
    expect(refused).toMatchObject({
      name: "DomainError",
      message: "Order already placed",
      rejected: "AlreadyPlaced",
    });
    expect(refused.code).toBe("DOMAIN_ERROR");
    expect(await stub.command("nope")).toEqual({
      ok: false,
      refusal: { name: "NotFoundError", message: 'Unknown command "nope"', code: "NOT_FOUND" },
    });
    const unknownQuery = Reflect.get(store.queries, "nope") as (
      payload: unknown,
    ) => Promise<unknown>;
    expect(await rejection(unknownQuery({}))).toMatchObject({
      name: "NotFoundError",
      message: 'Unknown query "nope"',
      code: "NOT_FOUND",
    });
    const invalid = await rejection(store.commands.placeOrder({ orderId: "o-9" } as never));
    expect(invalid).toMatchObject({ name: "ValidationError", code: "VALIDATION_FAILED" });
    expect(Reflect.get(invalid, "issues")).toEqual(expect.arrayContaining([expect.any(Object)]));
  });

  it("records over RPC each call that changes personal data, as whoever called, naming no one", async () => {
    const stub = sliced();
    const store = connect<typeof registry>(stub);
    await store.commands.placeOrder({ orderId: "o-1", total: 7, customer: "ada", note: "no bell" });
    logs.info.length = 0;
    const dpo = store.as("dpo-1");
    await dpo.restrict("ada", { ground: "accuracy-contested" });
    await dpo.unrestrict("ada", { notice: "given" });
    expect(await rejection(dpo.forget(""))).toMatchObject({ code: "VALIDATION_FAILED" });
    await dpo.forget("ada");
    await dpo.forgetTenant(stub.id.toString(), { despiteLegalObligations: true });
    const records = logs.info.flatMap(([message, fields]) =>
      message === "personal data accessed" &&
      (fields as { operation: string }).operation !== "recipientNotice"
        ? [fields as { operation: string; actor: string; persons: unknown; outcome: string }]
        : [],
    );
    expect(
      records.map(({ operation, actor, persons, outcome }) => [operation, actor, persons, outcome]),
    ).toEqual([
      ["restrict", "dpo-1", [], "ok"],
      ["unrestrict", "dpo-1", [], "ok"],
      ["forget", "dpo-1", [], "refused"],
      ["forget", "dpo-1", [], "ok"],
      ["forgetTenant", "dpo-1", [], "ok"],
    ]);
  });

  it("records on its alarm, once the call's claim ran out, a forgetting whose call died once it destroyed the key", async () => {
    const stub = sliced();
    const store = connect<typeof registry>(stub);
    await store.commands.placeOrder({ orderId: "o-1", total: 7, customer: "ada", note: "no bell" });
    // As a call whose process died once it destroyed the key, holding the record for a while.
    const key = `bounda/tenant-keys/${stub.id.toString()}`;
    const stored = (await env.TENANT_KEYS.get(key, "json")) as {
      readonly revision: number;
      readonly record: string;
    };
    const { files: _, ...record } = JSON.parse(stored.record) as Record<string, unknown>;
    const at = clock.now();
    const heldUntil = new Date(at.getTime() + UNWRAPPED_KEY_TTL_MS + 60_000);
    await env.TENANT_KEYS.put(
      key,
      JSON.stringify({
        revision: stored.revision + 1,
        record: JSON.stringify({
          ...record,
          keys: [],
          forgotten: {
            at: at.toISOString(),
            eventId: "e-dead",
            unrecorded: {
              actor: "dpo-1",
              claimedBy: "dead",
              claimedUntil: heldUntil.toISOString(),
            },
          },
        }),
      }),
    );
    // The object reads its key again and finds the tenant forgotten.
    clock.advance(UNWRAPPED_KEY_TTL_MS);
    logs.info.length = 0;
    expect(
      await rejection(
        store.commands.placeOrder({ orderId: "o-2", total: 1, customer: "bob", note: "x" }),
      ),
    ).toMatchObject({ code: "TENANT_FORGOTTEN" });
    const forgettings = () =>
      logs.info.flatMap(([message, fields]) =>
        message === "personal data accessed" &&
        (fields as { operation: string }).operation === "forgetTenant"
          ? [fields]
          : [],
      );
    await runAlarm(stub);
    expect(forgettings()).toEqual([]);
    // Armed, so the object wakes for it asleep.
    expect(
      await runInDurableObject(stub, (_object, state) => state.storage.getAlarm()),
    ).not.toBeNull();
    clock.advance(60_000);
    for (let pass = 0; pass < 5; pass += 1) await runAlarm(stub);
    expect(forgettings()).toEqual([
      expect.objectContaining({
        actor: "dpo-1",
        outcome: "ok",
        detail: expect.objectContaining({ eventId: "e-dead", takenOver: true }),
      }),
    ]);
  });

  it("acts as the actor connect(...).as() sends, on the events of its commands and of forget", async () => {
    const { stub, store } = open();
    const user = store.as("user-1");
    await user.commands.placeOrder({ orderId: "o-1", total: 42, customer: "ada" });
    await store.as("dpo-1").forget("ada");
    await store.commands.placeOrder({ orderId: "o-2", total: 1, customer: "bob" });
    const actors = (await store.events.read()).map((event) => [
      event.type,
      event.metadata.actor ?? null,
    ]);
    expect(actors).toEqual([
      ["OrderPlaced", "user-1"],
      ["PersonalDataForgotten", "dpo-1"],
      ["OrderPlaced", null],
    ]);
    expect(await stub.command("placeOrder", {}, undefined, undefined, "")).toMatchObject({
      ok: false,
      refusal: { code: "VALIDATION_FAILED" },
    });
  });

  it("records in the host log a command or query it does not know, an actor as refuses, and a call its forgotten tenant refuses", async () => {
    const stub = sliced();
    const tenant = stub.id.toString();
    logs.info.length = 0;
    expect(await stub.command("nope", {}, undefined, undefined, "user-1")).toMatchObject({
      ok: false,
      refusal: { code: "NOT_FOUND" },
    });
    expect(await stub.query("nope", {}, "user-1")).toMatchObject({
      ok: false,
      refusal: { code: "NOT_FOUND" },
    });
    expect(await stub.query("getOrder", { orderId: "o-1" }, "")).toMatchObject({
      ok: false,
      refusal: { code: "VALIDATION_FAILED" },
    });
    expect(await stub.listDeadLetters(undefined, "")).toMatchObject({
      ok: false,
      refusal: { code: "VALIDATION_FAILED" },
    });
    const store = connect<typeof registry>(stub);
    await store.forgetTenant(tenant, { despiteLegalObligations: true });
    await expect(
      store.as("dpo").commands.placeOrder({ orderId: "o-1", total: 1, customer: "ada" }),
    ).rejects.toMatchObject({ code: "TENANT_FORGOTTEN" });
    const refused = logs.info.flatMap(([message, fields]) =>
      message === "request refused" ? [fields] : [],
    );
    const refusal = (reason: string, target: string | null, actor: string | null) => ({
      at: expect.any(String),
      tenant,
      reason,
      target,
      actor,
    });
    expect(refused).toEqual([
      refusal("unknown-command", "commands.nope", "user-1"),
      refusal("unknown-query", "queries.nope", "user-1"),
      refusal("actor-invalid", null, null),
      refusal("actor-invalid", null, null),
      refusal("tenant-forgotten", "commands.placeOrder", "dpo"),
    ]);
  });

  it("reports its status and keeps a projection's last failure, opened through a recorded call", async () => {
    const { store } = open();
    outage.projection = true;
    await store.commands.placeOrder({ orderId: "o-1", total: 5, customer: "ada", note: "x" });
    outage.projection = false;
    const status = await store.status();
    expect(status.schema).toEqual([
      { database: "storage", scope: "storage", version: 25, latest: 25 },
      { database: "storage", scope: "checkpoints", version: 6, latest: 6 },
    ]);
    expect(status.subscriberFailures).toContainEqual(
      expect.objectContaining({
        subscriber: "projection:orders",
        errorName: "Error",
        current: true,
      }),
    );
    expect(JSON.stringify(status)).not.toContain("projection is down");
    const [failure] = await store.as("ops-1").subscriberFailures.list();
    expect(failure).toMatchObject({
      subscriber: "projection:orders",
      errorMessage: "projection is down",
    });
    expect(await store.subscriberFailures.get("projection:orders")).toMatchObject({
      errorMessage: "projection is down",
    });
    expect(await store.subscriberFailures.get("projection:nothing")).toBeNull();
  });

  it("dead-letters a failing policy and lets it be discarded", async () => {
    const { stub, store } = open();
    await store.commands.placeOrder({ orderId: "fail-1", total: 3, customer: "ada" });
    await store.commands.payOrder({ orderId: "fail-1" });
    await runAlarm(stub);
    const [letter] = await store.deadLetters.list();
    expect(letter).toMatchObject({ kind: "policy", handler: "order.archiveOnOrderPaid" });
    expect(await rejection(store.deadLetters.retry(letter?.id ?? ""))).toMatchObject({
      message: "archive is down",
    });
    expect(await store.deadLetters.discard(letter?.id ?? "")).toMatchObject({
      status: "discarded",
    });
    expect(await store.deadLetters.list({ status: "failed" })).toEqual([]);
  });

  it("rebuilds a read model from the object's stream, leaving no alarm when nothing is pending", async () => {
    const { stub, store } = open();
    await store.commands.placeOrder({ orderId: "o-4", total: 5, customer: "ada" });
    await store.commands.payOrder({ orderId: "o-4" });
    await runAlarm(stub);
    // In one event of the object, an alarm the rebuild armed cannot run before it is read.
    const rebuilt = await runInDurableObject(stub, async (instance, state) => ({
      outcome: await instance.rebuildReadModel("orders"),
      alarm: await state.storage.getAlarm(),
    }));
    expect(rebuilt).toEqual({
      outcome: { ok: true, value: { events: 3, position: 3, done: true } },
      alarm: null,
    });
    expect(await store.queries.getOrder({ orderId: "o-4" })).toMatchObject({ status: "archived" });
  });

  it("refuses a call that arrives before its app is ready, and answers once it is", async () => {
    const stub = env.BARE.get(env.BARE.newUniqueId());
    const answers = await runInDurableObject(stub, async (_instance, state) => {
      const object = new QuietStore(state, env);
      const early = await object.query("getOrder", { orderId: "o-1" });
      let ready = await object.query("getOrder", { orderId: "o-1" });
      for (let round = 0; round < 100 && !ready.ok; round += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        ready = await object.query("getOrder", { orderId: "o-1" });
      }
      return { early, ready };
    });
    expect(answers).toEqual({
      early: {
        ok: false,
        refusal: {
          name: "ConfigurationError",
          code: "INVALID_CONFIGURATION",
          message: "The Bounda app is not ready",
        },
      },
      ready: { ok: true, value: null },
    });
  });

  it("assigns the ids of the generator it is given", async () => {
    const store = connect<typeof quietRegistry>(sliced());
    const placed = await store.commands.placeOrder({ orderId: "o-1", total: 1, customer: "ada" });
    expect(placed.eventIds).toEqual([expect.stringMatching(/^sliced-\d+$/)]);
  });

  it("arms its alarm at once after a request that leaves its policies behind", async () => {
    const before = Date.now();
    const armed = await runInDurableObject(fresh(), async (instance, state) => {
      await instance.command("placeOrder", { orderId: "o-1", total: 1, customer: "ada" });
      await instance.rebuildReadModel("orders");
      return state.storage.getAlarm();
    });
    expect(armed).toBeGreaterThanOrEqual(before);
    expect(armed).toBeLessThanOrEqual(Date.now());
  });

  it("arms its alarm at once after retrying a dead letter, and runs what the retry dispatched", async () => {
    const { stub, store } = open();
    await store.commands.placeOrder({ orderId: "fail-2", total: 3, customer: "ada" });
    await store.commands.payOrder({ orderId: "fail-2" });
    await runAlarm(stub);
    const [letter] = await store.deadLetters.list();
    outage.archive = false;
    const before = Date.now();
    const retried = await runInDurableObject(stub, async (instance, state) => ({
      outcome: await instance.retryDeadLetter(letter?.id ?? ""),
      alarm: await state.storage.getAlarm(),
    }));
    expect(retried.outcome).toMatchObject({ ok: true, value: { status: "retried" } });
    expect(retried.alarm).toBeGreaterThanOrEqual(before);
    expect(retried.alarm).toBeLessThanOrEqual(Date.now());
    await runAlarm(stub);
    expect(await store.queries.getOrder({ orderId: "fail-2" })).toMatchObject({
      status: "archived",
    });
  });

  it("waits at least a second before retrying a policy that failed in its alarm", async () => {
    const { stub, store } = open();
    await store.commands.placeOrder({ orderId: "flaky-1", total: 3, customer: "ada" });
    await store.commands.payOrder({ orderId: "flaky-1" });
    const before = Date.now();
    const armed = await runInDurableObject(stub, async (instance, state) => {
      await instance.alarm();
      return state.storage.getAlarm();
    });
    expect(armed).toBeGreaterThanOrEqual(before + 1_000);
    expect(armed).toBeLessThanOrEqual(Date.now() + 1_000);
    expect((await store.getLag()).maxLag).toBeGreaterThan(0);
  });

  it("yields after its passes per alarm and wakes itself again for the rest", async () => {
    const seen = await runInDurableObject(sliced(), async (instance, state) => {
      for (const orderId of ["o-1", "o-2"]) {
        await instance.command(
          "placeOrder",
          { orderId, total: 1, customer: "ada" },
          undefined,
          "eventual",
        );
      }
      const before = Date.now();
      await instance.alarm();
      return {
        before,
        first: await instance.query("getOrder", { orderId: "o-1" }),
        second: await instance.query("getOrder", { orderId: "o-2" }),
        alarm: await state.storage.getAlarm(),
      };
    });
    expect(seen.first).toMatchObject({ ok: true, value: { status: "placed" } });
    expect(seen.second).toEqual({ ok: true, value: null });
    expect(seen.alarm).toBeGreaterThanOrEqual(seen.before);
    expect(seen.alarm).toBeLessThanOrEqual(Date.now());
  });

  it("runs a rebuild one slice per alarm, logging each, and waking at once for the next", async () => {
    const seen = await runInDurableObject(sliced(), async (instance, state) => {
      for (const orderId of ["o-1", "o-2", "o-3"]) {
        await instance.command("placeOrder", { orderId, total: 5, customer: "ada" });
      }
      await backfilled(instance);
      logs.info.length = 0;
      const before = Date.now();
      const started = await instance.rebuildReadModel("orders");
      const alarms = [await state.storage.getAlarm()];
      for (let slice = 0; slice < 3; slice += 1) {
        await instance.alarm();
        alarms.push(await state.storage.getAlarm());
      }
      return { before, started, alarms };
    });
    expect(seen.started).toEqual({ ok: true, value: { events: 1, position: 1, done: false } });
    const last = seen.alarms.pop();
    for (const alarm of seen.alarms) {
      expect(alarm).toBeGreaterThanOrEqual(seen.before);
      expect(alarm).toBeLessThanOrEqual(Date.now());
    }
    expect(last).toBeNull();
    expect(objectLogs(logs.info)).toEqual([
      ["bounda rebuild continues", { readModel: "orders", position: 2 }],
      ["bounda rebuild continues", { readModel: "orders", position: 3 }],
      ["bounda rebuild finished", { readModel: "orders", position: 3 }],
    ]);
    expect(objectLogs(logs.error)).toEqual([]);
  });

  it("aborts a rebuild whose slice failed, keeping its live table, and holds the others a second", async () => {
    const stub = sliced();
    const store = connect<typeof quietRegistry>(stub);
    for (const orderId of ["o-1", "o-2", "o-3"]) {
      await store.commands.placeOrder({ orderId, total: 5, customer: "ada" });
    }
    const failed = await runInDurableObject(stub, async (instance, state) => {
      await backfilled(instance);
      logs.info.length = 0;
      await instance.rebuildReadModel("orders");
      await instance.rebuildReadModel("customers");
      outage.projection = true;
      const before = Date.now();
      await instance.alarm();
      return { before, alarm: await state.storage.getAlarm() };
    });
    expect(failed.alarm).toBeGreaterThanOrEqual(failed.before + 1_000);
    expect(failed.alarm).toBeLessThanOrEqual(Date.now() + 1_000);
    expect(objectLogs(logs.error)).toEqual([
      ["bounda rebuild slice failed", { readModel: "orders", errorName: "Error" }],
    ]);
    expect(objectLogs(logs.info)).toEqual([
      ["bounda rebuild continues", { readModel: "customers", position: 2 }],
    ]);
    outage.projection = false;
    expect(await store.queries.getOrder({ orderId: "o-3" })).toMatchObject({ status: "placed" });
    expect(await store.rebuildReadModel("orders")).toEqual({ events: 1, position: 1, done: false });
  });

  it("logs every step of an alarm that cannot reach its storage, without throwing", async () => {
    await runInDurableObject(sliced(), async (instance, state) => {
      await instance.command("placeOrder", { orderId: "o-1", total: 5, customer: "ada" });
      const tables = state.storage.sql
        .exec(`SELECT "name" FROM sqlite_master WHERE "type" = 'table' AND "name" LIKE 'bounda_%'`)
        .toArray();
      for (const { name } of tables) state.storage.sql.exec(`DROP TABLE "${String(name)}"`);
      await instance.alarm();
    });
    expect(objectLogs(logs.error)).toEqual([
      ["bounda rebuilds could not be listed", { errorName: "Error" }],
      ["bounda alarm failed; it will be retried", { errorName: "Error" }],
      ["bounda alarm could not re-arm", { errorName: "Error" }],
    ]);
  });

  it("rebuilds in slices through its alarm, serving the live table until the last one", async () => {
    const stub = env.SLICED_STORE.get(env.SLICED_STORE.newUniqueId());
    const store = connect<typeof quietRegistry>(stub);
    for (const orderId of ["o-1", "o-2", "o-3"]) {
      await store.commands.placeOrder({ orderId, total: 5, customer: "ada" });
    }
    const progress = () =>
      runInDurableObject(stub as unknown as DurableObjectStub, (_instance, state) =>
        state.storage.sql
          .exec(`SELECT "subscriber" FROM bounda_checkpoints WHERE "subscriber" LIKE 'rebuild:%'`)
          .toArray(),
      );

    expect(await store.rebuildReadModel("orders")).toEqual({ events: 1, position: 1, done: false });
    expect(await store.queries.getOrder({ orderId: "o-3" })).toMatchObject({ status: "placed" });
    for (let round = 0; round < 50 && (await progress()).length > 0; round += 1) {
      await runAlarm(stub);
    }
    expect(await progress()).toEqual([]);
    expect(await settledAlarm(stub)).toBeNull();
    expect(await store.queries.getOrder({ orderId: "o-3" })).toMatchObject({ status: "placed" });
    expect((await store.getLag()).maxLag).toBe(0);
  });

  it("goes on in its alarm with the rebuild a read was refused for", async () => {
    const stub = env.SLICED_STORE.get(env.SLICED_STORE.newUniqueId());
    const store = connect<typeof slicedRegistry>(stub);
    for (let order = 0; order < 12; order += 1) {
      await store.commands.placeOrder({ orderId: `o-${order}`, total: 5, customer: "ada" });
    }
    await runInDurableObject(stub, async (instance, state) => {
      holdAlarm(state.storage);
      await backfilled(instance);
      await instance.alarm();
      expect(await state.storage.getAlarm()).toBeNull();
      // As opening a table from before its rows said whom they were copied from does.
      state.storage.sql.exec(
        `INSERT INTO bounda_checkpoints ("subscriber", "position") VALUES ('read-model:unsourced:customers', 1)`,
      );
      expect(await instance.query("getCustomer", { customer: "ada" })).toMatchObject({
        ok: false,
        refusal: { code: "READ_MODEL_RESTORING" },
      });
      expect(await state.storage.getAlarm()).not.toBeNull();
      await instance.freezeTenant(state.id.toString());
      expect(await instance.query("getCustomer", { customer: "ada" })).toMatchObject({
        ok: false,
        refusal: { code: "TENANT_FROZEN" },
      });
      expect(await state.storage.getAlarm()).toBeNull();
      await instance.unfreezeTenant(state.id.toString());
      for (let alarms = 0; alarms < 50 && (await state.storage.getAlarm()) !== null; alarms += 1) {
        await instance.alarm();
      }
      expect(
        state.storage.sql
          .exec(
            `SELECT "position" FROM bounda_checkpoints WHERE "subscriber" = 'read-model:unsourced:customers'`,
          )
          .toArray(),
      ).toEqual([{ position: 0 }]);
      expect(await instance.query("getCustomer", { customer: "ada" })).toMatchObject({
        ok: true,
        value: { lastOrderId: "o-11" },
      });
    });
  });

  it("keeps each object's store to itself", async () => {
    const first = open(env.STORE.get(env.STORE.idFromName("tenant-a"))).store;
    const second = open(env.STORE.get(env.STORE.idFromName("tenant-b"))).store;
    await first.commands.placeOrder({ orderId: "o-1", total: 1, customer: "ada" });
    expect(await second.queries.getOrder({ orderId: "o-1" })).toBeNull();
    await second.commands.placeOrder({ orderId: "o-1", total: 2, customer: "grace" });
    expect(await first.queries.getOrder({ orderId: "o-1" })).toMatchObject({ total: 1 });
  });
});

describe("a Bounda Durable Object on a registry an older bounda generate wrote", () => {
  it("refuses to start, so that no module runs unchecked", async () => {
    const stub = env.OLDER_STORE.get(env.OLDER_STORE.idFromName("older"));
    await expect(
      connect<typeof quietRegistry>(stub).commands.placeOrder({
        orderId: "o-1",
        total: 7,
        customer: "ada",
      }),
    ).rejects.toThrow(".bounda/ was written by an older bounda generate: run bounda generate");
  });
});

describe("configForObject", () => {
  it("replaces cloudflare() definitions with the object's storage and keeps anything else", async () => {
    await runInDurableObject(fresh() as unknown as DurableObjectStub, async (_instance, state) => {
      const other = createSqliteAdapter({
        name: "elsewhere",
        options: {},
        tablePrefix: "x_",
        acquire: () => {
          throw new Error("never opened here");
        },
        release: async () => {},
      });
      const resolved = configForObject(
        {
          storage: cloudflare({ tablePrefix: "app_" }),
          readModels: { shared: cloudflare(), remote: other },
        },
        state.storage,
      );
      expect(resolved.storage).toMatchObject({
        name: "cloudflare",
        options: { tablePrefix: "app_" },
      });
      expect(resolved.storage).toHaveProperty("createStorage");
      expect(resolved.readModels?.shared).toHaveProperty("createStorage");
      expect(resolved.readModels?.remote).toBe(other);
      expect(configForObject({ storage: cloudflare() }, state.storage)).not.toHaveProperty(
        "readModels",
      );
    });
  });

  it("keeps the jurisdiction as the location of the object's storage and read models", async () => {
    await runInDurableObject(fresh() as unknown as DurableObjectStub, async (_instance, state) => {
      const eu = cloudflare({ jurisdiction: "eu" });
      const resolved = configForObject({ storage: eu, readModels: { shared: eu } }, state.storage);
      expect(resolved.storage.location).toBe("eu");
      expect(resolved.readModels?.shared?.location).toBe("eu");
      expect(configForObject({ storage: cloudflare() }, state.storage).storage).not.toHaveProperty(
        "location",
      );
    });
  });

  it("leaves an object without keys to no tenant, since it may start under its name or its id", async () => {
    await runInDurableObject(fresh() as unknown as DurableObjectStub, async (_instance, state) => {
      const start = async (tenant: string) => {
        const app = await createApp({
          registry: { aggregates: {}, readModels: {} },
          config: configForObject({ storage: cloudflare({ tablePrefix: "un_" }) }, state.storage),
          tenant,
        });
        await app.stop();
      };
      await start(state.id.toString());
      await start("acme");
      expect(state.storage.sql.exec("SELECT * FROM un_tenancy").toArray()).toEqual([]);
    });
  });

  it("refuses a storage that is not cloudflare()", async () => {
    await runInDurableObject(fresh() as unknown as DurableObjectStub, async (_instance, state) => {
      expect(() =>
        configForObject(
          { storage: { kind: "bounda-adapter", name: "sqlite", options: {} } },
          state.storage,
        ),
      ).toThrow('set storage to cloudflare(), not "sqlite"');
    });
  });
});

describe("BOUNDA_ERROR_TEXT", () => {
  // An object built in the context of an empty one, so it reads the environment the test hands it.
  const failingAlarmWith = async (
    variables: Readonly<Record<string, string>>,
    runtime: { readonly telemetry?: { readonly errorText: "omit" | "include" } } = {
      telemetry: { errorText: "omit" },
    },
  ) =>
    runInDurableObject(env.BARE.get(env.BARE.newUniqueId()), async (_bare, state) => {
      const Store = createBoundaObject({
        registry: quietRegistry,
        config: {
          storage: cloudflare(),
          runtime: {
            ...runtime,
            personalData: {
              keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY" }),
              tenantKeys: kvTenantKeys({ binding: "TENANT_KEYS" }),
              forgetLedger: { store: memory() },
            },
          },
        },
        clock,
        logger: recordingLogger,
      });
      const store = new Store(state, { ...env, ...variables } as Cloudflare.Env);
      await vi.waitFor(async () => expect((await store.lag()).ok).toBe(true));
      const tables = state.storage.sql
        .exec(`SELECT "name" FROM sqlite_master WHERE "type" = 'table' AND "name" LIKE 'bounda_%'`)
        .toArray();
      for (const { name } of tables) state.storage.sql.exec(`DROP TABLE "${String(name)}"`);
      logs.error.length = 0;
      await store.alarm();
      return objectLogs(logs.error)[0];
    });

  it("logs the text of the object's errors when its environment includes it, over the configuration", async () => {
    expect(await failingAlarmWith({ BOUNDA_ERROR_TEXT: "include" })).toEqual([
      "bounda rebuilds could not be listed",
      {
        errorName: "Error",
        errorMessage: expect.stringContaining("no such table"),
        errorStack: expect.any(String),
      },
    ]);
    expect(await failingAlarmWith({})).toEqual([
      "bounda rebuilds could not be listed",
      { errorName: "Error" },
    ]);
    expect(
      await failingAlarmWith(
        { BOUNDA_ERROR_TEXT: "omit" },
        { telemetry: { errorText: "include" } },
      ),
    ).toEqual(["bounda rebuilds could not be listed", { errorName: "Error" }]);
    expect(await failingAlarmWith({}, { telemetry: { errorText: "include" } })).toMatchObject([
      "bounda rebuilds could not be listed",
      { errorMessage: expect.stringContaining("no such table") },
    ]);
    expect(await failingAlarmWith({ BOUNDA_ERROR_TEXT: "include" }, {})).toMatchObject([
      "bounda rebuilds could not be listed",
      { errorMessage: expect.stringContaining("no such table") },
    ]);
  });
});
