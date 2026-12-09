import { describe, expect, it } from "vitest";
import type {
  LineageName,
  LineageRole,
  RecordLineageArgs,
} from "../../adapter/storage/event-store.ts";
import { silentLogger } from "../../contracts/logger.ts";
import type { Registry } from "../../modules/registry.ts";
import { orderAggregateEntry } from "../test-support.ts";
import { buildAggregates } from "./build-aggregates.ts";
import { EVENT_LINEAGE, recordEventLineages, storedLineageOf } from "./stored-lineage.ts";

// `OrderPlaced` was stored as `OrderCreated`, then `OrderMade`, and took `OrderImported` in;
// `OrderNoted`, once `NoteAdded`, is retired.
const aggregates = buildAggregates({
  registry: {
    aggregates: {
      order: {
        ...orderAggregateEntry(),
        retired: { orderNoted: { retired: true } },
        upcasts: {
          orderPlaced: { formerly: ["OrderCreated", "OrderMade"], merged: ["OrderImported"] },
          orderNoted: { formerly: ["NoteAdded"] },
        },
      },
    },
    readModels: {},
  } as unknown as Registry,
  ports: {},
});

const row = (name: string, identity: string, role: LineageRole): LineageName => ({
  kind: EVENT_LINEAGE,
  scope: "order",
  name,
  identity,
  role,
});

const identities = (resolved: ReturnType<typeof storedLineageOf>) =>
  Object.fromEntries(
    [...(resolved.aggregates.byName.order?.lineage ?? [])].map(([name, of]) => [name, of.identity]),
  );

describe("storedLineageOf", () => {
  it("records every name of each event's lineage, by its role, on a store that recorded none, and keys each as before", () => {
    const resolved = storedLineageOf({ aggregates, names: [] });
    expect(resolved.aggregates).toBe(aggregates);
    expect(resolved.problems).toEqual([]);
    expect(resolved.changes).toEqual([
      row("NoteAdded", "NoteAdded", "former"),
      row("OrderArchived", "OrderArchived", "current"),
      row("OrderCreated", "OrderCreated", "former"),
      row("OrderImported", "OrderCreated", "merged"),
      row("OrderMade", "OrderCreated", "former"),
      row("OrderNoted", "NoteAdded", "retired"),
      row("OrderPaid", "OrderPaid", "current"),
      row("OrderPlaced", "OrderCreated", "current"),
    ]);
  });

  it("keys every name of a lineage by the identity the store recorded for it, what commands reach included", () => {
    // `OrderMade`, renamed `OrderPlaced`, then `OrderCreated`, then back.
    const names = [
      row("OrderMade", "OrderMade", "former"),
      row("OrderPlaced", "OrderMade", "former"),
      row("OrderCreated", "OrderMade", "current"),
      row("NoteAdded", "NoteAdded", "former"),
      row("OrderNoted", "NoteAdded", "retired"),
    ];
    const resolved = storedLineageOf({ aggregates, names });
    expect(resolved.problems).toEqual([]);
    expect(identities(resolved)).toEqual({
      OrderCreated: "OrderMade",
      OrderMade: "OrderMade",
      OrderImported: "OrderMade",
      OrderPlaced: "OrderMade",
      NoteAdded: "NoteAdded",
      OrderNoted: "NoteAdded",
      OrderPaid: "OrderPaid",
      OrderArchived: "OrderArchived",
    });
    const order = resolved.aggregates.byName.order;
    expect(resolved.aggregates.commandsByType.PlaceOrder?.aggregate).toBe(order);
    expect(resolved.aggregates.storedMarks).toBe(aggregates.storedMarks);
    const again = storedLineageOf({ aggregates: resolved.aggregates, names });
    expect(again.aggregates).toBe(resolved.aggregates);
    expect(again.changes).toEqual(resolved.changes);
  });

  it("says what refuses each conflict, naming the aggregate and the event, in code-point order", () => {
    const problems = (names: readonly LineageName[]) =>
      storedLineageOf({ aggregates, names }).problems;
    expect(
      problems([
        row("OrderPaid", "OrderPlaced", "former"),
        row("OrderPlaced", "OrderPlaced", "current"),
      ]),
    ).toEqual([
      'order.OrderPaid, order.OrderPlaced: the store holds "OrderPaid" and "OrderPlaced" as names of one event, so two events cannot take them: keep each in formerly or merged of one event, and give a new event a name the store never held; if this code is older than a rename or a merge of them, deploy the newer code: roll forward, never back',
    ]);
    expect(
      problems([
        row("OrderCreated", "OrderCreated", "current"),
        row("OrderMade", "OrderMade", "current"),
      ]),
    ).toEqual([
      'order.OrderPlaced: the store holds "OrderCreated" and "OrderMade" as names of different events: list in merged the names of an event it takes in, and in formerly only those it had itself',
    ]);
    expect(
      problems([
        row("OrderPaid", "OrderPaid", "former"),
        row("OrderSettled", "OrderPaid", "current"),
      ]),
    ).toEqual([
      'order.OrderPaid: it takes "OrderPaid", which the store holds as a name of the event "OrderSettled", which this code does not declare: if OrderPaid is that event renamed back, list "OrderSettled" in its formerly; if it is a new event, give it a name the store never held; if this code is older than the rename, deploy the newer code: roll forward, never back',
    ]);
    expect(
      problems([
        row("OrderCreated", "OrderCreated", "former"),
        row("OrderImported", "OrderCreated", "merged"),
        row("OrderMade", "OrderCreated", "former"),
        row("OrderBooked", "OrderCreated", "current"),
      ]),
    ).toEqual([
      'order.OrderPlaced: it takes "OrderCreated", "OrderImported" and "OrderMade", which the store holds as names of the event "OrderBooked", which this code does not declare: if OrderPlaced is that event renamed back, list "OrderBooked" in its formerly; if it is a new event, give it a name the store never held; if this code is older than the rename, deploy the newer code: roll forward, never back',
    ]);
    expect(
      problems([
        row("OrderImported", "OrderBought", "former"),
        row("OrderBought", "OrderBought", "current"),
      ]),
    ).toEqual([
      'order.OrderPlaced: merged takes in "OrderImported", which the store holds as a name of the event "OrderBought": list "OrderBought" in merged too, since a merge takes in a whole event',
    ]);
    expect(problems([row("OrderArchived", "OrderArchived", "retired")])).toEqual([
      'order.OrderArchived: "OrderArchived" was retired, so no event takes its name again: give the event another, with "OrderArchived" in its formerly if it reads the events retired under it',
    ]);
    expect(
      problems([
        row("OrderMade", "OrderPlaced", "merged"),
        row("OrderImported", "OrderPlaced", "former"),
        row("OrderPlaced", "OrderPlaced", "current"),
      ]),
    ).toEqual([
      'order.OrderPlaced: the store holds "OrderImported" as a name of this event itself, not of one merged into it: list it in formerly, not in merged',
      'order.OrderPlaced: the store holds "OrderMade" as merged into "OrderPlaced", so it stays in merged: list it there, never in formerly nor as an event\'s name',
    ]);
  });
});

describe("recordEventLineages", () => {
  // A store whose lineages read as `names`, which keeps what each call records.
  const storeOf = (names: readonly LineageName[]) => {
    const recorded: RecordLineageArgs[] = [];
    return {
      recorded,
      eventStore: {
        lineageNames: async () => names,
        recordLineage: async (args: RecordLineageArgs) => {
          recorded.push(args);
        },
      },
    };
  };

  it("records what the store holds otherwise as it reads now, not as a start read it", async () => {
    // Another start recorded `OrderPaid` and every name of `OrderPlaced`'s lineage since.
    const { recorded, eventStore } = storeOf([
      row("OrderCreated", "OrderCreated", "former"),
      row("OrderImported", "OrderCreated", "merged"),
      row("OrderMade", "OrderCreated", "former"),
      row("OrderPaid", "OrderPaid", "current"),
      row("OrderPlaced", "OrderCreated", "current"),
    ]);
    await recordEventLineages({ eventStore, aggregates, logger: silentLogger });
    expect(recorded).toEqual([
      {
        names: [
          row("NoteAdded", "NoteAdded", "former"),
          row("OrderArchived", "OrderArchived", "current"),
          row("OrderNoted", "NoteAdded", "retired"),
        ],
      },
    ]);
  });

  it("records nothing when the store holds every lineage as declared", async () => {
    const { recorded, eventStore } = storeOf(storedLineageOf({ aggregates, names: [] }).changes);
    await recordEventLineages({ eventStore, aggregates, logger: silentLogger });
    expect(recorded).toEqual([]);
  });

  it("records nothing over lineages recorded since that refuse the code, and warns saying so", async () => {
    // A start since retired `OrderArchived`.
    const { recorded, eventStore } = storeOf([row("OrderArchived", "OrderArchived", "retired")]);
    const warnings: unknown[] = [];
    await recordEventLineages({
      eventStore,
      aggregates,
      logger: { ...silentLogger, warn: (message, fields) => warnings.push([message, fields]) },
    });
    expect(recorded).toEqual([]);
    expect(warnings).toEqual([
      [
        "the event lineages recorded since this instance started refuse its code, which records none of its own: deploy the newer code",
        {
          problems: [
            'order.OrderArchived: "OrderArchived" was retired, so no event takes its name again: give the event another, with "OrderArchived" in its formerly if it reads the events retired under it',
          ],
        },
      ],
    ]);
  });
});
