import { describe, expect, it } from "vitest";
import { createFixedClock } from "../../contracts/clock.ts";
import { silentLogger } from "../../contracts/logger.ts";
import type { OnPersonalDataAccessArgs } from "../../modules/audit.ts";
import type { Registry } from "../../modules/registry.ts";
import { createRecordingLogger } from "../test-support.ts";
import { forgetLedgerClearLogOf } from "./ledger-clear-log.ts";

const AT = new Date("2026-11-30T18:00:00.000Z");
const registry = { aggregates: {}, readModels: {} } as unknown as Registry;

describe("the access log of a forgotten tenant's entries cleared out of any app", () => {
  it("records each clear as clearForgetLedger, named by the tenant, and a failed one without detail", async () => {
    const received: OnPersonalDataAccessArgs[] = [];
    const record = forgetLedgerClearLogOf({
      registry: {
        ...registry,
        audit: {
          onPersonalDataAccess: (args: OnPersonalDataAccessArgs) => {
            received.push(args);
          },
          onHostRejection: () => undefined,
        },
      } as Registry,
      logger: silentLogger,
      clock: createFixedClock(AT),
    });
    await record({ env: { E: "1" }, tenant: "acme", outcome: "ok", former: false });
    await record({
      env: { E: "1" },
      tenant: "acme",
      outcome: "failed",
      error: new Error("KV is down"),
      former: true,
    });
    const access = (outcome: "ok" | "failed", detail: unknown) => ({
      env: { E: "1" },
      tenant: "acme",
      logger: expect.anything(),
      access: {
        operation: "clearForgetLedger",
        actor: null,
        persons: [],
        personCount: 0,
        at: AT.toISOString(),
        outcome,
        errorName: outcome === "ok" ? null : "Error",
        errorCode: null,
        restricted: null,
        detail,
      },
    });
    expect(received).toEqual([
      access("ok", { namedBy: "acme", former: false }),
      access("failed", null),
    ]);
  });

  it("logs a record the hook fails to take, and never rejects", async () => {
    const { logger, entries } = createRecordingLogger();
    const record = forgetLedgerClearLogOf({
      registry: {
        ...registry,
        audit: {
          onPersonalDataAccess: () => {
            throw new Error("sink down");
          },
          onHostRejection: () => undefined,
        },
      } as Registry,
      logger,
    });
    await expect(
      record({ env: {}, tenant: "acme", outcome: "ok", former: false }),
    ).resolves.toBeUndefined();
    expect(entries.some(({ level }) => level === "error")).toBe(true);
  });

  it("logs each record at info without a registry", async () => {
    const { logger, entries } = createRecordingLogger();
    await forgetLedgerClearLogOf({ registry: undefined, logger })({
      env: {},
      tenant: "acme",
      outcome: "ok",
      former: false,
    });
    expect(entries).toEqual([
      expect.objectContaining({
        level: "info",
        fields: expect.objectContaining({
          operation: "clearForgetLedger",
          detail: { namedBy: "acme", former: false },
        }),
      }),
    ]);
  });

  it("refuses a registry whose app/audit.ts does not export onPersonalDataAccess", () => {
    expect(() =>
      forgetLedgerClearLogOf({
        registry: { ...registry, audit: {} } as unknown as Registry,
        logger: silentLogger,
      }),
    ).toThrow("app/audit.ts does not export onPersonalDataAccess");
  });
});
