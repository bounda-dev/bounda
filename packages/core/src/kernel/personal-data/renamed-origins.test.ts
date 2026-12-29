import { describe, expect, it } from "vitest";
import type { AcceptedDeclaration } from "../../adapter/storage/accepted-declaration-store.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import type { EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import { buildAggregates } from "../aggregate/build-aggregates.ts";
import { createRenamedOrigins } from "./renamed-origins.ts";

// `Placed`, which took in `Ordered`, once `Bought`, whose `address` was `home` for a while and is `street` now.
const aggregates = buildAggregates({
  registry: {
    aggregates: {
      customer: {
        state: { initialState: {} },
        events: {
          placed: {
            payload: ({ z, personal }: EventPayloadArgs) =>
              z.object({ street: personal(z.string()), mail: personal(z.string()) }),
            evolve: ({ state }: { state: object }) => state,
          },
        },
        upcasts: {
          placed: {
            merged: ["Bought", "Ordered"],
            upcasts: [
              ({ address, email }: Readonly<Record<string, string>>) => {
                if (address === "unreadable") throw new Error("cannot read it");
                if (email === "only this one" && address !== "Bilbao") throw new Error("no other");
                if (email === "no record") return null as never;
                return { home: address, email };
              },
              (was: Readonly<Record<string, string>> | null) =>
                was === null ? null : { street: was.home, mail: was.email },
            ],
          },
        },
        commands: {},
        policies: {},
        processes: {},
      },
    },
    readModels: {},
  } as unknown as Registry,
  ports: {},
});

const STREET = "event:customer.Placed:street";
const MAIL = "event:customer.Placed:mail";
const accepted = { categories: ["contact"], acceptedAt: "2026-01-01T00:00:00.000Z" };
const declaration = {
  categories: {},
  fields: { [STREET]: accepted, [MAIL]: accepted },
} as unknown as AcceptedDeclaration;

const origin = (
  field: string,
  category = "contact",
  from: readonly (string | null)[] = [null],
) => ({
  category,
  field: `event:customer.${field}`,
  from,
});

const stored = (position: number, payload: unknown, rest: Partial<StoredEvent> = {}) =>
  ({
    id: `e-${position}`,
    position,
    aggregateType: "customer",
    aggregateId: "c-1",
    type: "Placed",
    version: position,
    timestamp: "2026-01-01T00:00:00.000Z",
    person: null,
    payload,
    metadata: { schemaVersion: 1 },
    ...rest,
  }) as unknown as StoredEvent;

const clear = { address: "Bilbao", email: "ana@example.com" };

const sealed = {
  $personal: { v: 1, person: "c-1", key: "k-1", iv: "aXY", data: "ZGF0YQ" },
};

const storeOf = (events: readonly StoredEvent[]) => {
  const reads: number[] = [];
  return {
    reads,
    lastPosition: async () => events.at(-1)?.position ?? 0,
    readAll: async ({ afterPosition, limit }: { afterPosition: number; limit: number }) => {
      reads.push(afterPosition);
      return events.filter(({ position }) => position > afterPosition).slice(0, limit);
    },
  };
};

const restored = (times: number) => ({ get: async () => times });

const create = () => createRenamedOrigins({ aggregates, processes: { byName: {} }, batchSize: 1 });

const both = new Map([
  [STREET, { category: "contact" }],
  [MAIL, { category: "contact" }],
]);

describe("createRenamedOrigins", () => {
  const named = async (
    origins: readonly ReturnType<typeof origin>[],
    {
      events = [stored(1, clear)],
      marked = both,
      scope = null,
      kept = [],
    }: {
      events?: readonly StoredEvent[];
      marked?: ReadonlyMap<string, { readonly category: string }>;
      scope?: readonly string[] | null;
      kept?: readonly string[] | null;
    } = {},
  ) => {
    const renamed = await create()({
      eventStore: storeOf(events),
      declaration,
      personId: "c-1",
      origins,
      marked,
      scope,
      kept,
      checkpointStore: restored(0),
    });
    return renamed.map(({ field }) => field);
  };

  it("names a field as the upcasts name it now, whichever name of it the entry has", async () => {
    expect(await named([origin("Placed:address")])).toEqual([STREET]);
    expect(await named([origin("Placed:home")])).toEqual([STREET]);
    expect(await named([origin("Placed:email")])).toEqual([MAIL]);
  });

  it("names one of a type merged into another since", async () => {
    const events = [stored(1, clear, { type: "Ordered" })];
    expect(await named([origin("Ordered:address")], { events })).toEqual([STREET]);
  });

  it("leaves as they are those the database has, of no value in the clear, and of nothing it holds", async () => {
    for (const one of [
      origin("Placed:street"),
      origin("Placed:address", "contact", ["k-1"]),
      origin("Gone:address"),
    ]) {
      expect(await named([one])).toEqual([one.field]);
    }
    const events = [
      stored(1, { address: sealed, email: "ana@example.com" }, { person: "c-1" }),
      stored(2, "no record"),
    ];
    expect(await named([origin("Placed:address")], { events })).toEqual([
      "event:customer.Placed:address",
    ]);
  });

  it("leaves them where the field is in another category now", async () => {
    const marked = new Map([...both, [STREET, { category: "offers" }]]);
    expect(await named([origin("Placed:address")], { marked })).toEqual([
      "event:customer.Placed:address",
    ]);
  });

  it("leaves them where another field is in the category forgotten alone, and not once it is named too", async () => {
    const scope = ["contact"];
    expect(await named([origin("Placed:address")], { scope })).toEqual([
      "event:customer.Placed:address",
    ]);
    expect(await named([origin("Placed:address"), origin("Placed:email")], { scope })).toEqual([
      STREET,
      MAIL,
    ]);
  });

  it("names one held in the clear beside another its key seals", async () => {
    const events = [stored(1, { address: "Bilbao", email: sealed }, { person: "c-1" })];
    expect(await named([origin("Placed:address")], { events })).toEqual([STREET]);
  });

  it("passes over another field in that category of which it holds nothing of the person", async () => {
    for (const other of [
      { address: "Bilbao" },
      { ...clear, email: null },
      { address: "Bilbao", email: sealed },
    ]) {
      const events = [stored(1, other), stored(2, clear, { person: "c-2" })];
      expect(await named([origin("Placed:address")], { events, scope: ["contact"] })).toEqual([
        STREET,
      ]);
    }
  });

  it("names it by what the upcasts tell, though they cannot read another of its events", async () => {
    const events = [stored(1, { ...clear, address: "unreadable" }), stored(2, clear)];
    expect(await named([origin("Placed:address")], { events })).toEqual([STREET]);
    for (const alone of [
      { ...clear, address: "unreadable" },
      { ...clear, email: "no record" },
      { address: "Bilbao", email: "only this one" },
    ]) {
      expect(await named([origin("Placed:address")], { events: [stored(1, alone)] })).toEqual([
        "event:customer.Placed:address",
      ]);
    }
  });

  it("names one of the state a process keeps", async () => {
    const street = "process:customer.notes:street";
    const renamed = createRenamedOrigins({
      aggregates: {
        ...aggregates,
        byName: {
          customer: {
            ...aggregates.byName.customer,
            processStates: {
              notes: {
                schemaVersion: 2,
                upcasts: [({ address }: { address: string }) => ({ street: address })],
              },
            },
          },
        },
      } as unknown as typeof aggregates,
      processes: { byName: { "customer.notes": { identity: "customer.notes" } } } as never,
      batchSize: 10,
    });
    const named = await renamed({
      eventStore: storeOf([
        stored(
          1,
          { state: { address: "Bilbao" } },
          { aggregateType: "process:customer.notes", type: "ProcessHandled", person: "c-1" },
        ),
      ]),
      declaration: { ...declaration, fields: { [street]: accepted } } as never,
      personId: "c-1",
      origins: [{ ...origin(""), field: "process:customer.notes:address" }],
      marked: new Map([[street, { category: "contact" }]]),
      scope: ["contact"],
      kept: [],
      checkpointStore: restored(0),
    });
    expect(named.map(({ field }) => field)).toEqual([street]);
  });

  it("names one of a type renamed before it was merged", async () => {
    const events = [stored(1, clear, { type: "Ordered" })];
    expect(await named([origin("Bought:address")], { events })).toEqual([STREET]);
  });

  it("leaves them where one of a command's fields is not told, and the forgetting may have kept it", async () => {
    const command = { ...origin("", "archive"), field: "command:customer.remind:email" };
    const origins = [origin("Placed:address"), command];
    for (const kept of [["archive"], null]) {
      expect(await named(origins, { kept })).toEqual(origins.map(({ field }) => field));
    }
    expect(await named(origins, { kept: ["receipts"] })).toEqual([STREET, command.field]);
  });

  it("passes over one it kept that no event holds in the clear", async () => {
    const origins = [origin("Placed:address"), origin("Placed:fax", "archive")];
    expect(await named(origins, { kept: ["archive"] })).toEqual([
      STREET,
      "event:customer.Placed:fax",
    ]);
  });

  it("reads each event once, and all of them again once the store went back or was restored", async () => {
    const renamed = create();
    const args = {
      declaration,
      personId: "c-1",
      origins: [origin("Placed:address")],
      marked: both,
      scope: null,
      kept: [],
      checkpointStore: restored(0),
    };
    const store = storeOf([stored(1, clear), stored(2, clear)]);
    await renamed({ ...args, eventStore: store });
    await renamed({ ...args, eventStore: store });
    expect(store.reads).toEqual([0, 1]);
    const back = storeOf([stored(1, { address: "Bilbao" }, { type: "Other" })]);
    expect(await renamed({ ...args, eventStore: back })).toEqual(args.origins);
    expect(back.reads).toEqual([0]);
    const longer = storeOf([stored(1, clear), stored(2, { type: "Other" })]);
    const again = await renamed({ ...args, eventStore: longer, checkpointStore: restored(1) });
    expect(again.map(({ field }) => field)).toEqual([STREET]);
  });
});
