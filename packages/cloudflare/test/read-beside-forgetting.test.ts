import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it, onTestFinished } from "vitest";
import { holdAlarm } from "./hold-alarm.ts";
import type { WrappedStore } from "./test-worker.ts";

// workerd reports a promise that rejects before anything awaits it, even when something does a
// microtask later.
it("reports no unhandled rejection from a read that finds its tenant's key gone while the tenant is being forgotten", async () => {
  const unhandled: unknown[] = [];
  const record = (event: PromiseRejectionEvent): void => {
    unhandled.push(event.reason);
  };
  addEventListener("unhandledrejection", record);
  onTestFinished(() => removeEventListener("unhandledrejection", record));
  const id = env.WRAPPED_STORE.newUniqueId();
  const stub = env.WRAPPED_STORE.get(id);

  const read = await runInDurableObject(
    stub as unknown as DurableObjectStub,
    async (instance, { storage }) => {
      const object = instance as InstanceType<typeof WrappedStore>;
      holdAlarm(storage);
      // Its read model behind, the lag reads the event it has not projected.
      await object.command(
        "placeOrder",
        { orderId: "o-1", total: 42, customer: "ada", note: "ring" },
        undefined,
        "eventual",
      );
      // The key goes first, then what the database holds, in a transaction: read in between.
      const lags: Awaited<ReturnType<typeof object.lag>>[] = [];
      const transaction = storage.transaction.bind(storage);
      storage.transaction = async (work) => {
        lags.push(await object.lag());
        return transaction(work);
      };
      const forgotten = await object.forgetTenant(id.toString());
      storage.transaction = transaction;
      expect(forgotten).toMatchObject({ ok: true });
      return lags;
    },
  );

  expect(read).toContainEqual({
    ok: false,
    refusal: expect.objectContaining({ code: "TENANT_FORGOTTEN" }),
  });
  expect(unhandled).toEqual([]);
});
