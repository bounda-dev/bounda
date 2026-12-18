import { describe, expect, it } from "vitest";
import { silentLogger } from "../../contracts/logger.ts";
import { fieldBuilder as f } from "../../modules/view.ts";
import type { Adapter } from "../adapter.ts";
import type { InspectedTable } from "../storage/inspection.ts";
import { DEFAULT_PERSONAL_CATEGORY } from "../storage/personal-key-store.ts";
import { storedFields } from "../storage/sealed-fields.ts";
import { pendingEvent, testAnswer, testCommand, testContext, testDeadLetter } from "./fixtures.ts";
import { type ContractRow, contractFields } from "./table.contract.ts";

export interface InspectionContractArgs {
  /**
   * An adapter over an empty database, with the default table prefix.
   */
  readonly create: () => Promise<Adapter>;
}

export interface InspectionContractFunction {
  (args: InspectionContractArgs): void;
}

const tableOf = (tables: readonly InspectedTable[], name: string): InspectedTable => {
  const table = tables.find((candidate) => candidate.name === name);
  if (table === undefined) throw new Error(`no table ${name} in ${tables.map((t) => t.name)}`);
  return table;
};

/**
 * The behaviour every adapter's `inspect` must exhibit. Call it inside a `describe` of the
 * adapter's test file.
 */
export const inspectionContract: InspectionContractFunction = ({ create }) => {
  describe("inspection contract", () => {
    it("finds no row before anything is written", async () => {
      const adapter = await create();
      for (const table of await adapter.inspect()) expect(table.rows).toEqual([]);
    });

    it("reads the storage's tables whole, as stored, each row named by columns it holds", async () => {
      const adapter = await create();
      const storage = await adapter.createStorage();
      const now = new Date("2026-01-01T00:00:00.000Z");
      await storage.eventStore.append({
        aggregateType: "order",
        aggregateId: "o-1",
        expectedVersion: 0,
        events: [pendingEvent({ aggregateId: "o-1", version: 1, payload: { note: "ring twice" } })],
      });
      await storage.eventStore.recordMarks({
        marks: [{ aggregateType: "order", type: "OrderPlaced", fingerprint: "f-1", marks: null }],
        at: now.toISOString(),
      });
      await storage.eventStore.recordLineage({
        names: [
          {
            kind: "event",
            scope: "order",
            name: "OrderPlaced",
            identity: "OrderPlaced",
            role: "current",
          },
        ],
      });
      await storage.personalKeys.add("c-2", DEFAULT_PERSONAL_CATEGORY, {
        key: "a2V5Mg==",
        fingerprint: "ZnAy",
        kid: null,
      });
      await storage.personalKeys.add("c-1", DEFAULT_PERSONAL_CATEGORY, {
        key: "a2V5",
        fingerprint: "ZnA=",
        kid: null,
      });
      await storage.indexKeys.add({ key: "aW5kZXg=", fingerprint: "aWZw", kid: null }, now);
      await storage.checkpointStore.set("orders", 1);
      await storage.inboxLedger.tryClaim({ handler: "order.p", eventId: "e1", now, leaseMs: 1 });
      await storage.scheduler.schedule({
        dedupeKey: "command:c1",
        command: testCommand("1"),
        executeAt: now,
        scheduledAt: now,
        context: testContext,
      });
      await storage.deadLetterStore.add(testDeadLetter("dl-1"));
      await storage.idempotencyStore.put({
        key: "idem-1",
        answer: testAnswer("1"),
        expiresAt: new Date(now.getTime() + 60_000).toISOString(),
        persons: [],
        now,
      });
      await storage.persons.restrict("c-1", {
        ground: "accuracy-contested",
        categories: null,
        since: now,
        by: "r-1",
      });
      await storage.snapshotStore.put({
        aggregateType: "order",
        aggregateId: "o-1",
        version: 1,
        fingerprint: "abc",
        state: "{}",
        persons: [],
      });
      await storage.subscriberFailures.record({
        subscriber: "projection:orders",
        position: 1,
        eventId: "e-1",
        eventType: "OrderPlaced",
        person: null,
        errorName: "Error",
        errorMessage: "boom",
        failedAt: now.toISOString(),
      });
      const tables = await adapter.inspect();
      for (const { name } of tables) expect(name.startsWith("bounda_")).toBe(true);
      for (const [name, store] of [
        ["bounda_events", "events"],
        ["bounda_event_types", "eventTypes"],
        ["bounda_event_marks", "eventMarks"],
        ["bounda_lineage_names", "lineageNames"],
        ["bounda_checkpoints", "checkpoints"],
        ["bounda_inbox", "inbox"],
        ["bounda_scheduled_commands", "scheduledCommands"],
        ["bounda_dead_letters", "deadLetters"],
        ["bounda_idempotency_keys", "idempotencyKeys"],
        ["bounda_personal_keys", "personalKeys"],
        ["bounda_personal_categories", "personalCategories"],
        ["bounda_index_keys", "indexKeys"],
        ["bounda_persons", "persons"],
        ["bounda_snapshots", "snapshots"],
        ["bounda_subscriber_failures", "subscriberFailures"],
      ] as const) {
        const table = tableOf(tables, name);
        expect(table.store, name).toBe(store);
        expect(table.rows.length, name).toBeGreaterThan(0);
        expect(table.key.length, name).toBeGreaterThan(0);
        for (const row of table.rows) {
          for (const column of table.key) expect(row[column], `${name}.${column}`).toBeDefined();
        }
        if (name !== "bounda_personal_keys" && name !== "bounda_index_keys") {
          expect(table.opaque, name).toEqual([]);
        }
      }
      // A versioned database keeps its schema's versions too, and names them.
      const versions = tables.find(({ name }) => name === "bounda_migrations");
      if (versions !== undefined) expect(versions.store).toBe("migrations");
      expect(tables.filter(({ store }) => store === null)).toEqual([]);
      // What a walk sealed under each set shows with it.
      for (const row of tableOf(tables, "bounda_event_marks").rows) {
        expect(row).toHaveProperty("sealed_through");
      }
      const events = tableOf(tables, "bounda_events");
      expect(events.key).toEqual(["position"]);
      expect(events.rows).toHaveLength(1);
      expect(JSON.stringify(events.rows)).toContain("ring twice");
      const keys = tableOf(tables, "bounda_personal_keys");
      expect([...keys.opaque].sort()).toEqual(["fingerprint", "key"]);
      expect([...tableOf(tables, "bounda_index_keys").opaque].sort()).toEqual([
        "fingerprint",
        "key",
      ]);
      expect(keys.rows.map((row) => [row.person, row.key])).toEqual([
        ["c-1", "a2V5"],
        ["c-2", "a2V5Mg=="],
      ]);
      await storage.close();
    });

    it("reads the counts of forgotten persons by recipient, a transfer or category of none as empty, and each disclosure's transfer as kept, none as empty, under a key that holds it", async () => {
      const adapter = await create();
      const storage = await adapter.createStorage();
      const transfer = {
        safeguard: "standard-contractual-clauses",
        article: "46(2)(c)",
        regime: "US",
        partialAdequacy: null,
      } as const;
      const text = JSON.stringify(transfer);
      const counted = {
        port: "customer.mailer",
        implementation: "mailchimp",
        recipient: "Mailchimp",
        kind: "processor",
        country: "US",
        transfer: null,
        status: "disclosed",
        category: null,
        persons: 1,
      } as const;
      await storage.recipients.countForgotten([
        counted,
        { ...counted, transfer, category: "contact", persons: 2 },
      ]);
      const identity = {
        port: "customer.mailer",
        implementation: "mailchimp",
        recipient: "Mailchimp",
        kind: "processor",
        country: "US",
      };
      await storage.recipients.disclose(
        [
          { ...identity, person: "c-1", transfer, category: "contact" },
          { ...identity, person: "c-2", transfer: null, category: "contact" },
        ],
        "2026-01-01T00:00:00.000Z",
      );
      const inspected = await adapter.inspect();
      const table = tableOf(inspected, "bounda_forgotten_recipients");
      expect(table.store).toBe("forgottenRecipients");
      expect([...table.key].sort()).toEqual(
        [
          "category",
          "country",
          "implementation",
          "kind",
          "port",
          "recipient",
          "status",
          "transfer",
        ].sort(),
      );
      expect(
        [...table.rows]
          .sort((a, b) => String(a.category).localeCompare(String(b.category)))
          .map((row) => ({ ...row, persons: Number(row.persons) })),
      ).toEqual([
        { ...counted, transfer: "", category: "" },
        { ...counted, transfer: text, category: "contact", persons: 2 },
      ]);
      const disclosures = tableOf(inspected, "bounda_disclosures");
      expect([...disclosures.key].sort()).toEqual(
        [
          "category",
          "country",
          "implementation",
          "kind",
          "person",
          "port",
          "recipient",
          "transfer",
        ].sort(),
      );
      expect(
        [...disclosures.rows]
          .sort((a, b) => String(a.person).localeCompare(String(b.person)))
          .map(({ person, transfer: kept }) => ({ person, transfer: kept })),
      ).toEqual([
        { person: "c-1", transfer: text },
        { person: "c-2", transfer: "" },
      ]);
      await storage.close();
    });

    it("reads a read model's rows, and those of its rebuild", async () => {
      const adapter = await create();
      const model = await adapter.createReadModel<ContractRow>({
        name: "orderSummary",
        fields: contractFields,
        logger: silentLogger,
      });
      await model.table.upsert({ orderId: "o-1", customerId: "c-1", status: "paid", total: 7 });
      const rebuild = await adapter.rebuildReadModel<ContractRow>({
        name: "orderSummary",
        fields: contractFields,
        logger: silentLogger,
        progress: "rebuild:orderSummary:1",
      });
      await rebuild.transact(async ({ table }) => {
        await table.upsert({ orderId: "o-2", customerId: "c-2", status: "new", total: 1 });
      });
      const tables = await adapter.inspect();
      const live = tableOf(tables, "bounda_rm_order_summary");
      expect(live.key).toHaveLength(1);
      expect(live.rows.map((row) => row[live.key[0] ?? ""])).toEqual(["o-1"]);
      expect(live.opaque).toEqual([]);
      expect(live.store).toBe("readModel");
      expect(tableOf(tables, "bounda_rm_order_summary__rebuild").store).toBe("readModel");
      expect(JSON.stringify(live.rows)).toContain("c-1");
      expect(JSON.stringify(tableOf(tables, "bounda_rm_order_summary__rebuild").rows)).toContain(
        "c-2",
      );
      await rebuild.abort();
      await model.close();
    });

    it("treats the key and blind index fields beside a read model's personal fields as opaque", async () => {
      const adapter = await create();
      const model = await adapter.createReadModel<Record<string, unknown>>({
        name: "customers",
        fields: storedFields({
          readModel: "customers",
          fields: {
            customerId: f.string().primaryKey().person(),
            email: f.string().personal().unique(),
            phone: f.string().optional().personal({ clear: true }),
          },
        }),
        logger: silentLogger,
      });
      await model.table.upsert({
        customerId: "c-1",
        email: '{"$personal":{}}',
        email__key: "a2V5",
        email__index: "aW5kZXg=",
        phone: "555",
        phone__key: "a2V5",
      });
      const customers = tableOf(await adapter.inspect(), "bounda_rm_customers");
      expect([...customers.opaque].sort()).toEqual(["email__index", "email__key", "phone__key"]);
      await model.close();
    });

    it("reads the copy of who is restricted and the position of each person in it", async () => {
      const adapter = await create();
      const model = await adapter.createReadModel<ContractRow>({
        name: "orderSummary",
        fields: contractFields,
        logger: silentLogger,
      });
      await model.transact({
        subscriber: "restrictions:orderSummary",
        wait: true,
        work: async ({ restrictedPersons }) => {
          await restrictedPersons.advance("c-1", 7);
          await restrictedPersons.request("c-1", [{ ground: "legal-claims", categories: null }]);
        },
      });
      const tables = await adapter.inspect();
      const positions = tableOf(tables, "bounda_restricted_positions");
      expect(positions).toMatchObject({ store: "restrictedPositions", key: ["person"] });
      // PostgreSQL hands a bigint out as text.
      expect(positions.rows.map(({ person, position }) => [person, Number(position)])).toEqual([
        ["c-1", 7],
      ]);
      expect(tableOf(tables, "bounda_restricted_persons")).toMatchObject({
        store: "restrictedPersons",
        rows: [{ person: "c-1", source: "legal-claims", category: "" }],
      });
      await model.close();
    });

    it("reads a forget ledger kept in its database", async () => {
      const adapter = await create();
      const opened = await adapter.createForgetLedger({ tenant: "t-1" });
      await opened.append([
        {
          personId: "c-1",
          eventId: "e-1",
          forgottenAt: "2026-11-07T12:00:00.000Z",
          categories: null,
          reason: "requested",
          fingerprints: [],
        },
      ]);
      const ledger = tableOf(await adapter.inspect(), "bounda_forget_ledger");
      const { rows } = ledger;
      expect(rows).toEqual([expect.objectContaining({ tenant: "t-1" })]);
      expect(ledger.key).toHaveLength(2);
      expect(ledger.store).toBe("forgetLedger");
      for (const column of ledger.key) expect(rows[0]?.[column]).toBeDefined();
      expect(JSON.stringify(rows)).toContain("e-1");
      await opened.close?.();
    });
  });
};
