import type { AppReader, BoundaApp } from "@bounda-dev/core";
import { createAppReader } from "@bounda-dev/core";
import { bootReader } from "@bounda-dev/core/node";
import { describe, expectTypeOf, it } from "vitest";
import type { registry } from "./fixtures/order-app/.bounda/registry.ts";

type App = BoundaApp<typeof registry>;
type Reader = AppReader<typeof registry>;

describe("an app opened only to be read", () => {
  it("reads what the app reads, with the same types", () => {
    expectTypeOf<Reader["status"]>().toEqualTypeOf<App["status"]>();
    expectTypeOf<Reader["exportPersonalData"]>().toEqualTypeOf<App["exportPersonalData"]>();
    expectTypeOf<Reader["deadLetters"]["list"]>().toEqualTypeOf<App["deadLetters"]["list"]>();
    expectTypeOf<App>().toExtend<Omit<Reader, "as">>();
  });

  it("has nothing that writes, and no command or query", () => {
    expectTypeOf<Reader>().not.toHaveProperty("commands");
    expectTypeOf<Reader>().not.toHaveProperty("queries");
    expectTypeOf<Reader>().not.toHaveProperty("start");
    expectTypeOf<Reader["deadLetters"]>().not.toHaveProperty("retry");
    expectTypeOf<ReturnType<Reader["as"]>>().not.toHaveProperty("stop");
  });

  it("is what bootReader and createAppReader resolve to", () => {
    expectTypeOf(bootReader<typeof registry>).returns.resolves.toEqualTypeOf<Reader>();
    expectTypeOf(createAppReader<typeof registry>).returns.resolves.toEqualTypeOf<Reader>();
  });
});
