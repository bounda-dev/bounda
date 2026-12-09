import { beforeEach, describe, expect, it } from "vitest";
import type { NewDeadLetter, StoredDeadLetter } from "../../adapter/storage/dead-letter-store.ts";
import { testDeadLetter, testSealedValue } from "../../adapter/testing/fixtures.ts";
import {
  CommandAheadError,
  DeadLetterNotRetriableError,
  ValidationError,
} from "../../contracts/errors.ts";
import { createReactiveHarness } from "../reactive-harness.ts";
import { paidOrders, payOrderUpcasts, renamedCommandRegistry } from "../test-support.ts";

type Harness = Awaited<ReturnType<typeof createReactiveHarness>>;

// A letter, `l-<type>`, of the scheduled command stored as `type`.
const filed = async (
  harness: Harness,
  type: string,
  payload: unknown,
  extra: Partial<NewDeadLetter> = {},
): Promise<StoredDeadLetter> => {
  const id = `l-${type}`;
  await harness.storage.deadLetterStore.add({
    ...testDeadLetter(id),
    kind: "scheduled",
    handler: type,
    eventId: `command:${id}`,
    eventType: type,
    aggregateId: "o-1",
    payload,
    ...extra,
  });
  return (await harness.storage.deadLetterStore.get(id)) as StoredDeadLetter;
};

const statusOf = async (harness: Harness, { id }: StoredDeadLetter): Promise<string | undefined> =>
  (await harness.storage.deadLetterStore.get(id))?.status;

beforeEach(() => {
  paidOrders.length = 0;
  payOrderUpcasts.length = 0;
});

describe("the retry of a scheduled command's dead letter", () => {
  it("runs one filed under a former name in an older version as the command it became, through its upcasts", async () => {
    const harness = await createReactiveHarness({ registry: renamedCommandRegistry });
    const letter = await filed(
      harness,
      "SettleOrder",
      { orderId: "o-1", total: 5 },
      { scheduledAt: "2025-12-31T00:00:00.000Z" },
    );
    await harness.retries.retry(letter);
    expect(paidOrders).toEqual([{ orderId: "o-1", amount: 5 }]);
    expect(payOrderUpcasts).toEqual([
      { type: "SettleOrder", aggregateId: "o-1", timestamp: "2025-12-31T00:00:00.000Z" },
    ]);
    expect(await statusOf(harness, letter)).toBe("retried");
  });

  it("gives the upcasts when it was filed for a letter that does not know when it was scheduled", async () => {
    const harness = await createReactiveHarness({ registry: renamedCommandRegistry });
    await harness.retries.retry(await filed(harness, "SettleOrder", { orderId: "o-1", total: 5 }));
    expect(payOrderUpcasts).toEqual([
      { type: "SettleOrder", aggregateId: "o-1", timestamp: "2026-01-01T00:00:00.000Z" },
    ]);
  });

  it("refuses, under the command's current name, one filed under a former name whose person was forgotten since", async () => {
    const harness = await createReactiveHarness({ registry: renamedCommandRegistry });
    const letter = await filed(harness, "SettleOrder", {
      orderId: "o-1",
      total: testSealedValue("c-1", "1"),
    });
    await expect(harness.retries.retry(letter)).rejects.toThrow(
      new DeadLetterNotRetriableError(
        'Command "PayOrder" holds personal data of a person forgotten since',
      ),
    );
    expect(paidOrders).toEqual([]);
    expect(await statusOf(harness, letter)).toBe("failed");
  });

  it("rejects, leaving the letter failed, one newer code scheduled: in a version past its own or under a name it recorded", async () => {
    const harness = await createReactiveHarness({ registry: renamedCommandRegistry });
    const ahead = await filed(
      harness,
      "PayOrder",
      { orderId: "o-1", amount: 5 },
      {
        schemaVersion: 3,
      },
    );
    await expect(harness.retries.retry(ahead)).rejects.toThrow(
      new CommandAheadError({ command: "PayOrder", schemaVersion: 3, known: 2 }),
    );
    expect(await statusOf(harness, ahead)).toBe("failed");
    await harness.storage.eventStore.recordLineage({
      names: [
        {
          kind: "command",
          scope: "",
          name: "ChargeOrder",
          identity: "SettleOrder",
          role: "current",
        },
      ],
    });
    const renamed = await filed(harness, "ChargeOrder", { orderId: "o-1", amount: 5 });
    await expect(harness.retries.retry(renamed)).rejects.toBeInstanceOf(CommandAheadError);
    expect(await statusOf(harness, renamed)).toBe("failed");
    expect(paidOrders).toEqual([]);
  });

  it("refuses one of a command no code declares, and rejects one the schema refuses in its own version, leaving each failed", async () => {
    const harness = await createReactiveHarness({ registry: renamedCommandRegistry });
    const removed = await filed(harness, "RefundOrder", { orderId: "o-1" });
    await expect(harness.retries.retry(removed)).rejects.toThrow(
      new DeadLetterNotRetriableError('Command "RefundOrder" is no longer in the registry'),
    );
    expect(await statusOf(harness, removed)).toBe("failed");
    const refused = await filed(harness, "PayOrder", { orderId: "o-1" }, { schemaVersion: 2 });
    await expect(harness.retries.retry(refused)).rejects.toBeInstanceOf(ValidationError);
    expect(await statusOf(harness, refused)).toBe("failed");
    expect(paidOrders).toEqual([]);
  });
});
