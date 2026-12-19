import { describe, expect, it } from "vitest";
import type { ForgetLedger, ForgetLedgerEntry } from "../../adapter/storage/forget-ledger.ts";
import { memory } from "../../memory/index.ts";
import { PROCESSING_RESTRICTED_EVENT } from "../../modules/bounda-events.ts";
import { FORGET_LEDGER_STORE_MARK, landedRowOf } from "./landing.ts";
import { unreadLedgerCategories } from "./ledger-categories.ts";
import { DEFAULT_TENANT } from "./tenant-keys.ts";

const forgetting = (eventId: string, categories: readonly string[] | null): ForgetLedgerEntry => ({
  personId: "c-1",
  categories,
  eventId,
  forgottenAt: "2026-03-01T00:00:00.000Z",
  reason: "requested",
  committed: false,
});

const restricting = (eventId: string, category: string): ForgetLedgerEntry => ({
  ...forgetting(eventId, null),
  restriction: {
    type: PROCESSING_RESTRICTED_EVENT,
    payload: {
      personId: "c-1",
      ground: "accuracy-contested",
      categories: [category as never],
      callsOff: [],
      restrictions: [],
    },
  },
});

const disclosing = (eventId: string, category: string): ForgetLedgerEntry => ({
  ...forgetting(eventId, null),
  disclosure: {
    port: "mailer",
    implementation: "mailchimp",
    recipient: "Mailchimp",
    laws: { gdpr: { kind: "processor", transfer: null } },
    country: "DE",
    category,
  },
});

// A ledger whose store carries the mark `store`, with each entry appended on its own, so each
// lands apart.
const ledgerWith = async (
  store: number | null,
  entries: readonly ForgetLedgerEntry[],
): Promise<{ readonly ledger: ForgetLedger; readonly landed: readonly number[] }> => {
  const ledger = await memory().createForgetLedger({ tenant: DEFAULT_TENANT });
  if (store !== null) {
    await ledger.raiseMark(FORGET_LEDGER_STORE_MARK, {
      value: store,
      raisedAt: "2026-03-01T00:00:00.000Z",
    });
  }
  for (const entry of entries) await ledger.append([entry]);
  return {
    ledger,
    landed: (await ledger.readLanded({ limit: 100 })).map(({ landed }) => landed),
  };
};

const checkpointsAt = (rows: Readonly<Record<string, number>>) => ({
  get: async (row: string) => rows[row] ?? 0,
});

describe("unreadLedgerCategories", () => {
  it("names what the entries past where the database read each store name, the one it stopped at included", async () => {
    const inForce = await ledgerWith(7, [
      forgetting("f-1", ["archive"]),
      restricting("r-1", "contact"),
      forgetting("f-2", ["marketing", "billing"]),
    ]);
    const former = await ledgerWith(9, [
      disclosing("d-1", "loyalty"),
      forgetting("f-3", ["support"]),
    ]);

    expect(
      await unreadLedgerCategories({
        ledgers: [inForce.ledger, former.ledger],
        checkpoints: checkpointsAt({
          [landedRowOf(7)]: inForce.landed[1] ?? 0,
          [landedRowOf(9)]: (former.landed[1] ?? 0) + 1,
        }),
        pageSize: 1,
      }),
    ).toEqual(["billing", "contact", "marketing"]);
  });

  it("reads a store without a mark, or one the database never read, from the first entry", async () => {
    const unmarked = await ledgerWith(null, [forgetting("f-1", ["billing"])]);
    const unread = await ledgerWith(3, [disclosing("d-1", "loyalty")]);

    expect(
      await unreadLedgerCategories({
        ledgers: [unmarked.ledger, unread.ledger],
        checkpoints: checkpointsAt({}),
      }),
    ).toEqual(["billing", "loyalty"]);
  });

  it("reads a page at a time, from no position on a store never read, and none past a page shorter than asked", async () => {
    const { ledger } = await ledgerWith(null, [
      forgetting("f-1", ["archive"]),
      forgetting("f-2", ["billing"]),
      forgetting("f-3", ["contact"]),
    ]);
    const reads: Parameters<ForgetLedger["readLanded"]>[0][] = [];
    const counted: Pick<ForgetLedger, "readMark" | "readLanded"> = {
      readMark: (name) => ledger.readMark(name),
      readLanded: (args) => {
        reads.push(args);
        return ledger.readLanded(args);
      },
    };

    expect(
      await unreadLedgerCategories({
        ledgers: [counted],
        checkpoints: checkpointsAt({}),
        pageSize: 2,
      }),
    ).toEqual(["archive", "billing", "contact"]);
    expect(reads).toHaveLength(2);
    expect(Object.keys(reads[0] ?? {})).toEqual(["limit"]);
  });

  it("names nothing for a forgetting of the person as a whole", async () => {
    const { ledger } = await ledgerWith(1, [forgetting("f-1", null)]);

    expect(
      await unreadLedgerCategories({ ledgers: [ledger], checkpoints: checkpointsAt({}) }),
    ).toEqual([]);
  });
});
