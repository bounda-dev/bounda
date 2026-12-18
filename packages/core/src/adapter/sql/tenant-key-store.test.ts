import { describe, expect, it } from "vitest";
import { opaqueColumnsOf } from "../storage/inspection.ts";
import {
  createSqlTenantKeyStore,
  parseTenantKeyRecord,
  tenantKeyRecordText,
} from "./tenant-key-store.ts";

// A database that answers with `rows`, and a schema that fails `failures` times first.
const storeOver = (rows: readonly Record<string, unknown>[], failures = 0) => {
  let attempts = 0;
  let left = failures;
  const store = createSqlTenantKeyStore({
    db: { all: async () => rows, run: async () => undefined } as never,
    table: '"tenant_keys"',
    dialect: { placeholder: (index: number) => `?${index}` },
    ensureSchema: async () => {
      attempts += 1;
      if (left > 0) {
        left -= 1;
        throw new Error("the database is down");
      }
    },
    close: async () => undefined,
  });
  return { store, attempts: () => attempts };
};

describe("createSqlTenantKeyStore", () => {
  it("creates its table again on the next call after it failed to, and once it did, never again", async () => {
    const { store, attempts } = storeOver([], 1);
    await expect(store.get("acme")).rejects.toThrow("the database is down");
    expect(await store.get("acme")).toBeNull();
    expect(await store.list({ cursor: null, limit: 1 })).toEqual({ tenants: [], cursor: null });
    expect(attempts()).toBe(2);
  });

  it("tells its store by its adapter's kind and options, or by the storeId given instead", () => {
    const of = (more: object) =>
      createSqlTenantKeyStore({
        db: { all: async () => [], run: async () => undefined } as never,
        table: '"tenant_keys"',
        dialect: { placeholder: (index: number) => `?${index}` },
        ensureSchema: async () => undefined,
        close: async () => undefined,
        ...more,
      });
    const adapter = { name: "sqlite", options: { path: "keys.db" } };
    expect(of({ adapter }).storeId).toBeDefined();
    expect(of({ adapter }).storeId).toBe(of({ adapter: { ...adapter } }).storeId);
    expect(of({ adapter }).storeId).not.toBe(
      of({ adapter: { name: "sqlite", options: { path: "other.db" } } }).storeId,
    );
    const own = {};
    expect(of({ adapter, storeId: own }).storeId).toBe(own);
    expect("storeId" in of({})).toBe(false);
    // A memory adapter is a store of its own whatever its options: its stores give none.
    expect("storeId" in of({ adapter: { name: "memory", options: {} } })).toBe(false);
  });

  it("refuses a row it did not write, naming the column", async () => {
    await expect(storeOver([{ revision: 1, record: 1 }]).store.get("acme")).rejects.toThrow(
      new Error("A tenant key record holds no text in record"),
    );
    await expect(storeOver([{ tenant: 1 }]).store.list({ cursor: null, limit: 1 })).rejects.toThrow(
      new Error("A tenant key record holds no text in tenant"),
    );
  });
});

const version = {
  kid: "t-1",
  fingerprint: "fp",
  key: "wrapped",
  wrappedBy: "m-1",
  createdAt: "2026-01-01T00:00:00.000Z",
};

const record = { store: "s-1", keys: [version], forgotten: null };

const file = {
  database: "app.db",
  id: "f-1",
  key: "wrapped",
  wrappedBy: "t-1",
  createdAt: "2026-01-01T00:00:00.000Z",
};

describe("parseTenantKeyRecord", () => {
  it("reads back what tenantKeyRecordText wrote, forgotten or not", () => {
    expect(parseTenantKeyRecord(tenantKeyRecordText(record), 3)).toEqual({
      ...record,
      revision: 3,
    });
    const forgotten = { store: "s-1", keys: [], forgotten: { at: "2026-02-01", eventId: "e-1" } };
    expect(parseTenantKeyRecord(tenantKeyRecordText(forgotten), 4)).toEqual({
      ...forgotten,
      revision: 4,
    });
    const { forgotten: _, ...without } = record;
    expect(parseTenantKeyRecord(JSON.stringify(without), 1).forgotten).toBeNull();
    const frozen = { ...record, frozenAt: "2026-03-01T00:00:00.000Z" };
    expect(parseTenantKeyRecord(tenantKeyRecordText(frozen), 5)).toEqual({
      ...frozen,
      revision: 5,
    });
    expect(tenantKeyRecordText(record)).not.toContain("frozenAt");
    expect(parseTenantKeyRecord(JSON.stringify({ ...record, frozenAt: 1 }), 6)).not.toHaveProperty(
      "frozenAt",
    );
  });

  it("reads back a forgetting's record not yet in the access log, naming the field it lacks", () => {
    const unrecorded = {
      actor: "dpo-1",
      claimedBy: "i-1",
      claimedUntil: "2026-02-01T00:02:00.000Z",
    };
    const text = (record: object) =>
      JSON.stringify({
        store: "s-1",
        keys: [],
        forgotten: { at: "2026-02-01T00:00:00.000Z", eventId: "e-1", unrecorded: record },
      });
    expect(parseTenantKeyRecord(text(unrecorded), 1).forgotten?.unrecorded).toEqual(unrecorded);
    expect(
      parseTenantKeyRecord(text({ ...unrecorded, actor: null }), 1).forgotten?.unrecorded,
    ).toEqual({ ...unrecorded, actor: null });
    for (const field of ["actor", "claimedBy", "claimedUntil"]) {
      expect(() => parseTenantKeyRecord(text({ ...unrecorded, [field]: 7 }), 1)).toThrow(
        new Error(`A tenant key record holds no text in ${field}`),
      );
    }
  });

  it("reads back the declarations of recipients a frozen start left, and only what they hold", () => {
    const pending = {
      ...record,
      pendingRecipients: [
        {
          id: "d-1",
          renames: [{ from: { port: "customer.mailer" }, to: { port: "customer.newsletter" } }],
          ports: [
            { port: "customer.newsletter", implementation: "mailchimp", categories: ["contact"] },
          ],
          position: 3,
          at: "2026-03-01T00:00:00.000Z",
        },
        {
          id: "d-2",
          renames: [],
          ports: [{ port: "customer.crm", implementation: "mailchimp", categories: ["contact"] }],
          position: 4,
          at: "2026-03-02T00:00:00.000Z",
        },
      ],
    };
    expect(parseTenantKeyRecord(tenantKeyRecordText(pending), 2)).toEqual({
      ...pending,
      revision: 2,
    });
    expect(tenantKeyRecordText(record)).not.toContain("pendingRecipients");
    const extra = {
      ...record,
      pendingRecipients: [
        {
          ...pending.pendingRecipients[0],
          extra: 1,
          renames: [{ from: "a", to: "b", extra: 1 }],
          ports: [{ port: "p", implementation: "mailchimp", categories: [], extra: 1 }],
        } as never,
      ],
    };
    expect(tenantKeyRecordText(extra)).not.toContain("extra");
  });

  it("reads back the keys of the tenant's files, in force or kept for its recipients", () => {
    const withFiles = { ...record, files: [file, { ...file, id: "f-2", appliedAt: "2026-01-02" }] };
    expect(parseTenantKeyRecord(tenantKeyRecordText(withFiles), 2)).toEqual({
      ...withFiles,
      revision: 2,
    });
    const forgotten = {
      store: "s-1",
      keys: [],
      forgotten: { at: "2026-02-01", eventId: "e-1", files: [file] },
    };
    expect(parseTenantKeyRecord(tenantKeyRecordText(forgotten), 3)).toEqual({
      ...forgotten,
      revision: 3,
    });
    // Only what the record holds: nothing it does not.
    expect(
      tenantKeyRecordText({ ...record, files: [{ ...file, extra: 1 } as never] }),
    ).not.toContain("extra");
  });

  it("reads back the versions and file keys retired, and only what they hold", () => {
    const retired = {
      ...record,
      retiredKeys: [{ kid: "t-0", fingerprint: "fp-0", at: "2026-01-02" }],
      retiredFiles: [{ database: "app.db", id: "f-0", at: "2026-01-02" }],
    };
    expect(parseTenantKeyRecord(tenantKeyRecordText(retired), 2)).toEqual({
      ...retired,
      revision: 2,
    });
    expect(parseTenantKeyRecord(tenantKeyRecordText(record), 2)).toEqual({
      ...record,
      revision: 2,
    });
    const text = tenantKeyRecordText({
      ...record,
      retiredKeys: [{ ...retired.retiredKeys[0], extra: 1 } as never],
      retiredFiles: [{ ...retired.retiredFiles[0], more: 1 } as never],
    });
    expect(text).not.toContain("extra");
    expect(text).not.toContain("more");
  });

  it.each<readonly [unknown, string]>([
    [{ ...record, keys: "none" }, "A tenant key record holds no keys"],
    [{ ...record, retiredKeys: "none" }, "A tenant key record holds no list in retiredKeys"],
    [{ ...record, retiredFiles: {} }, "A tenant key record holds no list in retiredFiles"],
    ...(["kid", "fingerprint", "at"] as const).map(
      (field) =>
        [
          { ...record, retiredKeys: [{ kid: "t-0", fingerprint: "fp", at: "a", [field]: 1 }] },
          `A tenant key record holds no text in ${field}`,
        ] as const,
    ),
    ...(["database", "id", "at"] as const).map(
      (field) =>
        [
          { ...record, retiredFiles: [{ database: "d", id: "f", at: "a", [field]: null }] },
          `A tenant key record holds no text in ${field}`,
        ] as const,
    ),
    [{ ...record, store: 1 }, "A tenant key record holds no text in store"],
    ...(["kid", "fingerprint", "key", "wrappedBy", "createdAt"] as const).map(
      (field) =>
        [
          { ...record, keys: [{ ...version, [field]: 1 }] },
          `A tenant key record holds no text in ${field}`,
        ] as const,
    ),
    [
      { ...record, forgotten: { at: 1, eventId: "e-1" } },
      "A tenant key record holds no text in at",
    ],
    [
      { ...record, forgotten: { at: "2026-02-01", eventId: null } },
      "A tenant key record holds no text in eventId",
    ],
    [{ ...record, files: "none" }, "A tenant key record holds no list in files"],
    [
      { ...record, pendingRecipients: "none" },
      "A tenant key record holds no list in pendingRecipients",
    ],
    ...(
      [
        [{ id: 1 }, "A tenant key record holds no text in id"],
        [{ renames: "none" }, "A tenant key record holds no list in renames"],
        [
          { renames: [{ from: { port: 1 }, to: { port: "b" } }] },
          "A tenant key record holds no text in port",
        ],
        [
          { renames: [{ from: { port: "a" }, to: { port: 1 } }] },
          "A tenant key record holds no text in port",
        ],
        [
          { renames: [{ from: { port: "a", implementation: 1 }, to: { port: "b" } }] },
          "A tenant key record holds no text in implementation",
        ],
        [{ ports: "none" }, "A tenant key record holds no list in ports"],
        [{ ports: [{ port: 1, categories: [] }] }, "A tenant key record holds no text in port"],
        [
          { ports: [{ port: "p", implementation: 1, categories: [] }] },
          "A tenant key record holds no text in implementation",
        ],
        [
          { ports: [{ port: "p", implementation: "mailchimp", categories: "none" }] },
          "A tenant key record holds no list in categories",
        ],
        [
          { ports: [{ port: "p", implementation: "mailchimp", categories: [1] }] },
          "A tenant key record holds no text in categories",
        ],
        [{ position: "3" }, "A tenant key record holds no number in position"],
        [{ at: 1 }, "A tenant key record holds no text in at"],
      ] as const
    ).map(
      ([change, message]) =>
        [
          {
            ...record,
            pendingRecipients: [
              { id: "d-1", renames: [], ports: [], position: 3, at: "2026-03-01", ...change },
            ],
          },
          message,
        ] as const,
    ),
    ...(["database", "id", "key", "wrappedBy", "createdAt", "appliedAt"] as const).map(
      (field) =>
        [
          { ...record, files: [{ ...file, [field]: 1 }] },
          `A tenant key record holds no text in ${field}`,
        ] as const,
    ),
  ])("refuses a record whose shape is not one it wrote: %j", (stored, message) => {
    expect(() => parseTenantKeyRecord(JSON.stringify(stored), 1)).toThrow(new Error(message));
  });
});

describe("opaqueColumnsOf", () => {
  it("names the record of a tenant's key as key material, compared whole", () => {
    expect(opaqueColumnsOf("tenantKeys", ["tenant", "record", "revision"])).toEqual(["record"]);
    expect(opaqueColumnsOf("tenancy", ["tenant", "store"])).toEqual([]);
  });
});
