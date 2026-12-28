import { describe, expect, it } from "vitest";
import type { Storage } from "../adapter.ts";
import type { AcceptedDeclaration } from "../storage/accepted-declaration-store.ts";

export interface AcceptedDeclarationStoreContractArgs {
  /**
   * A storage over a fresh, empty database.
   */
  readonly create: () => Promise<Storage>;
}

export interface AcceptedDeclarationStoreContractFunction {
  (args: AcceptedDeclarationStoreContractArgs): void;
}

const ACCEPTED: AcceptedDeclaration = {
  categories: {
    orders: {
      retention: { months: 72, ms: 0 },
      survivesRequest: true,
      survivesObjection: true,
      survivesTenant: true,
      acceptedAt: "2026-01-01T00:00:00.000Z",
      before: [
        {
          retention: { months: 0, ms: 86_400_000 },
          survivesRequest: false,
          survivesObjection: false,
          survivesTenant: false,
          acceptedAt: "2025-01-01T00:00:00.000Z",
        },
      ],
    },
    default: {
      retention: null,
      survivesRequest: false,
      survivesObjection: false,
      survivesTenant: false,
      acceptedAt: "2026-01-02T00:00:00.000Z",
    },
  },
  laws: { gdpr: "2026-01-01T00:00:00.000Z" },
};

/**
 * What every adapter keeps of the personal data declaration its database accepted.
 */
export const acceptedDeclarationStoreContract: AcceptedDeclarationStoreContractFunction = ({
  create,
}) => {
  describe("accepted declaration store contract", () => {
    const opened = async (work: (storage: Storage) => Promise<void>): Promise<void> => {
      const storage = await create();
      try {
        await work(storage);
      } finally {
        await storage.close();
      }
    };

    it("holds none at first, and then the last one put, whole", () =>
      opened(async (storage) => {
        expect(await storage.acceptedDeclaration.get()).toBeNull();
        await storage.transact((transaction) => transaction.acceptedDeclaration.put(ACCEPTED));
        expect(await storage.acceptedDeclaration.get()).toEqual(ACCEPTED);
        const { default: kept } = ACCEPTED.categories;
        const next = { categories: { default: kept } } as AcceptedDeclaration;
        await storage.transact((transaction) => transaction.acceptedDeclaration.put(next));
        expect(await storage.acceptedDeclaration.get()).toEqual(next);
      }));

    it("holds where each field was, and which of those places came from the forget ledger", () =>
      opened(async (storage) => {
        const accepted: AcceptedDeclaration = {
          ...ACCEPTED,
          fields: {
            "event:customer.Ordered:address": {
              categories: ["orders"],
              acceptedAt: "2026-01-03T00:00:00.000Z",
              fromLedger: true,
              behind: { default: "orders" },
              before: [
                { categories: ["default"], acceptedAt: "2026-01-01T00:00:00.000Z", walked: 3 },
                {
                  categories: ["orders", "default"],
                  acceptedAt: "2026-01-02T00:00:00.000Z",
                  fromLedger: true,
                },
              ],
            },
          },
        };
        await storage.transact((transaction) => transaction.acceptedDeclaration.put(accepted));
        expect(await storage.acceptedDeclaration.get()).toEqual(accepted);
      }));

    it("gives back what newer code put and this code does not know", () =>
      opened(async (storage) => {
        const newer = { ...ACCEPTED, tenants: { acme: "2026-01-01" } };
        await storage.transact((transaction) => transaction.acceptedDeclaration.put(newer));
        expect(await storage.acceptedDeclaration.get()).toEqual(newer);
      }));

    it("reads its own write inside a transaction, and keeps nothing of one that fails", () =>
      opened(async (storage) => {
        const failure = new Error("the work failed");
        for (const before of [null, ACCEPTED]) {
          if (before !== null) {
            await storage.transact((transaction) => transaction.acceptedDeclaration.put(before));
          }
          await expect(
            storage.transact(async (transaction) => {
              await transaction.acceptedDeclaration.put({ categories: {} });
              expect(await transaction.acceptedDeclaration.get()).toEqual({ categories: {} });
              throw failure;
            }),
          ).rejects.toBe(failure);
          expect(await storage.acceptedDeclaration.get()).toEqual(before);
        }
      }));
  });
};
