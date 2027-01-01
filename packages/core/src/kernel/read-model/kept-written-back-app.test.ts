import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import type { Table } from "../../adapter/storage/table.ts";
import { memory } from "../../memory/index.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { RestrictionBasis } from "../../modules/personal-data.ts";
import type { Registry } from "../../modules/registry.ts";
import type { FieldsArgs } from "../../modules/view.ts";
import { createTestApp } from "../../testing/index.ts";
import { stamped } from "../../testing/stamped.ts";

// What a projection writes of a row it read, or of the event, once a forgetting kept the row.

interface Row {
  readonly rowId: string;
  readonly customerId: string;
  readonly address?: string | null;
  readonly contract?: string | null;
  readonly email?: string | null;
  readonly plain?: string | null;
  readonly all?: readonly (string | null | undefined)[] | null;
  readonly since?: Date | null;
}

type Fields = { readonly [Field in keyof Row]?: Row[Field] | undefined };

interface Payload {
  readonly rowId: string;
  readonly address: string | null;
  readonly contract: string | null;
  readonly email: string | null;
}

interface Projecting {
  readonly event: { readonly aggregateId: string; readonly payload: Payload };
  readonly table: Table<Row>;
  readonly client: {
    readonly raw: unknown;
    all(sql: string, params: readonly unknown[]): Promise<readonly Row[]>;
  };
}

type Project = (args: Projecting) => Promise<unknown>;

const OLD = "12 Old Street";
const NEW = " 34 New Avenue ";

interface Deploy {
  // Whether `plain` is kept in the clear.
  readonly clear?: boolean;
  // The category of the events' contract.
  readonly contractIn?: string;
  // The category of the events' address, and of every column that keeps it unless `columnsIn` says.
  readonly addressIn?: string;
  readonly columnsIn?: string;
  // A second projection of `moved`, which runs after the project's own.
  readonly afterMoved?: Project;
  // That of an event that only says something, of the person's in `contact` or of nobody's.
  readonly onSaid?: Project;
}

const category = (name: string) => ({ category: name as never });

const registryOf = (
  onMoved: Project,
  {
    clear = true,
    contractIn = "contracts",
    addressIn = "invoices",
    columnsIn = addressIn,
    afterMoved = async () => {},
    onSaid = async () => {},
  }: Deploy,
) => {
  const kept = {
    basis: "legal-obligation",
    retention: "6y",
    purposes: ["Serve the person"],
    holds: ["identifiers"],
    sources: ["data-subject"],
  };
  const payload = ({ z, personal, notPersonal }: EventPayloadArgs) =>
    z.object({
      rowId: notPersonal(z.string()),
      address: personal(z.string(), category(addressIn)),
      contract: personal(z.string(), category(contractIn)),
      email: personal(z.string(), category("contact")),
    });
  const appending = (event: string) => ({
    module: {
      payload: ({ z, notPersonal }: CommandPayloadArgs) =>
        z.object({
          customerId: notPersonal(z.string()),
          rowId: notPersonal(z.string()),
          address: notPersonal(z.string()),
          contract: notPersonal(z.string()),
          email: notPersonal(z.string()),
        }),
      handler: ({
        command: {
          payload: { customerId: _, ...fields },
        },
        events,
      }: {
        command: { payload: Payload & { customerId: string } };
        events: Record<string, (payload: unknown) => unknown>;
      }) => [events[event]?.(fields)],
    },
  });
  const saying = (event: string) => ({
    module: {
      payload: ({ z, notPersonal }: CommandPayloadArgs) =>
        z.object({ customerId: notPersonal(z.string()), said: notPersonal(z.string()) }),
      handler: ({
        command,
        events,
      }: {
        command: { payload: { readonly said: string } };
        events: Record<string, (payload: unknown) => unknown>;
      }) => [events[event]?.({ said: command.payload.said })],
    },
  });
  return stamped({
    personalData: {
      laws: ["gdpr"],
      automatedDecisions: {},
      categories: {
        invoices: kept,
        contracts: { ...kept, retention: "1y" },
        contact: { ...kept, basis: "consent", retention: "1y" },
      },
    },
    aggregates: {
      customer: {
        state: { initialState: {} },
        events: {
          ordered: { payload, evolve: () => ({}) },
          moved: { payload, evolve: () => ({}) },
          mailed: {
            payload: ({ z, personal }: EventPayloadArgs) =>
              z.object({ said: personal(z.string(), category("contact")) }),
            evolve: () => ({}),
          },
          noted: {
            payload: ({ z, notPersonal }: EventPayloadArgs) =>
              z.object({ said: notPersonal(z.string()) }),
            evolve: () => ({}),
          },
        },
        commands: {
          order: appending("ordered"),
          move: appending("moved"),
          mail: saying("mailed"),
          note: saying("noted"),
        },
        policies: {},
        processes: {},
      },
    },
    readModels: {
      homes: {
        view: {
          fields: ({ f }: FieldsArgs) => ({
            rowId: f.string().primaryKey().notPersonal(),
            customerId: f.string().index().person(),
            address: f.string().optional().personal(category(columnsIn)),
            contract: f.string().optional().personal(category("contracts")),
            email: f.string().optional().personal(category("contact")),
            plain: f
              .string()
              .optional()
              .personal({ ...category(columnsIn), ...(clear ? { clear: true } : {}) }),
            all: f.json().optional().personal(category(columnsIn)),
            since: f.date().optional().personal(category(columnsIn)),
          }),
        },
        projections: {
          customer: {
            ordered: {
              project: ({ event: { aggregateId, payload }, table }: Projecting) =>
                table.upsert({
                  customerId: aggregateId,
                  ...payload,
                  plain: payload.address,
                }),
            },
            moved: { project: onMoved },
            afterMoved: { on: ["Moved"], project: afterMoved },
            mailed: { project: onSaid },
            noted: { project: onSaid },
          },
          // What a field kept in the clear asks of a read model, which a forgetting that keeps it
          // leaves alone.
          bounda: { personalDataForgotten: { project: async () => {} } },
        },
        queries: {
          homes: {
            handler: ({ table }: { table: Table<Row> }) =>
              table.findMany({ orderBy: { field: "rowId", direction: "asc" } }),
          },
        },
      },
    },
  } as unknown as Registry);
};

const adapters: readonly (readonly [string, () => Adapter])[] = [
  ["in memory", () => memory()],
  ["SQLite (node:sqlite)", () => createNodeSqliteAdapter().adapter],
];

const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

const setUp = async (adapter: Adapter, project: Project, deploy: Deploy = {}) => {
  const { app, clock } = await createTestApp({ registry: registryOf(project, deploy), adapter });
  stops.push(() => app.stop());
  const queries = app.queries as unknown as Record<
    string,
    (payload?: unknown, options?: { includeRestricted?: RestrictionBasis }) => Promise<Row[]>
  >;
  const commands = app.commands as unknown as Record<
    string,
    (payload: unknown) => Promise<unknown>
  >;
  const send = async (command: string, rowId: string, address: string): Promise<void> => {
    await commands[command]?.({
      customerId: "ana",
      rowId,
      address,
      contract: `Contract at ${address}`,
      email: `${rowId}@x`,
    });
  };
  const saying = (command: string) => async (said: string) => {
    await commands[command]?.({ customerId: "ana", said });
    await app.runUntilIdle();
    clock.advance(1_000);
  };
  const sent =
    (command: string) =>
    async (rowId: string, address: string): Promise<void> => {
      await send(command, rowId, address);
      await app.runUntilIdle();
      clock.advance(1_000);
    };
  // The fields that hold something, of each row the query answers.
  const rows = async (includeRestricted?: RestrictionBasis) =>
    ((await queries.homes?.(undefined, includeRestricted && { includeRestricted })) ?? []).map(
      ({ customerId: _, ...row }) =>
        Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null)),
    );
  const read = async () => ({ open: await rows(), kept: await rows("erasure-exemption") });
  return {
    app,
    send,
    order: sent("order"),
    move: sent("move"),
    mail: saying("mail"),
    note: saying("note"),
    // Their events are projected in one batch.
    moveTogether: async (...moves: readonly (readonly [string, string])[]) => {
      for (const [rowId, address] of moves) await send("move", rowId, address);
      await app.runUntilIdle();
      clock.advance(1_000);
    },
    forget: async (...categories: readonly string[]) => {
      await app.forget("ana", categories.length === 0 ? {} : { categories: categories as never });
      await app.runUntilIdle();
      clock.advance(1_000);
    },
    read,
    pass: async (days: number) => {
      clock.advance(days * 86_400_000);
      await app.runUntilIdle();
    },
    // What the read model answers, live and rebuilt, which are to be the same.
    settled: async () => {
      const live = await read();
      await app.rebuildReadModel("homes");
      expect(await read()).toEqual(live);
      return live;
    },
  };
};

const rowOf = async (table: Table<Row>): Promise<Row> => {
  const row = await table.findOne({ rowId: "r-1" });
  if (row === null) throw new Error("No row");
  return row;
};

// A row of its own, so that whether a query on no basis answers it says which key it is under.
const into =
  (write: (row: Row, payload: Payload) => Fields): Project =>
  async ({ event: { aggregateId, payload }, table }) => {
    const row = await rowOf(table);
    await table.upsert({ rowId: "r-2", customerId: aggregateId, ...write(row, payload) } as Row);
  };

describe.each(adapters)("a row kept and read by a projection, %s", (_, adapterOf) => {
  const moved = async (project: Project, address = NEW) => {
    const world = await setUp(adapterOf(), project);
    await world.order("r-1", OLD);
    await world.forget();
    await world.move("r-2", address);
    return world;
  };

  it.each<[string, (row: Row, payload: Payload) => Fields, Fields]>([
    ["as it is", (row) => ({ address: row.address }), { address: OLD }],
    ["in a list", (row) => ({ all: [row.address] }), { all: [OLD] }],
    [
      "in a list with what the event gives",
      (row, { address }) => ({ all: [row.address, address] }),
      { all: [OLD, NEW] },
    ],
    [
      "in capitals",
      (row) => ({ address: row.address?.toUpperCase() }),
      { address: "12 OLD STREET" },
    ],
    ["a piece of it", (row) => ({ address: row.address?.slice(0, 2) }), { address: "12" }],
    ["from a clear field", (row) => ({ address: row.plain }), { address: OLD }],
    ["into a clear field", (row) => ({ plain: row.address }), { plain: OLD }],
    ["into another category kept", (row) => ({ contract: row.address }), { contract: OLD }],
    [
      "composed with what the event gives",
      (row, { address }) => ({ address: `${row.address};${address}` }),
      { address: `${OLD};${NEW}` },
    ],
    [
      "nothing of it, but what the event gives made into something else",
      (_row, { address }) => ({ address: `Lives at ${address}` }),
      { address: `Lives at ${NEW}` },
    ],
  ])("keeps restricted what it writes %s", async (_how, write, written) => {
    const { settled } = await moved(into(write));
    expect(await settled()).toEqual({
      open: [],
      kept: [
        { rowId: "r-1", address: OLD, contract: `Contract at ${OLD}`, plain: OLD },
        { rowId: "r-2", ...written },
      ],
    });
  });

  it("forgets what it writes of it into a category the forgetting destroyed, though the person holds a key of it again", async () => {
    const { settled } = await moved(into((row) => ({ email: row.address })));
    expect(await settled()).toEqual({
      open: [{ rowId: "r-2" }],
      kept: [
        { rowId: "r-1", address: OLD, contract: `Contract at ${OLD}`, plain: OLD },
        { rowId: "r-2" },
      ],
    });
  });

  it.each<[string, (payload: Payload) => string | null, string]>([
    ["as it is", ({ address }) => address, NEW],
    ["trimmed", ({ address }) => address?.trim() ?? null, "34 New Avenue"],
    ["in capitals", ({ address }) => address?.toUpperCase() ?? null, " 34 NEW AVENUE "],
  ])("reads on no basis what the event gives, written %s", async (_how, write, written) => {
    const { settled } = await moved(into((_row, payload) => ({ address: write(payload) })));
    const { open } = await settled();
    expect(open).toEqual([{ rowId: "r-2", address: written }]);
  });

  it("reads on no basis what a person back gives into the field that held the kept value, once nothing kept is left in the row", async () => {
    const back: Project = async ({ event: { payload }, table }) => {
      const row = await rowOf(table);
      await table.upsert({ ...row, address: payload.address });
      if (payload.rowId === "r-2") return;
      const { address, contract, email } = payload;
      await table.upsert({ ...row, address, contract, plain: address, email });
    };
    const { move, read, settled } = await moved(back);
    // A field kept beside it hides the row whole.
    expect(await read()).toEqual({
      open: [],
      kept: [{ rowId: "r-1", address: NEW, contract: `Contract at ${OLD}`, plain: OLD }],
    });
    await move("r-3", NEW);
    expect((await settled()).open).toEqual([
      { rowId: "r-1", address: NEW, contract: `Contract at ${NEW}`, plain: NEW, email: "r-3@x" },
    ]);
  });

  it("reads on no basis the same value given again", async () => {
    const { settled } = await moved(
      into((_row, { address }) => ({ address })),
      OLD,
    );
    expect((await settled()).open).toEqual([{ rowId: "r-2", address: OLD }]);
  });

  it("reads on no basis what it makes of what the event gives into the kept row, without reading it", async () => {
    const { settled } = await moved(async ({ event: { payload }, table }) => {
      const label = `Lives at ${payload.address}`;
      await table.update({ rowId: "r-1" }, { address: label, contract: label, plain: label });
    });
    const label = `Lives at ${NEW}`;
    expect((await settled()).open).toEqual([
      { rowId: "r-1", address: label, contract: label, plain: label },
    ]);
  });

  it("keeps each field of a row written whole, and one updated alone, under the key it was read under", async () => {
    const whole: Project = async ({ event: { payload }, table }) => {
      const row = await rowOf(table);
      await table.upsert(row);
      await table.update({ rowId: "r-1" }, { contract: row.contract ?? null });
      await table.upsert({ ...row, rowId: payload.rowId });
    };
    const { forget, order, move, settled } = await moved(whole);
    const row = { address: OLD, contract: `Contract at ${OLD}`, plain: OLD };
    await order("r-3", NEW);
    await forget();
    await move("r-4", NEW);
    expect(await settled()).toEqual({
      open: [],
      kept: [
        { rowId: "r-1", ...row },
        { rowId: "r-2", ...row },
        { rowId: "r-3", address: NEW, contract: `Contract at ${NEW}`, plain: NEW },
        { rowId: "r-4", ...row },
      ],
    });
  });

  it("leaves in force what the event's next projection makes of it, having read nothing", async () => {
    const { order, forget, move, settled } = await setUp(
      adapterOf(),
      into((row) => ({ address: row.address })),
      {
        afterMoved: async ({ event: { aggregateId: customerId, payload }, table }) =>
          table.upsert({ rowId: "r-3", customerId, address: `Lives at ${payload.address}` }),
      },
    );
    await order("r-1", OLD);
    await forget();
    await move("r-2", NEW);
    expect((await settled()).open).toEqual([{ rowId: "r-3", address: `Lives at ${NEW}` }]);
  });

  it("leaves in force what is made of the batch's next event, nothing read while it was projected", async () => {
    const { order, forget, moveTogether, settled } = await setUp(
      adapterOf(),
      async ({ event: { aggregateId: customerId, payload }, table }) => {
        const { rowId } = payload;
        const of = rowId === "r-2" ? (await rowOf(table)).address : payload.address;
        await table.upsert({ rowId, customerId, address: `Lives at ${of}` });
      },
    );
    await order("r-1", OLD);
    await forget();
    await moveTogether(["r-2", NEW], ["r-3", NEW]);
    const { open, kept } = await settled();
    expect(open).toEqual([{ rowId: "r-3", address: `Lives at ${NEW}` }]);
    expect(kept).toContainEqual({ rowId: "r-2", address: `Lives at ${OLD}` });
  });

  it("leaves in force a date and a list read in force beside a kept value, written back equal and not the same object", async () => {
    const { order, forget, move, settled } = await setUp(
      adapterOf(),
      async ({ event: { aggregateId: customerId, payload }, table }) => {
        const { rowId } = payload;
        if (rowId === "r-2") {
          await table.upsert({ rowId, customerId, since: new Date(86_400_000), all: ["a", "b"] });
          return;
        }
        await rowOf(table);
        const read = await table.findOne({ rowId: "r-2" });
        await table.upsert({
          rowId,
          customerId,
          since: new Date(read?.since ?? 0),
          all: [...(read?.all ?? [])],
        });
      },
    );
    await order("r-1", OLD);
    await forget();
    await move("r-2", NEW);
    await move("r-3", NEW);
    const row = { since: new Date(86_400_000), all: ["a", "b"] };
    expect((await settled()).open).toEqual([
      { rowId: "r-2", ...row },
      { rowId: "r-3", ...row },
    ]);
  });

  it.each<[string, string, number]>([
    ["it writes one without reading", "unread", 0],
    ["the retention of the kept one ends", "r-4", 3 * 365],
  ])(
    "restricts again, at each event, what it composes in a row it reads, until %s",
    async (_until, last, days) => {
      const project: Project = async ({ event: { aggregateId: customerId, payload }, table }) => {
        const address = `Lives at ${payload.address}`;
        if (payload.rowId === "unread") return table.update({ rowId: "card" }, { address });
        const card = await table.findOne({ rowId: "card" });
        return table.upsert({ ...card, rowId: "card", customerId, address });
      };
      const { forget, move, pass, read } = await setUp(adapterOf(), project);
      await move("r-1", OLD);
      await forget();
      for (const rowId of ["r-2", "r-3"]) {
        await pass(2 * 365);
        await move(rowId, NEW);
        expect((await read()).open).toEqual([]);
      }
      await pass(days);
      await move(last, NEW);
      const open = [{ rowId: "card", address: `Lives at ${NEW}` }];
      expect((await read()).open).toEqual(open);
      await move("r-5", NEW);
      expect((await read()).open).toEqual(open);
    },
  );

  it("leaves in force what a projection that read nothing kept writes, whatever others read", async () => {
    const { order, move, settled } = await setUp(
      adapterOf(),
      into((row) => ({ address: `Lives at ${row.address}` })),
    );
    await order("r-1", OLD);
    await move("r-2", NEW);
    expect((await settled()).open).toContainEqual({
      rowId: "r-2",
      address: `Lives at ${OLD}`,
    });
  });
});

describe.each(adapters)("a kept value written back of a person who is back, %s", (_, adapterOf) => {
  const YES = "yes";
  const back = async (project: Project, deploy: Deploy = {}) => {
    const world = await setUp(adapterOf(), async () => {}, { ...deploy, onSaid: project });
    await world.order("r-1", YES);
    await world.forget();
    await world.order("r-3", NEW);
    return world;
  };
  const given = (address: string) => ({
    rowId: "r-3",
    address,
    contract: `Contract at ${address}`,
    plain: address,
    email: "r-3@x",
  });

  it.each<["mail" | "note", string]>([
    ["mail", "the person's in another category"],
    ["note", "nobody's"],
  ])("stays restricted at an event that says the same as %s: %s", async (command) => {
    const world = await back(async ({ table }) => {
      const row = await rowOf(table);
      await table.upsert(row);
      await table.upsert({ ...row, rowId: "r-2", address: row.address?.toUpperCase() ?? null });
    });
    await world[command](YES);
    const { open, kept } = await world.settled();
    expect(open).toEqual([given(NEW)]);
    const row = { address: YES, contract: `Contract at ${YES}`, plain: YES };
    expect(kept).toEqual([
      { rowId: "r-1", ...row },
      { rowId: "r-2", ...row, address: "YES" },
      given(NEW),
    ]);
  });

  it("is in force as the event gives it, for one the rows read never held", async () => {
    const said: Project = async ({ event: { aggregateId: customerId, payload }, table }) => {
      await rowOf(table);
      const { said: address } = payload as unknown as { readonly said: string };
      await table.upsert({ rowId: "r-2", customerId, address });
    };
    const world = await back(said);
    await world.mail(OLD);
    expect((await world.settled()).open).toEqual([{ rowId: "r-2", address: OLD }, given(NEW)]);
    await world.note("no");
    expect((await world.settled()).open).toEqual([{ rowId: "r-2", address: "no" }, given(NEW)]);
  });

  it("is in force once the person gives it again in a field of its category", async () => {
    const project = into((row) => ({ address: row.address }));
    const world = await setUp(adapterOf(), project);
    await world.order("r-1", YES);
    await world.forget();
    await world.move("r-2", ` ${YES}`);
    expect((await world.settled()).open).toEqual([{ rowId: "r-2", address: YES }]);
  });
});

// A move to a category that keeps less waits to be accepted, and what was kept stays meanwhile
// under the key of the one it leaves.
it.each(
  adapters.flatMap(([name, adapterOf]) => [
    { name, adapterOf, before: false, when: "since" },
    { name, adapterOf, before: true, when: "before" },
  ]),
)(
  "lifts a kept value of a category half moved only where the person gives it again in a field that moves, $when the deploy, $name",
  async ({ adapterOf, before }) => {
    const adapter = adapterOf();
    const project = into((row) => ({ address: row.address }));
    const first = await setUp(adapter, project, { clear: false });
    await first.order("r-1", OLD);
    await first.forget();
    await first.order("r-3", NEW);
    if (before) await first.move("r-2", OLD);
    await first.app.stop();
    const next = await setUp(adapter, project, {
      clear: false,
      addressIn: "contracts",
      onSaid: project,
    });
    await next.app.runUntilIdle();
    const opened = async () => (await next.settled()).open.filter(({ rowId }) => rowId === "r-2");
    if (!before) {
      for (const say of [next.mail, next.note]) {
        await say(OLD);
        expect(await opened()).toEqual([]);
      }
      expect((await next.read()).kept).toContainEqual({ rowId: "r-2", address: OLD });
      await next.move("r-2", OLD);
    }
    expect(await opened()).toEqual([{ rowId: "r-2", address: OLD }]);
  },
);

// The walk that moves what the events hold to their new category has yet to run, or waits.
describe.each(
  adapters.flatMap(([name, adapterOf]) =>
    (["contracts", "invoices"] as const).map((from) => ({
      name,
      adapterOf,
      from,
      to: from === "contracts" ? "invoices" : "contracts",
    })),
  ),
)(
  "a read model rebuilt as its values are to move from $from to $to, $name",
  ({ adapterOf, from, to }) => {
    const project = into(({ address }) => ({ address }));
    const ordered = async (then: (world: Awaited<ReturnType<typeof setUp>>) => Promise<void>) => {
      const adapter = adapterOf();
      const first = await setUp(adapter, project, {
        clear: false,
        addressIn: from,
        contractIn: to,
      });
      await first.order("r-1", OLD);
      await then(first);
      await first.app.stop();
      const next = await setUp(adapter, project, { clear: false, addressIn: to, contractIn: to });
      await next.app.rebuildReadModel("homes");
      return next;
    };
    const shown = async (world: Awaited<ReturnType<typeof setUp>>) => {
      const { open, kept } = await world.read();
      return [open, kept].map((rows) => rows.map(({ address }) => address));
    };

    it("restricts what a forgetting had kept, before they move and after", async () => {
      const next = await ordered((first) => first.forget(from));
      expect(await shown(next)).toEqual([[undefined], [OLD]]);
      await next.app.runUntilIdle();
      expect(await shown(next)).toEqual([[undefined], [OLD]]);
    });

    it("shows what nobody forgot, for as long as the column's category keeps it", async () => {
      const next = await ordered(async () => {});
      expect(await shown(next)).toEqual([[OLD], [OLD]]);
      await next.pass(1);
      await next.pass(400);
      await next.pass(1);
      const left = to === "invoices" ? OLD : undefined;
      expect(await shown(next)).toEqual([[left], [left]]);
    });
  },
);

// Filled again under the category the columns are in now, the rows tell nothing of the one they left.
it.each(
  adapters.flatMap(([name, adapterOf]) => [
    { name, adapterOf, rebuilt: false, when: "not rebuilt" },
    { name, adapterOf, rebuilt: true, when: "rebuilt" },
  ]),
)(
  "leaves restricted a kept value given again in a field left in the category its column moved from, $when, $name",
  async ({ adapterOf, rebuilt }) => {
    const adapter = adapterOf();
    const project = into((row) => ({ address: row.address, plain: row.plain }));
    const first = await setUp(adapter, project);
    await first.order("r-1", OLD);
    await first.forget();
    await first.order("r-3", NEW);
    await first.app.stop();
    const next = await setUp(adapter, project, { columnsIn: "contracts" });
    if (rebuilt) await next.app.rebuildReadModel("homes");
    await next.move("r-2", OLD);
    const { open, kept } = await next.settled();
    expect(open.map(({ rowId }) => rowId)).toEqual(["r-3"]);
    expect(kept).toContainEqual({ rowId: "r-2", address: OLD, plain: OLD });
  },
);

it.each(adapters)(
  "tells apart what an event holds in force and kept in one category, however it gives it, %s",
  async (_, adapterOf) => {
    const adapter = adapterOf();
    const project: Project = async ({ event: { aggregateId: customerId, payload }, table }) => {
      const given = {
        address: payload.address,
        contract: payload.contract,
        "address-upper": payload.address?.toUpperCase(),
        "contract-upper": payload.contract?.toUpperCase(),
        composed: `${payload.address}!`,
      };
      for (const [rowId, address] of Object.entries(given)) {
        await table.upsert({ rowId, customerId, address: address ?? null });
      }
    };
    const first = await setUp(adapter, project);
    await first.move("r-1", OLD);
    await first.forget("contracts");
    await first.app.stop();
    // Both are of `invoices` from now on, the contract kept.
    const next = await setUp(adapter, project, { contractIn: "invoices" });
    await next.app.runUntilIdle();
    await next.app.rebuildReadModel("homes");
    const { open, kept } = await next.read();
    expect(open).toEqual([
      { rowId: "address", address: OLD },
      { rowId: "address-upper", address: OLD.toUpperCase() },
    ]);
    expect(kept).toHaveLength(5);
  },
);

it.each(adapters)(
  "writes back in force what it read in force, though the event holds a kept value of the category, %s",
  async (_, adapterOf) => {
    const adapter = adapterOf();
    const project: Project = async ({ event: { aggregateId: customerId, payload }, table }) => {
      const card = await table.findOne({ rowId: "card" });
      await table.upsert({
        ...(card ?? { rowId: "card", customerId, address: payload.address }),
        plain: payload.address,
      });
      // Known: what is made of it goes under the kept key, as it may come of the kept contract.
      if (card !== null) {
        await table.upsert({ rowId: "made", customerId, address: `Lives at ${card.address}` });
      }
    };
    const first = await setUp(adapter, project, { clear: false });
    await first.move("r-1", OLD);
    await first.move("r-2", NEW);
    const [card, made] = [
      { rowId: "card", address: OLD, plain: NEW },
      { rowId: "made", address: `Lives at ${OLD}` },
    ];
    await first.forget("contracts");
    expect(await first.settled()).toEqual({ open: [card, made], kept: [card, made] });
    await first.app.stop();
    // Each event holds both in `invoices` from now on, the contract kept.
    const next = await setUp(adapter, project, { clear: false, contractIn: "invoices" });
    await next.app.runUntilIdle();
    await next.app.rebuildReadModel("homes");
    expect(await next.read()).toEqual({ open: [card], kept: [card, made] });
  },
);

describe.each(adapters)(
  "a value in the clear written back before its forgetting is projected, of a person already back, %s",
  (_, adapterOf) => {
    it.each<[string, (payload: Payload) => Fields]>([
      ["alone in its row", () => ({})],
      ["beside a sealed one", ({ address }) => ({ address })],
    ])("stays restricted, %s", async (_how, beside) => {
      const project: Project = async ({ event: { aggregateId: customerId, payload }, table }) => {
        const { rowId } = payload;
        if (rowId !== "r-2") {
          const given = { plain: payload.address, ...beside(payload) };
          await table.upsert({ rowId, customerId, ...given } as Row);
          return;
        }
        const row = await rowOf(table);
        await table.upsert(row);
        await table.upsert({ ...row, rowId });
      };
      const { app, move, send, settled } = await setUp(adapterOf(), project);
      await move("r-1", OLD);
      await send("move", "r-2", NEW);
      await app.forget("ana");
      await send("move", "r-3", NEW);
      await app.runUntilIdle();
      const row = (rowId: string, address: string) => ({
        rowId,
        plain: address,
        ...beside({ address } as Payload),
      });
      const back = row("r-3", NEW);
      expect(await settled()).toEqual({
        open: [back],
        kept: [row("r-1", OLD), row("r-2", OLD), back],
      });
    });
  },
);

describe("a kept row read or written around the table", () => {
  it("keeps restricted what it read with a statement, on SQLite (node:sqlite)", async () => {
    const { order, forget, move, read } = await setUp(
      createNodeSqliteAdapter().adapter,
      async ({ event: { aggregateId }, table, client }) => {
        const [row] = await client.all(`SELECT * FROM bounda_rm_homes WHERE row_id = ?`, ["r-1"]);
        await table.upsert({
          rowId: "r-2",
          customerId: aggregateId,
          address: row?.address ?? null,
        });
      },
    );
    await order("r-1", OLD);
    await forget();
    await move("r-2", NEW);
    const { open, kept } = await read();
    expect(open).toEqual([]);
    expect(kept).toContainEqual({ rowId: "r-2", address: OLD });
  });

  // The driver of the memory adapter is its table, so a rebuild writes through it too, every event
  // in one batch, as no statement that names the table does.
  it("seals what the driver wrote under the key of the value read, or of the event that gives it, however many a batch holds", async () => {
    const { order, forget, move, settled } = await setUp(
      memory(),
      async ({ event: { aggregateId: customerId, payload }, table, client }) => {
        const row = await rowOf(table);
        const raw = client.raw as Table<Row>;
        await raw.upsert({ rowId: payload.rowId, customerId, address: payload.address });
        await raw.upsert({
          rowId: `${payload.rowId}-copy`,
          customerId,
          address: row.address ?? null,
        });
      },
    );
    await order("r-1", OLD);
    await move("r-2", "56 Kept Road");
    await forget();
    await move("r-3", NEW);
    const { open, kept } = await settled();
    expect(open).toEqual([{ rowId: "r-3", address: NEW }]);
    expect(kept.slice(1)).toEqual([
      { rowId: "r-2", address: "56 Kept Road" },
      { rowId: "r-2-copy", address: OLD },
      { rowId: "r-3", address: NEW },
      { rowId: "r-3-copy", address: OLD },
    ]);
  });
});

it("keeps restricted a value kept in the clear once a deploy seals its field", async () => {
  const { adapter } = createNodeSqliteAdapter();
  const first = await setUp(adapter, async () => {});
  await first.order("r-1", OLD);
  await first.forget();
  await first.order("r-2", NEW);
  const before = await first.read();
  expect(before.open).toEqual([
    { rowId: "r-2", address: NEW, contract: `Contract at ${NEW}`, plain: NEW, email: "r-2@x" },
  ]);
  expect(before.kept).toHaveLength(2);
  await first.app.stop();
  const next = await setUp(adapter, async () => {}, { clear: false });
  await next.app.runUntilIdle();
  expect(await next.read()).toEqual(before);
});

it.each(adapters)(
  "keeps restricted until its retention ends a row with nothing but a value kept in the clear, once a deploy seals its field, %s",
  async (_, adapterOf) => {
    const adapter = adapterOf();
    const project: Project = async ({ event: { aggregateId: customerId, payload }, table }) =>
      table.upsert({ rowId: payload.rowId, customerId, plain: payload.address });
    const first = await setUp(adapter, project);
    await first.move("r-1", OLD);
    await first.forget();
    await first.pass(400);
    await first.move("r-2", NEW);
    const [kept, given] = [
      { rowId: "r-1", plain: OLD },
      { rowId: "r-2", plain: NEW },
    ];
    await first.app.stop();
    const next = await setUp(adapter, project, { clear: false });
    await next.app.runUntilIdle();
    expect(await next.read()).toEqual({ open: [given], kept: [kept, given] });
    await next.pass(6 * 365 + 10);
    const ended = [{ rowId: "r-1" }, given];
    expect(await next.read()).toEqual({ open: ended, kept: ended });
  },
);

// Written from the event before the forgetting, in a column of another category: it goes by what
// forgettings do to either.
describe.each(adapters)(
  "a copy of a kept value in a column of another category, %s",
  (_, adapterOf) => {
    it.each<[string, readonly string[]]>([
      ["too", []],
      ["or not", ["contracts"]],
    ])(
      "is restricted, the column's category forgotten %s, and ends with the event's own value",
      async (_how, forgotten) => {
        const { app, move, forget, pass, read, settled } = await setUp(
          adapterOf(),
          async ({ event: { aggregateId: customerId, payload }, table }) =>
            table.upsert({ rowId: payload.rowId, customerId, address: payload.contract }),
        );
        await move("r-1", OLD);
        await forget(...forgotten);
        const copy = { rowId: "r-1", address: `Contract at ${OLD}` };
        expect(await settled()).toEqual({ open: [], kept: [copy] });
        await pass(400);
        const { events } = await app.exportPersonalData("ana");
        expect(JSON.stringify(events)).not.toContain("Contract at");
        expect((await read()).kept).toEqual([{ rowId: "r-1" }]);
        await app.rebuildReadModel("homes");
        expect((await read()).kept).toEqual([{ rowId: "r-1" }]);
      },
    );
  },
);
