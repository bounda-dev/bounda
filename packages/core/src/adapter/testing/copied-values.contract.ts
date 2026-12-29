import { afterEach, describe, expect, it } from "vitest";
import type { CommandPayloadArgs, EventPayloadArgs, PayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import type { FieldsArgs } from "../../modules/view.ts";
import { createTestApp, expectForgotten, expectRedacted } from "../../testing/index.ts";
import { stamped } from "../../testing/stamped.ts";
import type { Adapter } from "../adapter.ts";
import type { Table } from "../storage/table.ts";
import { markedLaterCases } from "./marked-later.ts";

export interface CopiedValuesContractArgs {
  /**
   * A fresh, empty database.
   */
  readonly create: () => Promise<Adapter>;
}

export interface CopiedValuesContractFunction {
  (args: CopiedValuesContractArgs): void;
}

const DAY_MS = 86_400_000;

type CardTypes = {
  readonly cardId: "string";
  readonly customerId: "string";
  readonly note: "lookup";
  readonly address: "sealed";
  readonly plain: "string";
  readonly gathered: "sealed";
  readonly filed: "lookup";
  readonly filedPlain: "string";
};

interface CardRow {
  readonly cardId: string;
  readonly customerId: string;
  readonly note?: string | null;
  readonly address?: string | null;
  readonly plain?: string | null;
  readonly gathered?: readonly (string | null)[] | null;
  readonly filed?: string | null;
  readonly filedPlain?: string | null;
}

type Cards = Table<CardRow, CardTypes>;

// What a card takes of the others it is made from.
type How =
  // Their note, sealed and in the clear, and their address.
  | "same"
  // A text that quotes their note.
  | "quoted"
  // The note of every one of them, in one value.
  | "gathered"
  // Their note, in columns of the category of their address.
  | "filed"
  // What was filed, where it was.
  | "refiled"
  // Their address, in the column of the note.
  | "lent"
  // The address a note is, in its own column.
  | "returned";

interface Wrote {
  readonly event: {
    readonly aggregateId: string;
    readonly payload: {
      readonly cardId: string;
      readonly note: string | null;
      readonly address: string | null;
    };
  };
  readonly table: Cards;
}

interface Copied {
  readonly event: {
    readonly aggregateId: string;
    readonly payload: { readonly cardId: string; readonly from: string; readonly how: How };
  };
  readonly table: Cards;
}

const wrote = ({ event, table }: Wrote): Promise<void> =>
  table.upsert({ customerId: event.aggregateId, ...event.payload });

const filed = async ({ event, table }: Wrote): Promise<void> => {
  const { cardId, note } = event.payload;
  const quoted = note === null ? null : `Filed for ${note}`;
  await table.upsert({ cardId, customerId: event.aggregateId, filed: note, filedPlain: quoted });
};

const copied = async ({ event, table }: Copied): Promise<void> => {
  const { cardId, from, how } = event.payload;
  const read: (CardRow | null)[] = [];
  for (const id of from.split(",")) read.push(await table.findOne({ cardId: id }));
  const note = read[0]?.note ?? null;
  await table.upsert({
    cardId,
    customerId: event.aggregateId,
    ...(how === "same" ? { note, address: read[0]?.address ?? null, plain: note } : {}),
    ...(how === "quoted" ? { note: `From them: ${note}` } : {}),
    ...(how === "gathered" ? { gathered: read.map((row) => row?.note ?? null) } : {}),
    ...(how === "filed" ? { filed: note, filedPlain: note } : {}),
    ...(how === "refiled"
      ? { filed: read[0]?.filed ?? null, filedPlain: read[0]?.filedPlain ?? null }
      : {}),
    ...(how === "lent" ? { note: read[0]?.address ?? null } : {}),
    ...(how === "returned" ? { address: note } : {}),
  });
};

const command = (event: string, fields: readonly string[]) => ({
  module: {
    payload: ({ z, notPersonal }: CommandPayloadArgs) =>
      z.object(
        Object.fromEntries(
          ["customerId", ...fields].map((field) => [field, notPersonal(z.string())]),
        ),
      ),
    handler: ({
      command: { payload },
      events,
    }: {
      command: { payload: Readonly<Record<string, string>> };
      events: Record<string, (payload: unknown) => unknown>;
    }) => {
      const { customerId: _, ...rest } = payload;
      return [events[event]?.(rest)];
    },
  },
});

const registry = (): Registry => {
  const kept = {
    basis: "legal-obligation",
    retention: "6y",
    purposes: ["Serve"],
    holds: ["identifiers"],
    sources: ["data-subject"],
  };
  const invoices = { category: "invoices" as never };
  const contact = { category: "contact" as never };
  return stamped({
    personalData: {
      laws: ["gdpr"],
      automatedDecisions: {},
      categories: { invoices: kept, contact: { ...kept, basis: "consent", retention: "1y" } },
    },
    aggregates: {
      customer: {
        stateFingerprint: "copied-values-contract",
        state: { initialState: {} },
        events: {
          wrote: {
            payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
              z.object({
                cardId: notPersonal(z.string()),
                note: personal(z.string(), contact),
                address: personal(z.string(), invoices),
              }),
            evolve: () => ({}),
          },
          filed: {
            payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
              z.object({
                cardId: notPersonal(z.string()),
                note: personal(z.string(), contact),
                address: personal(z.string(), invoices),
              }),
            evolve: () => ({}),
          },
          copied: {
            payload: ({ z, notPersonal }: EventPayloadArgs) =>
              z.object({
                cardId: notPersonal(z.string()),
                from: notPersonal(z.string()),
                how: notPersonal(z.string()),
              }),
            evolve: () => ({}),
          },
        },
        commands: {
          write: command("wrote", ["cardId", "note", "address"]),
          file: command("filed", ["cardId", "note", "address"]),
          copy: command("copied", ["cardId", "from", "how"]),
        },
        policies: {},
        processes: {},
      },
    },
    readModels: {
      cards: {
        view: {
          fields: ({ f }: FieldsArgs) => ({
            cardId: f.string().primaryKey().notPersonal(),
            customerId: f.string().index().person(),
            note: f.string().optional().index().personal(contact),
            address: f.string().optional().personal(invoices),
            plain: f
              .string()
              .optional()
              .personal({ ...contact, clear: true }),
            gathered: f.json().optional().personal(contact),
            filed: f.string().optional().index().personal(invoices),
            filedPlain: f
              .string()
              .optional()
              .personal({ ...invoices, clear: true }),
          }),
        },
        projections: {
          customer: {
            wrote: { project: wrote },
            filed: { project: filed },
            copied: { project: copied },
          },
          bounda: { personalDataForgotten: { project: async () => undefined } },
        },
        queries: {
          find: {
            payload: ({ z }: PayloadArgs) =>
              z.object({ note: z.string().optional(), filed: z.string().optional() }),
            handler: ({
              query: { payload },
              table,
            }: {
              query: { payload: { note?: string; filed?: string } };
              table: Cards;
            }) =>
              table.findMany({
                ...(Object.keys(payload).length === 0 ? {} : { where: payload }),
                orderBy: { field: "cardId", direction: "asc" },
              }),
          },
        },
      },
    },
  } as unknown as Registry);
};

type Shown = Readonly<Record<string, unknown>>;

const worldOf = async (adapter: Adapter) => {
  const { app, clock } = await createTestApp({ registry: registry(), adapter });
  const commands = app.commands as unknown as Record<
    string,
    (payload: unknown) => Promise<unknown>
  >;
  const queries = app.queries as unknown as Record<
    string,
    (payload: unknown, options?: object) => Promise<readonly CardRow[]>
  >;
  const settle = async (): Promise<void> => {
    await app.runUntilIdle();
    clock.advance(1_000);
  };
  // What each card holds but for whose it is, by its id.
  const find = async (
    where: { readonly note?: string; readonly filed?: string } = {},
    includeRestricted?: "erasure-exemption",
  ): Promise<Readonly<Record<string, Shown>>> => {
    const rows = await queries.find?.(where, includeRestricted && { includeRestricted });
    return Object.fromEntries(
      (rows ?? []).map(({ cardId, customerId: _, ...fields }) => [
        cardId,
        Object.fromEntries(
          Object.entries(fields).filter(([, value]) => value !== null && value !== undefined),
        ),
      ]),
    );
  };
  // What a card holds, live and then rebuilt.
  const versions = async (
    cardId: string,
    includeRestricted?: "erasure-exemption",
  ): Promise<readonly (Shown | undefined)[]> => {
    const live = await find({}, includeRestricted);
    await app.rebuildReadModel("cards");
    return [live[cardId], (await find({}, includeRestricted))[cardId]];
  };
  return {
    app,
    find,
    versions,
    // What a card holds, where a rebuild makes no difference.
    card: async (...args: Parameters<typeof versions>): Promise<Shown | undefined> => {
      const [live, rebuilt] = await versions(...args);
      expect(rebuilt).toEqual(live);
      return live;
    },
    write: async (customerId: string, cardId: string, note: string) => {
      await commands.write?.({ customerId, cardId, note, address: `${note}'s address` });
      await settle();
    },
    file: async (customerId: string, cardId: string, note: string) => {
      await commands.file?.({ customerId, cardId, note, address: `${note}'s address` });
      await settle();
    },
    copy: async (customerId: string, cardId: string, from: readonly string[], how: How) => {
      await commands.copy?.({ customerId, cardId, from: from.join(","), how });
      await settle();
    },
    // Projected only once something else settles.
    copyLater: async (customerId: string, cardId: string, from: readonly string[], how: How) => {
      await commands.copy?.({ customerId, cardId, from: from.join(","), how });
    },
    forget: async (person: string, categories?: readonly string[]) => {
      await app.forget(person, categories === undefined ? {} : { categories: categories as never });
      await settle();
    },
    pass: async (days: number) => {
      clock.advance(days * DAY_MS);
      await find({ note: "read again" });
      await settle();
    },
  };
};

/**
 * What every adapter's read models keep of a value a projection copied from one person's row into
 * another's: it is read while both can be, and goes with either, whichever is forgotten, live and
 * rebuilt. Call it inside a `describe` of the adapter's test file.
 */
export const copiedValuesContract: CopiedValuesContractFunction = ({ create }) => {
  describe("copied values contract", () => {
    markedLaterCases({ create });

    const stops: (() => Promise<void>)[] = [];

    afterEach(async () => {
      for (const stop of stops.splice(0)) await stop();
    });

    // Ana's, Bo's and Cy's cards, each with their own note.
    const open = async () => {
      const world = await worldOf(await create());
      stops.push(() => world.app.stop());
      await world.write("ana", "a", "Ana Ruiz");
      await world.write("bo", "b", "Bo Larsen");
      await world.write("cy", "c", "Cy Moreau");
      return world;
    };

    it("reads what was copied as any other value, and finds it by its blind index", async () => {
      const world = await open();
      await world.copy("bo", "copy", ["a"], "same");
      expect(await world.card("copy")).toEqual({
        note: "Ana Ruiz",
        address: "Ana Ruiz's address",
        plain: "Ana Ruiz",
      });
      expect(Object.keys(await world.find({ note: "Ana Ruiz" }))).toEqual(["a", "copy"]);
    });

    it("loses the copy with the person it is of, keeps on no basis what the forgetting kept of it, and ends that with its retention", async () => {
      const world = await open();
      await world.copy("bo", "copy", ["a"], "same");
      await world.copy("bo", "quoted", ["a"], "quoted");
      await world.forget("ana");
      expect(await world.find({ note: "Ana Ruiz" })).toEqual({});
      expect(await world.find({}, "erasure-exemption")).toMatchObject({
        copy: { address: "Ana Ruiz's address" },
      });
      expect((await world.find()).copy).toBeUndefined();
      // Rebuilt, the projection quotes what is left to read of it.
      expect(await world.versions("quoted")).toEqual([{}, { note: "From them: null" }]);
      expect(await world.card("copy", "erasure-exemption")).toEqual({
        address: "Ana Ruiz's address",
      });
      expect(await world.card("b")).toEqual({
        note: "Bo Larsen",
        address: "Bo Larsen's address",
      });
      await expectForgotten(world.app, "ana", { categories: ["contact"] as never });
      await world.pass(7 * 366);
      expect(await world.card("copy", "erasure-exemption")).toEqual({});
      await expectForgotten(world.app, "ana");
    });

    it("leaves the person a copy is of theirs, once whose row held it is forgotten", async () => {
      const world = await open();
      await world.copy("bo", "quoted", ["a"], "quoted");
      await world.copy("bo", "all", ["a", "c"], "gathered");
      await world.forget("bo");
      await expectForgotten(world.app, "bo", { categories: ["contact"] as never });
      expect(await world.card("a")).toMatchObject({ note: "Ana Ruiz" });
    });

    it("loses the copy with the person whose row holds it, though a forgetting kept what it is of", async () => {
      const world = await open();
      await world.copy("bo", "copy", ["a"], "same");
      await world.forget("ana");
      await world.forget("bo");
      expect(await world.card("copy")).toBeUndefined();
      expect(await world.card("copy", "erasure-exemption")).toEqual({
        address: "Ana Ruiz's address",
      });
      await world.pass(7 * 366);
      expect(await world.card("copy", "erasure-exemption")).toEqual({});
    });

    it("restricts and loses what is copied after the forgetting as what was before", async () => {
      const world = await open();
      await world.forget("ana");
      await world.copy("bo", "copy", ["a"], "same");
      expect(await world.card("copy")).toBeUndefined();
      expect(await world.card("copy", "erasure-exemption")).toEqual({
        address: "Ana Ruiz's address",
      });
      await world.pass(7 * 366);
      expect(await world.card("copy", "erasure-exemption")).toEqual({});
    });

    it("loses a value made of several persons' with any of them until a rebuild makes it of those left, and no other", async () => {
      const world = await open();
      await world.copy("bo", "both", ["a", "b", "c"], "gathered");
      await world.copy("bo", "one", ["b", "c"], "gathered");
      expect((await world.card("both"))?.gathered).toEqual(["Ana Ruiz", "Bo Larsen", "Cy Moreau"]);
      await world.forget("ana");
      expect(await world.versions("both")).toEqual([
        {},
        { gathered: [null, "Bo Larsen", "Cy Moreau"] },
      ]);
      expect((await world.card("one"))?.gathered).toEqual(["Bo Larsen", "Cy Moreau"]);
      await world.forget("cy");
      expect(await world.versions("one")).toEqual([{}, { gathered: ["Bo Larsen", null] }]);
    });

    it("is found by a test in a value made of several persons' while it reads", async () => {
      const { app, copy, forget } = await open();
      await copy("bo", "all", ["a", "c"], "gathered");
      const found = () =>
        expectRedacted(app, "cy", { values: ["Cy Moreau"] }).then(
          () => "",
          (error: Error) => error.message,
        );
      expect(await found()).toContain("gathered (sealed)");
      await forget("ana");
      const left = await found();
      expect(left).toContain("note (sealed)");
      expect(left).not.toContain("gathered (sealed)");
    });

    it("follows a copy in the clear in a row of someone who gave nothing, and what is copied from there", async () => {
      const world = await open();
      await world.copy("dan", "copy", ["a"], "same");
      await world.copy("bo", "again", ["copy"], "same");
      await world.copy("bo", "other", ["c"], "same");
      expect(await world.card("copy")).toEqual({ plain: "Ana Ruiz" });
      await world.forget("ana");
      expect(await world.card("copy")).toEqual({});
      expect(await world.card("other")).toMatchObject({ plain: "Cy Moreau" });
      await expectForgotten(world.app, "ana", { categories: ["contact"] as never });
    });

    it("loses what the event gave in another category with that one, though the column's is kept", async () => {
      const world = await open();
      await world.file("ana", "f", "Ana Ruiz");
      expect(await world.card("f")).toEqual({
        filed: "Ana Ruiz",
        filedPlain: "Filed for Ana Ruiz",
      });
      await world.forget("ana");
      expect((await world.find({}, "erasure-exemption")).f).toEqual({});
      expect(await world.find({ filed: "Ana Ruiz" }, "erasure-exemption")).toEqual({});
      expect((await world.card("f", "erasure-exemption"))?.filed).toBeUndefined();
      await expectForgotten(world.app, "ana", { categories: ["contact"] as never });
    });

    it("loses what was read in another category once that one alone is forgotten, and no copy of what was given since", async () => {
      const world = await open();
      await world.copy("ana", "copy", ["a"], "filed");
      await world.copy("bo", "beside", ["b"], "filed");
      await world.forget("ana", ["contact"]);
      expect(await world.card("copy")).toEqual({});
      expect(await world.card("beside")).toEqual({ filed: "Bo Larsen", filedPlain: "Bo Larsen" });
      expect(await world.card("a")).toEqual({ address: "Ana Ruiz's address" });
      await world.write("ana", "a2", "Ana Ruiz");
      await world.copy("ana", "copy", ["a2"], "filed");
      expect(await world.card("copy")).toEqual({ filed: "Ana Ruiz", filedPlain: "Ana Ruiz" });
    });

    it("follows a copy to another category through someone else's row", async () => {
      const world = await open();
      await world.copy("ana", "copy", ["a"], "filed");
      await world.copy("bo", "again", ["a"], "filed");
      await world.forget("ana", ["contact"]);
      expect(await world.card("again")).toEqual({});
      expect(await world.card("b")).toMatchObject({ note: "Bo Larsen" });
    });

    it("loses a copy of another category that a projection writes again once its key is gone", async () => {
      const world = await open();
      await world.copy("ana", "copy", ["a"], "filed");
      await world.copyLater("ana", "copy", ["copy"], "refiled");
      await world.copyLater("ana", "again", ["copy"], "refiled");
      await world.forget("ana", ["contact"]);
      expect(await world.card("copy")).toEqual({});
      expect(await world.card("again")).toEqual({});
      await expectForgotten(world.app, "ana", { categories: ["contact"] as never });
    });

    it("keeps restricted, and ends with its retention, a kept value copied to another category and back", async () => {
      const world = await open();
      const address = "Ana Ruiz's address";
      await world.copy("ana", "lent", ["a"], "lent");
      await world.forget("ana", ["invoices"]);
      await world.write("ana", "since", "Ana Ruiz, back");
      await world.copy("ana", "back", ["lent"], "returned");
      expect((await world.find()).back?.address).toBeUndefined();
      expect(await world.card("back", "erasure-exemption")).toEqual({ address });
      expect((await world.find()).since?.address).toBe("Ana Ruiz, back's address");
      await world.pass(6 * 366);
      expect((await world.find({}, "erasure-exemption")).back?.address).toBeUndefined();
    });

    it("follows a copy of a copy to whoever it is of", async () => {
      const world = await open();
      await world.copy("bo", "copy", ["a"], "same");
      await world.copy("cy", "again", ["copy"], "same");
      await world.copy("ana", "back", ["again"], "same");
      await world.copy("bo", "home", ["b"], "same");
      await world.forget("ana");
      expect(await world.card("again", "erasure-exemption")).toEqual({
        address: "Ana Ruiz's address",
      });
      expect((await world.card("home"))?.note).toBe("Bo Larsen");
    });

    it("keeps what the row's person gave too, when who else gave it is forgotten", async () => {
      const world = await open();
      await world.write("bo", "b", "Ana Ruiz");
      await world.copy("bo", "copy", ["b", "a"], "gathered");
      await world.forget("ana");
      expect((await world.find()).copy?.gathered).toEqual(["Ana Ruiz", "Ana Ruiz"]);
    });

    it("loses a value made of more persons than fit in an index entry of any database", async () => {
      const world = await open();
      const persons = Array.from({ length: 60 }, (_, index) => `${index}-${"x".repeat(40)}`);
      for (const person of persons) await world.write(person, person, `Note of ${person}`);
      await world.copy("bo", "many", persons, "gathered");
      expect((await world.card("many"))?.gathered).toHaveLength(60);
      await world.forget(persons[30] as string);
      expect((await world.find()).many).toEqual({});
    }, 30_000);

    it("keeps following the copy after a reseal replaced the keys of both", async () => {
      const world = await open();
      await world.copy("bo", "copy", ["a"], "same");
      await world.app.rotateTenantKey({ reseal: true });
      for (let round = 0; round < 4; round += 1) await world.pass(1);
      expect((await world.app.status()).keyRotation).toMatchObject({
        reseal: { step: "complete" },
      });
      expect((await world.find()).copy).toMatchObject({ note: "Ana Ruiz", plain: "Ana Ruiz" });
      await world.forget("ana");
      expect(await world.card("copy", "erasure-exemption")).toEqual({
        address: "Ana Ruiz's address",
      });
    });
  });
};
