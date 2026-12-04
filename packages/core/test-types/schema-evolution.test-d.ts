import type { BoundaError, SchemaAheadError, SchemaAheadErrorArgs } from "@bounda-dev/core";
import type { EventStore, StorageTransaction, StoredEventType } from "@bounda-dev/core/adapter";
import { describe, expectTypeOf, it } from "vitest";

describe("an event newer code wrote", () => {
  it("names the event, where it is, the version it was written in and the one this code reads", () => {
    expectTypeOf<SchemaAheadError>().toExtend<BoundaError>();
    expectTypeOf<SchemaAheadError["eventId"]>().toEqualTypeOf<string>();
    expectTypeOf<SchemaAheadError["aggregateType"]>().toEqualTypeOf<string>();
    expectTypeOf<SchemaAheadError["aggregateId"]>().toEqualTypeOf<string>();
    expectTypeOf<SchemaAheadError["type"]>().toEqualTypeOf<string>();
    expectTypeOf<SchemaAheadError["position"]>().toEqualTypeOf<number>();
    expectTypeOf<SchemaAheadError["schemaVersion"]>().toEqualTypeOf<number>();
    expectTypeOf<SchemaAheadError["known"]>().toEqualTypeOf<number | null>();
    expectTypeOf<ConstructorParameters<typeof SchemaAheadError>>().toEqualTypeOf<
      [SchemaAheadErrorArgs]
    >();
  });
});

describe("an adapter of your own", () => {
  it("keeps a catalogue of the kinds of event it holds, which a transaction reads too", () => {
    expectTypeOf<StoredEventType>().toEqualTypeOf<{
      readonly aggregateType: string;
      readonly type: string;
      readonly schemaVersion: number;
    }>();
    expectTypeOf<EventStore["types"]>().toEqualTypeOf<() => Promise<readonly StoredEventType[]>>();
    expectTypeOf<StorageTransaction["eventStore"]["types"]>().toEqualTypeOf<
      () => Promise<readonly StoredEventType[]>
    >();
  });
});
