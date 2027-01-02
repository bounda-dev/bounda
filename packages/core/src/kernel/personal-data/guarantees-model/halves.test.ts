import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Category } from "../moves.test-support.ts";
import {
  everyHistory,
  type HalfHistory,
  type HalfStep,
  parting,
  type Sight,
  unlike,
} from "./halves.ts";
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
    name: "nor where the first was of a public task, which an objection ends",
    history: history("census", to("contact", "receipts"), forget(null, true), accept),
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
    name: "a second move of the new half takes it from where it still is, and a forgetting there ends it",
    history: history(
      "contact",
      to("offers", "invoices"),
      to("offers", "offers"),
      forget("contact"),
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
    history: history("contact", to("offers", "receipts"), forget(), accept),
  },
  {
    name: "and one where the law kept the first too",
    history: history("receipts", to("contact", "invoices"), forget()),
  },
];

// What is read after a step: `receipts` in force, `receipts!` kept, `null` gone.
const sight = (a: string | null, b: string | null, waits = false): Sight => {
  const reading = (said: string | null) =>
    said === null ? null : { category: said.replace("!", ""), kept: said.endsWith("!") };
  return { a: reading(a), b: reading(b), waits };
};

describe.runIf(env("REPLAY") === undefined)("the comparison of a split", () => {
  const split = to("offers", "receipts");
  const comparing = (first: Category, steps: readonly HalfStep[], ours: Sight, theirs: Sight) => {
    const same = sight("offers", "receipts");
    const sights = steps.slice(steps.indexOf(split)).slice(1);
    return parting(
      { first, steps },
      [...sights.map(() => same), ours],
      [...sights.map(() => same), theirs],
    );
  };
  const both = sight("offers", "receipts");

  it("finds nothing where both are read alike", () => {
    expect(comparing("contact", [split], both, both)).toBeNull();
  });

  it.each([
    ["a half gone", sight("offers", null), both],
    ["a half elsewhere", sight("offers", "contact"), both],
    ["a half that outlives its end", both, sight("offers", null)],
    ["what was kept in force", both, sight("offers", "receipts!")],
    [
      "what was kept in force while the first waits",
      sight("contact", "contact", true),
      sight("contact!", "contact!", true),
    ],
  ])("finds %s", (_what, ours, theirs) => {
    expect(comparing("contact", [split], ours, theirs)).toMatchObject({ at: 0, known: false });
  });

  it("says what each half was after which step", () => {
    expect(comparing("contact", [split, wait(1)], sight("offers", null), both)?.why).toBe(
      "after step 2, b is gone; stored apart, in receipts, in force",
    );
  });

  it("lets a half be elsewhere while the first waits", () => {
    const whole = sight("contact", "contact", true);
    expect(comparing("contact", [split], whole, sight("contact", "receipts", true))).toBeNull();
  });

  it("lets a forgetting of its own category reach the new half", () => {
    const steps = [split, forget("receipts")];
    expect(comparing("invoices", steps, sight("offers", null), both)).toBeNull();
    expect(comparing("invoices", steps, sight("offers", "receipts!"), both)).toBeNull();
    expect(comparing("invoices", steps, sight(null, "receipts"), both)).not.toBeNull();
  });

  it("lets the new half outlive one of the first on consent, and never the first", () => {
    const steps = [split, forget("contact")];
    expect(comparing("contact", steps, both, sight("offers", null))).toBeNull();
    expect(comparing("contact", steps, both, sight(null, "receipts"))).not.toBeNull();
    expect(
      comparing("invoices", [split, forget("invoices")], both, sight("offers", null)),
    ).not.toBeNull();
  });

  it("lets a half go that neither category keeps, while the first waits", () => {
    const waiting = sight("contact!", "contact", true);
    expect(
      comparing("contact", [split, wait(40)], sight(null, "contact", true), waiting),
    ).toBeNull();
    expect(
      comparing("contact", [split, wait(1)], sight(null, "contact", true), waiting),
    ).not.toBeNull();
  });

  it("knows a value nobody forgot that ends as kept, once something was forgotten", () => {
    const kept = sight("offers", "receipts!");
    expect(comparing("contact", [split, forget()], kept, both)).toMatchObject({ known: true });
    expect(comparing("contact", [split], kept, both)).toMatchObject({ known: false });
  });
});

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
