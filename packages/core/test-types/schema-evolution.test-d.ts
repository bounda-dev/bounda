import type { BoundaError, SchemaAheadError, SchemaAheadErrorArgs } from "@bounda-dev/core";
import type {
  EventStore,
  EventTypeMarks,
  RecordedPersonalMarks,
  StorageTransaction,
  StoredEventType,
  StoredEventTypeMarks,
} from "@bounda-dev/core/adapter";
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

  it("names the redaction that names an event's fields in a version newer code reads, `null` otherwise", () => {
    expectTypeOf<SchemaAheadError["redaction"]>().toEqualTypeOf<string | null>();
    expectTypeOf<SchemaAheadErrorArgs["redaction"]>().toEqualTypeOf<string | undefined>();
  });
});

describe("an adapter of your own", () => {
  it("keeps a catalogue of the kinds of event it holds, which a transaction reads too", () => {
    expectTypeOf<StoredEventType>().toEqualTypeOf<{
      readonly aggregateType: string;
      readonly type: string;
      readonly schemaVersion: number;
      readonly opened: boolean;
    }>();
    expectTypeOf<EventStore["types"]>().toEqualTypeOf<() => Promise<readonly StoredEventType[]>>();
    expectTypeOf<StorageTransaction["eventStore"]["types"]>().toEqualTypeOf<
      () => Promise<readonly StoredEventType[]>
    >();
  });

  it("keeps every set of marks a type was seen with, first recorded first, of one type or of all, which a transaction records too", () => {
    expectTypeOf<RecordedPersonalMarks>().toEqualTypeOf<{
      readonly person: string | null;
      readonly fields: readonly string[];
      readonly categories: Readonly<Record<string, string>>;
      readonly holds?: readonly string[];
    }>();
    expectTypeOf<EventTypeMarks>().toEqualTypeOf<{
      readonly aggregateType: string;
      readonly type: string;
      readonly fingerprint: string;
      readonly marks: RecordedPersonalMarks | null;
      readonly begins?: boolean;
    }>();
    expectTypeOf<StoredEventTypeMarks>().toExtend<EventTypeMarks>();
    expectTypeOf<StoredEventTypeMarks["firstSeenAt"]>().toEqualTypeOf<string>();
    expectTypeOf<StoredEventTypeMarks["begins"]>().toEqualTypeOf<boolean>();
    expectTypeOf<EventStore["recordMarks"]>().toEqualTypeOf<
      (args: { readonly marks: readonly EventTypeMarks[]; readonly at: string }) => Promise<void>
    >();
    expectTypeOf<StorageTransaction["eventStore"]["marksOf"]>().toEqualTypeOf<
      (args?: {
        readonly aggregateType: string;
        readonly type: string;
      }) => Promise<readonly StoredEventTypeMarks[]>
    >();
  });
});
