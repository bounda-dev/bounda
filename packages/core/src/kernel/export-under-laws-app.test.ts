import { describe, expect, it } from "vitest";
import { memory } from "../memory/index.ts";
import type { OnPersonalDataAccessArgs } from "../modules/audit.ts";
import type { Registry } from "../modules/registry.ts";
import { createTestApp } from "../testing/index.ts";
import { gdpr } from "./laws/gdpr.ts";
import type { Law } from "./laws/law.ts";
import { collectPersonalDataExport } from "./personal-data/export.ts";
import { askedUnder, lawSaying, under } from "./test-support.ts";

// A law of the tests' own beside the GDPR: it rests keeping a store nowhere on a safeguard, and
// counts none as a transfer.
const second = lawSaying("second", {
  keepsUnderSafeguard: () => false,
  storeSafeguard: () => undefined,
  placement: () => undefined,
  store: () => ({ transfer: null }),
});

const DECLARED = {
  categories: {
    contact: {
      basis: "consent",
      retention: "730d",
      purposes: ["Serve the person"],
      holds: ["identifiers"],
      sources: ["data-subject"],
    },
  },
  automatedDecisions: {},
};

const start = async (laws: readonly Law[]) => {
  const records: OnPersonalDataAccessArgs[] = [];
  const clauses = "standard-contractual-clauses";
  const safeguard = laws.length === 1 ? clauses : { gdpr: clauses };
  const { app } = await createTestApp({
    registry: {
      personalData: under(DECLARED as never, laws),
      aggregates: {},
      readModels: {},
    } as unknown as Registry,
    adapter: memory({ location: "eu" }),
    config: {
      runtime: {
        personalData: {
          forgetLedger: {
            store: memory({ location: "us", safeguard: safeguard as never }),
          },
        },
      },
    },
    onPersonalDataAccess: (args) => {
      records.push(args);
    },
  });
  return {
    app,
    accesses: () =>
      records.flatMap(({ access }) =>
        access.operation === "exportPersonalData" ? [[access.outcome, access.detail.laws]] : [],
      ),
  };
};

// The laws every thing of an export says something under, each list once.
const lawsIn = (exported: {
  readonly laws: object;
  readonly categories: Readonly<Record<string, { readonly laws: object }>>;
  readonly automatedDecisions: readonly { readonly laws: object }[];
  readonly stores: readonly { readonly laws: object }[];
}): readonly string[] => [
  ...new Set(
    [
      exported,
      ...Object.values(exported.categories),
      ...exported.automatedDecisions,
      ...exported.stores,
    ].map(({ laws }) => Object.keys(laws).join(" ")),
  ),
];

describe("an export under one law", () => {
  it("is the same asked under that law as asked under none", async () => {
    const { app, accesses } = await start([gdpr]);
    const unasked = await app.exportPersonalData("ana");
    expect(await app.exportPersonalData("ana", { laws: ["gdpr"] })).toEqual(unasked);
    expect(lawsIn(unasked)).toEqual(["gdpr"]);
    expect(unasked.stores).toHaveLength(1);
    expect(accesses()).toEqual([
      ["started", ["gdpr"]],
      ["ok", ["gdpr"]],
      ["started", ["gdpr"]],
      ["ok", ["gdpr"]],
    ]);
    await app.stop();
  });

  it("is refused under a law the app is not under, and recorded as refused under none", async () => {
    const { app, accesses } = await start([gdpr]);
    await expect(app.exportPersonalData("ana", askedUnder("second"))).rejects.toMatchObject({
      name: "ValidationError",
      message:
        'exportPersonalData needs the laws the export is asked under: one or more of "gdpr", the laws the app is under, each once',
      issues: [
        {
          path: ["laws"],
          message: 'Expected one or more of "gdpr", the laws the app is under, each once',
        },
      ],
    });
    await expect(app.streamPersonalData("ana", askedUnder())).rejects.toMatchObject({
      issues: [
        {
          path: ["laws"],
          message: 'Expected one or more of "gdpr", the laws the app is under, each once',
        },
      ],
    });
    expect(accesses()).toEqual([
      ["refused", []],
      ["refused", []],
    ]);
    await app.stop();
  });
});

describe("an export under two laws", () => {
  it("says what the laws asked say, in the order the app declares them, and no other's", async () => {
    const { app, accesses } = await start([gdpr, second]);
    const both = await app.exportPersonalData("ana", askedUnder("second", "gdpr"));
    expect(lawsIn(both)).toEqual(["gdpr second"]);
    expect(both.stores.map(({ store }) => store)).toEqual(["forget-ledger"]);

    const one = await app.exportPersonalData("ana", askedUnder("gdpr"));
    expect(lawsIn(one)).toEqual(["gdpr"]);
    expect(one.laws.gdpr).toEqual(both.laws.gdpr);
    expect(one.categories.contact?.laws.gdpr).toEqual(both.categories.contact?.laws.gdpr);
    expect(one.stores).toEqual([{ ...both.stores[0], laws: { gdpr: both.stores[0]?.laws.gdpr } }]);

    // The store is no transfer under the other law, so an export asked under it alone lists none.
    const other = await app.exportPersonalData("ana", askedUnder("second"));
    expect(lawsIn(other)).toEqual(["second"]);
    expect(other.stores).toEqual([]);

    expect(accesses().filter(([outcome]) => outcome === "ok")).toEqual([
      ["ok", ["gdpr", "second"]],
      ["ok", ["gdpr"]],
      ["ok", ["second"]],
    ]);
    await app.stop();
  });

  it("streams the same header", async () => {
    const { app } = await start([gdpr, second]);
    const asked = askedUnder("second");
    const streamed = await collectPersonalDataExport(await app.streamPersonalData("ana", asked));
    expect(lawsIn(streamed)).toEqual(["second"]);
    await app.stop();
  });

  it("is refused without the laws it is asked under, by either call, and recorded as refused", async () => {
    const { app, accesses } = await start([gdpr, second]);
    const refused = {
      name: "ValidationError",
      message:
        'exportPersonalData needs the laws the export is asked under: one or more of "gdpr", "second", the laws the app is under, each once',
      issues: [
        {
          path: ["laws"],
          message: 'Expected one or more of "gdpr", "second", the laws the app is under, each once',
        },
      ],
    };
    const unasked = app.exportPersonalData as (
      personId: string,
      options?: object,
    ) => Promise<unknown>;
    const unstreamed = app.streamPersonalData as (
      personId: string,
      options?: object,
    ) => Promise<unknown>;
    await expect(unasked("ana")).rejects.toMatchObject(refused);
    await expect(unasked("ana", { includeWithheld: true })).rejects.toMatchObject(refused);
    await expect(unstreamed("ana")).rejects.toMatchObject(refused);
    expect(accesses()).toEqual([
      ["refused", []],
      ["refused", []],
      ["refused", []],
    ]);
    await app.stop();
  });
});
