import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { checkStoredSamples } from "@bounda-dev/core/testing";
import { describe, expect, it } from "vitest";
import { connect } from "../src/client.ts";
import { captureStoredSamples } from "../src/samples.ts";
import { processRegistry } from "./app.ts";

const CUSTOMER = "cus_8hTq2LmZ9vXa4KpR";
const NOTE = "leave it with the porter";

const fresh = () => env.PROCESS_STORE.get(env.PROCESS_STORE.newUniqueId());

describe("captureStoredSamples", () => {
  it("captures a file from the object's store that checkStoredSamples reads, with sealed values null and the persons' ids replaced", async () => {
    const stub = fresh();
    const store = connect<typeof processRegistry>(stub);
    await store.commands.placeOrder({
      orderId: "o-1",
      total: 42,
      customer: CUSTOMER,
      note: NOTE,
    });
    // The process the order starts runs in the alarm, which stores its state.
    await runInDurableObject(stub, (instance) => instance.alarm());
    await store.commands.payOrder({ orderId: "o-1" }, { delay: "1h" });

    const text = await captureStoredSamples(stub, { perVersion: 1 });

    expect(text).not.toContain(CUSTOMER);
    expect(text).not.toContain(NOTE);
    const samples: unknown = JSON.parse(text);
    expect(samples).toMatchObject({
      format: "bounda-stored-samples",
      events: [
        {
          aggregateType: "order",
          type: "OrderPlaced",
          aggregateId: "o-1",
          payload: { total: 42, customer: expect.stringMatching(/^cus_\w+$/), note: null },
        },
      ],
      processStates: [{ aggregateType: "order", process: "settlement", aggregateId: "o-1" }],
      scheduledCommands: [
        {
          type: "PayOrder",
          aggregateId: "o-1",
          payload: { orderId: "o-1" },
        },
      ],
    });
    expect(checkStoredSamples({ registry: processRegistry, samples })).toEqual([]);
  });

  it("answers the refusal of a capture the app refuses", async () => {
    await expect(captureStoredSamples(fresh(), { perVersion: 0 })).rejects.toMatchObject({
      name: "ValidationError",
      code: "VALIDATION_FAILED",
    });
  });
});
