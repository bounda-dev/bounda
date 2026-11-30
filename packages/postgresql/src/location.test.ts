import { createApp } from "@bounda-dev/core";
import { describe, expect, it } from "vitest";
import { postgresql } from "./index.ts";

describe("postgresql's location", () => {
  it("declares where the server keeps its data when told, and nothing otherwise", () => {
    expect(postgresql({ url: "postgres://db.example/app", location: "eu" }).location).toBe("eu");
    expect(
      postgresql({ host: "db.example", database: "app", user: "app", location: "eu" }).location,
    ).toBe("eu");
    expect(postgresql({ url: "postgres://db.example/app" })).not.toHaveProperty("location");
    // @ts-expect-error a location is a jurisdiction's name, such as "eu"
    const refused = () => postgresql({ url: "postgres://db.example/app", location: 7 });
    expect(refused).toBeTypeOf("function");
  });
});

describe("a former forget ledger in PostgreSQL", () => {
  it("is refused at the start when it is the storage's own database, or the ledger in force", async () => {
    const storage = postgresql({ url: "postgres://db.example/app" });
    const ledger = postgresql({ url: "postgres://db.example/ledger" });
    const start = (former: ReturnType<typeof postgresql>) =>
      createApp({
        registry: { aggregates: {}, readModels: {} },
        config: {
          storage,
          runtime: {
            personalData: { forgetLedger: { store: ledger }, formerForgetLedgers: [former] },
          },
        },
      });
    // Told apart by its options, before anything connects.
    await expect(start(postgresql({ url: "postgres://db.example/app" }))).rejects.toThrow(
      "runtime.personalData.formerForgetLedgers[0] points at the storage's own database",
    );
    await expect(start(postgresql({ url: "postgres://db.example/ledger" }))).rejects.toThrow(
      "runtime.personalData.formerForgetLedgers[0] is the ledger in force",
    );
  });
});
