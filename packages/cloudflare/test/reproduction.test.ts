import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createTestApp } from "@bounda-dev/core/testing";
import { afterEach, describe, expect, it } from "vitest";
import { connect } from "../src/client.ts";
import { captureReproduction } from "../src/reproduction.ts";
import { outage, processRegistry } from "./app.ts";

const CUSTOMER = "cus_8hTq2LmZ9vXa4KpR";
const NOTE = "leave it with the porter";

const fresh = () => env.PROCESS_STORE.get(env.PROCESS_STORE.newUniqueId());

afterEach(() => {
  outage.archive = true;
});

describe("captureReproduction", () => {
  it("captures a failure of the object's store that a test app repeats, with nobody's data in it", async () => {
    const stub = fresh();
    const store = connect<typeof processRegistry>(stub);
    await store.commands.placeOrder({
      orderId: "fail-1",
      total: 42,
      customer: CUSTOMER,
      note: NOTE,
    });
    await store.commands.payOrder({ orderId: "fail-1" });
    await runInDurableObject(stub, (instance) => instance.alarm());
    const [letter] = await store.deadLetters.list();

    const text = await captureReproduction(stub, letter?.id ?? "");

    expect(text).not.toContain(CUSTOMER);
    expect(text).not.toContain(NOTE);
    const captured = JSON.parse(text);
    expect(captured).toMatchObject({
      outcome: { status: "repeats" },
      reproduction: { format: "bounda-reproduction", letter: { id: letter?.id } },
    });
    const { app } = await createTestApp({
      registry: processRegistry,
      reproduction: captured.reproduction,
    });
    await expect(app.deadLetters.retry(letter?.id ?? "")).rejects.toThrow("archive is down");
    outage.archive = false;
    await expect(app.deadLetters.retry(letter?.id ?? "")).resolves.toMatchObject({
      status: "retried",
    });
    await app.stop();
    // The object's own letter is as it was.
    expect(await store.deadLetters.list()).toMatchObject([{ status: "failed" }]);
  });

  it("answers the refusal of a letter that is not there", async () => {
    await expect(captureReproduction(fresh(), "nope")).rejects.toMatchObject({
      name: "NotFoundError",
      code: "NOT_FOUND",
    });
  });
});
