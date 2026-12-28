import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { DEFAULT_TABLE_PREFIX, tableNameFor } from "@bounda-dev/core/adapter/sql";
import {
  copiedValuesContract,
  keptProcessStateContract,
  keptValuesContract,
  restrictedSqlContract,
} from "@bounda-dev/core/adapter/testing";
import { describe } from "vitest";
import { durableObjectAdapter } from "../src/adapter.ts";
import { insideObject } from "./inside-object.ts";

const fresh = async () => {
  const stub = env.BARE.get(env.BARE.newUniqueId());
  return {
    stub,
    storage: insideObject(
      stub,
      await runInDurableObject(stub, (_instance, state) =>
        durableObjectAdapter({ storage: state.storage, options: {} }),
      ),
    ),
    table: (readModel: string) => tableNameFor({ prefix: DEFAULT_TABLE_PREFIX, readModel }),
  };
};

describe("restricted data in a Durable Object's storage", () => {
  restrictedSqlContract({
    create: async () => {
      const { stub, ...target } = await fresh();
      return {
        ...target,
        // The driver answers only calls made from the object's own context, as its stores do.
        raw: (driver, sql) =>
          runInDurableObject(stub, () => (driver as SqlStorage).exec(sql).toArray()),
      };
    },
  });
  copiedValuesContract({ create: async () => (await fresh()).storage });
  keptValuesContract({ create: fresh });
  keptProcessStateContract({ create: async () => (await fresh()).storage });
});
