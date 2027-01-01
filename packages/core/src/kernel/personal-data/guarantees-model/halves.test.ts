import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Category } from "../moves.test-support.ts";
import { everyHistory, type HalfHistory, type HalfStep, unlike } from "./halves.ts";
import { env, foundBy, limitsOf, report, SEARCHES, SEED, TIMEOUT_MS } from "./search.ts";

// A field split in two ends as two fields stored apart from the first: `halves.ts` says how the two
// are told apart.

const to = (a: Category, b: Category): HalfStep => ({ do: "deploy", fields: [a, b] });
const wait = (days: number): HalfStep => ({ do: "wait", days });
const forget = (only: Category | null = null, objection = false): HalfStep => ({
  do: "forget",
  only,
  objection,
});
const accept: HalfStep = { do: "accept" };
const history = (first: Category, ...steps: readonly HalfStep[]): HalfHistory => ({
  first,
  steps: [...steps, wait(40), wait(400), wait(2600)],
});

// One of each way a split was once wrong.
const PINNED: readonly { readonly name: string; readonly history: HalfHistory }[] = [
  {
    name: "what the law kept stays kept where it waits to leave for consent",
    history: history("invoices", to("offers", "contact"), forget("invoices")),
  },
  {
    name: "and where both wait to leave for the same",
    history: history("receipts", to("contact", "contact"), forget("receipts")),
  },
  {
    name: "and once the new half goes back, accepted",
    history: history(
      "invoices",
      to("offers", "offers"),
      forget("invoices"),
      to("offers", "invoices"),
      accept,
    ),
  },
  {
    name: "undoing the split after a forgetting loses neither half",
    history: history("invoices", to("offers", "contact"), forget(), to("invoices", "invoices")),
  },
  {
    name: "nor where the law keeps it a year",
    history: history("receipts", to("contact", "contact"), forget(), to("receipts", "receipts")),
  },
  {
    name: "a second deploy to where the law keeps the new half loses nothing of it",
    history: history("receipts", to("contact", "contact"), forget(), to("contact", "invoices")),
  },
  {
    name: "nor does accepting the move of the first",
    history: history(
      "invoices",
      to("contact", "contact"),
      forget(),
      to("contact", "archive"),
      accept,
    ),
  },
  {
    name: "nor back to where the law kept it",
    history: history(
      "invoices",
      to("contact", "offers"),
      forget(),
      to("contact", "invoices"),
      accept,
    ),
  },
  {
    name: "nor after an objection, where the new half goes to a public task",
    history: history("invoices", to("receipts", "census"), forget(null, true), accept),
  },
  {
    name: "nor where the new half goes on for less",
    history: history(
      "invoices",
      to("contact", "contact"),
      forget(),
      to("contact", "receipts"),
      accept,
    ),
  },
  {
    name: "the new half outlives the days of the first",
    history: history("contact", to("offers", "invoices")),
  },
  {
    name: "and those the law gave it",
    history: history("receipts", to("contact", "invoices")),
  },
  {
    name: "and a forgetting of the person, kept by its own law",
    history: history("contact", to("offers", "receipts"), forget()),
  },
  {
    name: "and one where the law kept the first too",
    history: history("receipts", to("contact", "invoices"), forget()),
  },
];

// Short enough that a pull request draws the same few.
const RUNS = 24;

describe.runIf(env("REPLAY") === undefined)("a field split in two", () => {
  it.each(PINNED)("$name", async ({ history: pinned }) => {
    expect(await unlike(pinned)).toBeNull();
  });
});

describe.runIf(SEARCHES)("histories of a split", () => {
  it(
    "end as two fields stored apart from the first",
    async () => {
      const started = Date.now();
      let [histories, known] = [0, 0];
      const result = await fc.check(
        fc.asyncProperty(fc.constantFrom(...everyHistory()), async (drawn) => {
          histories += 1;
          const parted = await unlike(drawn);
          if (parted?.known === true) known += 1;
          else if (parted !== null) throw new Error(parted.why);
        }),
        limitsOf(RUNS),
      );
      const found = result.counterexample?.[0];
      if (found === undefined) {
        report(
          `A field split in two ended as one stored apart in ${histories} histories, but in ${known} known to end as kept, in ${Math.round((Date.now() - started) / 1_000)} s, seed \`${SEED}\`.`,
        );
        expect(histories).toBeGreaterThan(0);
        return;
      }
      const why = foundBy({
        title: "A field split in two unlike one stored apart",
        steps: found.steps,
        why: (await unlike(found))?.why ?? "",
        replay: found,
        test: "a split replayed",
      });
      report(why);
      throw new Error(why);
    },
    TIMEOUT_MS,
  );
});

describe.runIf(env("REPLAY") !== undefined)("a split replayed", () => {
  it("ends as two fields stored apart from the first", async () => {
    expect(await unlike(JSON.parse(env("REPLAY") ?? "") as HalfHistory)).toBeNull();
  });
});
