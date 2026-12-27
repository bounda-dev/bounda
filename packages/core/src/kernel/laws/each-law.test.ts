import { describe, expect, it } from "vitest";
import { ConfigurationError } from "../../contracts/errors.ts";
import type { LawField } from "../../modules/per-law.ts";
import {
  AUTOMATED_DECISION_GROUNDS,
  CRIMINAL_DATA_AUTHORITIES,
  LEGAL_BASES,
  SPECIAL_CATEGORY_CONDITIONS,
} from "../../modules/personal-data.ts";
import { RECIPIENT_KINDS } from "../../modules/recipient.ts";
import { lawSaying } from "../test-support.ts";
import { givenEachLaw } from "./each-law.ts";
import { gdpr } from "./gdpr.ts";
import type { Law } from "./law.ts";

const second = lawSaying("second", {});
// A law with no notion of criminal data.
const third = lawSaying("third", { fields: ["basis", "special", "erasureExemption", "ground"] });
const AT = 'bounda.personal-data.ts: category "orders"';

const given = (value: unknown, laws = [gdpr, second], field: LawField = "basis") =>
  laws.map(givenEachLaw({ given: value, field, laws, at: AT }));

const refusal = (value: unknown, laws = [gdpr, second], field: LawField = "basis") => {
  try {
    given(value, laws, field);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigurationError);
    return (error as Error).message;
  }
  return null;
};

describe("givenEachLaw", () => {
  it("gives every law that has such a notion the value given alone, an object included", () => {
    expect(given("contract")).toEqual(["contract", "contract"]);
    expect(given(undefined)).toEqual([undefined, undefined]);
    expect(given(null)).toEqual([null, null]);
    const claims = { condition: "legal-claims" };
    const noSpecial = lawSaying("no-special", { fields: ["basis"] });
    expect(given(claims, [gdpr, noSpecial], "special")).toEqual([claims, undefined]);
    // Not one per law: the law reads the condition, and says what is wrong with it.
    const inside = { condition: { gdpr: "legal-claims", second: "legal-claims" } };
    expect(given(inside, [gdpr, second], "special")).toEqual([inside, inside]);
    const annotated = { condition: "legal-claims", evidence: { form: "F-12" } };
    expect(given(annotated, [gdpr, second], "special")).toEqual([annotated, annotated]);
    expect(given(annotated, [gdpr], "special")).toEqual([annotated]);
    const listed = { references: ["F-12"] };
    expect(given(listed, [gdpr], "special")).toEqual([listed]);
    const misspelled = { condtion: "explicit-consent" };
    expect(given(misspelled, [gdpr, second], "special")).toEqual([misspelled, misspelled]);
    expect(given({}, [gdpr, second], "special")).toEqual([{}, {}]);
    expect(given(["contract"])).toEqual([["contract"], ["contract"]]);
    expect(given("contract", [gdpr])).toEqual(["contract"]);
  });

  it("gives each law the value under its name, and the laws not named the one of otherwise", () => {
    expect(given({ gdpr: "legal-obligation", second: "contract" })).toEqual([
      "legal-obligation",
      "contract",
    ]);
    expect(given({ second: "contract", gdpr: "consent" })).toEqual(["consent", "contract"]);
    expect(given({ gdpr: "legal-obligation", otherwise: "contract" })).toEqual([
      "legal-obligation",
      "contract",
    ]);
    expect(
      given({ gdpr: "consent", otherwise: "contract" }, [gdpr, second, lawSaying("fourth", {})]),
    ).toEqual(["consent", "contract", "contract"]);
  });

  it("refuses a value per law while the app is under one law, whatever it gives", () => {
    const underOne = (field: string) =>
      `${AT} gives its ${field} per law, and the app is under one: give the value alone`;
    expect(refusal({ gdpr: "contract" }, [gdpr])).toBe(underOne("basis"));
    expect(refusal({ otherwise: "contract" }, [gdpr])).toBe(underOne("basis"));
    expect(refusal({ gdpr: "contract", basis: "contract" }, [gdpr])).toBe(underOne("basis"));
    expect(refusal({ gdpr: undefined }, [gdpr], "erasureExemption")).toBe(
      underOne("erasureExemption"),
    );
    expect(refusal({ third: { authority: "law" } }, [third], "criminal")).toBe(
      underOne("criminal"),
    );
    expect(refusal({ second: "contract" }, [gdpr])).toBe(underOne("basis"));
    expect(refusal({ second: { condition: "legal-claims" } }, [gdpr], "special")).toBe(
      underOne("special"),
    );
    expect(refusal({ condition: "legal-claims" }, [gdpr], "special")).toBeNull();
  });

  it("gives nothing to a law that has no such notion, which the others answer without", () => {
    const authority = { authority: "law" };
    expect(given({ gdpr: authority }, [gdpr, third], "criminal")).toEqual([authority, undefined]);
    expect(given({ gdpr: authority, second: null }, [gdpr, third, second], "criminal")).toEqual([
      authority,
      undefined,
      null,
    ]);
  });

  it("refuses a law the app is not under, and one that has no such notion", () => {
    expect(refusal({ gdpr: "contract", second: "contract", fifth: "contract" })).toBe(
      `${AT} gives its basis for "fifth", which is not a law the app is under: laws names "gdpr", "second"`,
    );
    expect(refusal({ gdpr: "contract", basis: "contract" })).toBe(
      `${AT} gives its basis for "basis", which is not a law the app is under: laws names "gdpr", "second"`,
    );
    expect(refusal({ gdpr: {}, third: {} }, [gdpr, third], "criminal")).toBe(
      `${AT} gives its criminal for third, which has no criminal of its own: leave third out`,
    );
  });

  it.each([
    ["basis", "contract"],
    ["erasureExemption", "public-health"],
    ["ground", "contract"],
    ["kind", "processor"],
    ["safeguard", "certification"],
    ["special", { condition: "legal-claims" }],
    ["criminal", { authority: "law" }],
  ] as const)("refuses a %s for a law the app is not under, named alone too", (field, value) => {
    const named = lawSaying("named", { fields: [field] });
    expect(refusal({ fifth: value }, [gdpr, named], field)).toBe(
      `${AT} gives its ${field} for "fifth", which is not a law the app is under: laws names "gdpr", "named"`,
    );
  });

  it("refuses a value given both alone and per law", () => {
    const own = { condition: "legal-claims" };
    const both = `${AT} gives its special both alone, by condition, and per law: give the whole of it under each law's name, { gdpr: { … }, second: { … } }`;
    expect(refusal({ ...own, gdpr: own }, [gdpr, second], "special")).toBe(both);
    expect(refusal({ ...own, fifth: own }, [gdpr, second], "special")).toBe(both);
    expect(refusal({ authority: "law", otherwise: {} }, [gdpr, third], "criminal")).toBe(
      `${AT} gives its criminal both alone, by authority, and per law: give the whole of it under each law's name, { gdpr: { … } }`,
    );
  });

  it("refuses to leave a law unanswered, and an otherwise that answers for none", () => {
    expect(refusal({ gdpr: "legal-obligation" })).toBe(
      `${AT} gives its basis under gdpr and leaves second unanswered: add second, or otherwise for the laws not named`,
    );
    expect(refusal({ second: "contract" }, [gdpr, second, third], "ground")).toBe(
      `${AT} gives its ground under second and leaves gdpr and third unanswered: add gdpr and third, or otherwise for the laws not named`,
    );
    expect(refusal({ gdpr: {} }, [gdpr, second], "criminal")).toBe(
      `${AT} gives its criminal under gdpr and leaves second unanswered: add second`,
    );
    expect(refusal({ gdpr: "contract", second: "contract", otherwise: "contract" })).toBe(
      `${AT} gives otherwise for its basis, while it names every law that has one: leave otherwise out`,
    );
    expect(refusal({ gdpr: {}, otherwise: {} }, [gdpr, third], "criminal")).toBe(
      `${AT} gives otherwise for its criminal, while it names every law that has one: leave otherwise out`,
    );
    expect(refusal({ otherwise: "contract" })).toBe(
      `${AT} gives otherwise for its basis and names no law: give the value alone if every law admits it, or one per law, { gdpr: …, second: … }`,
    );
    // Where one law answers, the value alone is that law's.
    const noBasis = lawSaying("no-basis", { fields: ["ground"] });
    expect(refusal({ otherwise: "contract" }, [gdpr, noBasis])).toBe(
      `${AT} gives otherwise for its basis and names no law: give the value alone`,
    );
    expect(refusal({})).toBe(
      `${AT} gives its basis per law and names no law: give one under gdpr and second`,
    );
    expect(refusal("contract")).toBeNull();
  });

  it("refuses undefined under a law's name or otherwise, which leaves a law unanswered", () => {
    expect(refusal({ gdpr: undefined }, [gdpr, third], "criminal")).toBe(
      `${AT} gives its criminal under gdpr as undefined, which leaves gdpr unanswered: give gdpr a value`,
    );
    expect(refusal({ gdpr: "contract", second: undefined })).toBe(
      `${AT} gives its basis under second as undefined, which leaves second unanswered: give second a value`,
    );
    expect(refusal({ second: undefined, otherwise: "contract" })).toBe(
      `${AT} gives its basis under second as undefined, which leaves second unanswered: give second a value`,
    );
    expect(
      refusal({ gdpr: "contract", otherwise: undefined }, [gdpr, second, lawSaying("fourth", {})]),
    ).toBe(
      `${AT} gives otherwise for its basis as undefined, which leaves second and fourth unanswered: give otherwise a value`,
    );
    expect(refusal({ gdpr: undefined, otherwise: undefined })).toBe(
      `${AT} gives its basis under gdpr as undefined, which leaves gdpr unanswered: give gdpr a value`,
    );
    expect(refusal({ gdpr: "contract", second: "contract", otherwise: undefined })).toBe(
      `${AT} gives otherwise for its basis, while it names every law that has one: leave otherwise out`,
    );
    expect(given({ gdpr: null, second: "contract" })).toEqual([null, "contract"]);
  });

  describe("of a field a law lets a declaration leave out", () => {
    const lax = lawSaying("lax", { optional: ["basis", "ground"] });
    const loose = lawSaying("loose", { optional: ["basis"] });

    it("gives the law nothing when it is not named, and what is given alone or under otherwise", () => {
      expect(given({ gdpr: "legal-obligation" }, [gdpr, lax])).toEqual([
        "legal-obligation",
        undefined,
      ]);
      expect(given({ gdpr: "law" }, [gdpr, lax], "ground")).toEqual(["law", undefined]);
      expect(given({ loose: "contract" }, [lax, loose])).toEqual([undefined, "contract"]);
      expect(given("contract", [gdpr, lax])).toEqual(["contract", "contract"]);
      expect(given({ gdpr: "legal-obligation", otherwise: "contract" }, [gdpr, lax])).toEqual([
        "legal-obligation",
        "contract",
      ]);
      expect(given({ gdpr: "consent", lax: "contract" }, [gdpr, lax])).toEqual([
        "consent",
        "contract",
      ]);
      expect(given(undefined, [lax])).toEqual([undefined]);
    });

    it("refuses to leave out a law that asks, naming it alone, and lets no other field be left", () => {
      expect(refusal({ lax: "contract" }, [gdpr, lax, second])).toBe(
        `${AT} gives its basis under lax and leaves gdpr and second unanswered: add gdpr and second, or otherwise for the laws not named`,
      );
      expect(refusal({ gdpr: "contract" }, [gdpr, lax, second])).toBe(
        `${AT} gives its basis under gdpr and leaves second unanswered: add second, or otherwise for the laws not named`,
      );
      expect(refusal({ gdpr: "law" }, [gdpr, loose], "ground")).toBe(
        `${AT} gives its ground under gdpr and leaves loose unanswered: add loose, or otherwise for the laws not named`,
      );
      expect(refusal({ gdpr: {} }, [gdpr, lax], "criminal")).toBe(
        `${AT} gives its criminal under gdpr and leaves lax unanswered: add lax`,
      );
    });

    it("refuses undefined, and a value per law that names none", () => {
      expect(refusal({ gdpr: "contract", lax: undefined }, [gdpr, lax])).toBe(
        `${AT} gives its basis under lax as undefined: give lax a value, or leave lax out`,
      );
      expect(refusal({ gdpr: undefined, lax: "contract" }, [gdpr, lax])).toBe(
        `${AT} gives its basis under gdpr as undefined, which leaves gdpr unanswered: give gdpr a value`,
      );
      expect(refusal({ gdpr: "contract", otherwise: undefined }, [gdpr, lax])).toBe(
        `${AT} gives otherwise for its basis as undefined: give otherwise a value, or leave otherwise out`,
      );
      expect(refusal({ gdpr: "contract", otherwise: undefined }, [gdpr, lax, second])).toBe(
        `${AT} gives otherwise for its basis as undefined, which leaves second unanswered: give otherwise a value`,
      );
      expect(refusal({}, [lax, loose])).toBe(
        `${AT} gives its basis per law and names no law: give one under lax and loose`,
      );
    });

    it("tells which laws may be left out where it tells to give one per law", () => {
      expect(refusal("legal-obligation", [gdpr, lax, loose])).toBe(
        `${AT} gives its basis "legal-obligation" alone, which rests on a rule or a contract of one law and answers for no other: give one per law, { gdpr: …, lax: …, loose: … }, where lax and loose may be left out`,
      );
    });
  });

  it("tells that a law without the word may be left out only where some law that answers has a word another lacks", () => {
    const sharing = lawSaying("sharing", { claims: ["public-health"] });
    const RULE =
      "which rests on a rule or a contract of one law and answers for no other: give one per law, { gdpr: …, sharing: … }";
    expect(refusal("public-health", [gdpr, sharing], "erasureExemption")).toBe(
      `${AT} gives its erasureExemption "public-health" alone, ${RULE}, where a law without the word may be left out`,
    );
    expect(refusal("legal-obligation", [gdpr, sharing])).toBe(
      `${AT} gives its basis "legal-obligation" alone, ${RULE}`,
    );
  });

  describe("of a field a law reads under its own name alone", () => {
    const strict = lawSaying("strict", { ownName: ["basis", "kind"] });
    const terse = lawSaying("terse", { optional: ["basis"], ownName: ["basis", "kind"] });
    const ONLY = (law: string) => `${law} reads one under its own name only`;

    it("gives the law what is under its name, and nothing given for others", () => {
      expect(given("contract", [gdpr, terse])).toEqual(["contract", undefined]);
      expect(given("contract", [gdpr, second, terse])).toEqual(["contract", "contract", undefined]);
      expect(given({ gdpr: "legal-obligation" }, [gdpr, terse])).toEqual([
        "legal-obligation",
        undefined,
      ]);
      expect(given({ gdpr: "consent", otherwise: "contract" }, [gdpr, second, terse])).toEqual([
        "consent",
        "contract",
        undefined,
      ]);
      expect(given({ terse: "legal-obligation", otherwise: "contract" }, [gdpr, terse])).toEqual([
        "contract",
        "legal-obligation",
      ]);
      expect(
        given({ strict: "processor", otherwise: "third-party" }, [gdpr, strict], "kind"),
      ).toEqual(["third-party", "processor"]);
      expect(given(undefined, [gdpr, strict], "kind")).toEqual([undefined, undefined]);
    });

    it("gives it the value alone where the app is under it alone", () => {
      expect(given("contract", [terse])).toEqual(["contract"]);
      expect(given("processor", [strict], "kind")).toEqual(["processor"]);
    });

    it("reads any other field of it as given", () => {
      expect(given("contract", [gdpr, strict], "ground")).toEqual(["contract", "contract"]);
    });

    it("refuses one given alone that leaves it unanswered, or that no law reads", () => {
      expect(refusal("processor", [gdpr, strict], "kind")).toBe(
        `${AT} gives its kind "processor" alone, while ${ONLY("strict")}: give one per law, { gdpr: …, strict: … } or { strict: …, otherwise: … }`,
      );
      expect(refusal("contract", [strict, terse])).toBe(
        `${AT} gives its basis "contract" alone, while strict and terse read one under their own name only: give one per law, { strict: …, terse: … }, where terse may be left out`,
      );
      expect(refusal("contract", [terse, lawSaying("silent", { fields: [] })])).toBe(
        `${AT} gives its basis "contract" alone, while ${ONLY("terse")}: give one per law, { terse: … }, where terse may be left out`,
      );
    });

    it("refuses a word that rests on a rule of one law given alone, by the laws that read it", () => {
      expect(refusal("legal-obligation", [gdpr, terse])).toBe(
        `${AT} gives its basis "legal-obligation" alone, which rests on a rule or a contract of one law and answers for no other: give one per law, { gdpr: …, terse: … }, where terse may be left out`,
      );
      const ruled = lawSaying("ruled", {
        optional: ["basis"],
        ownName: ["basis"],
        norms: { basis: ["contract"] },
      });
      expect(given("contract", [gdpr, ruled])).toEqual(["contract", undefined]);
      expect(given({ gdpr: "consent", otherwise: "contract" }, [gdpr, second, ruled])).toEqual([
        "consent",
        "contract",
        undefined,
      ]);
    });

    it("refuses an otherwise that leaves it unanswered, or that answers for none", () => {
      expect(refusal({ gdpr: "processor", otherwise: "processor" }, [gdpr, strict], "kind")).toBe(
        `${AT} gives its kind under gdpr and otherwise, and leaves strict unanswered, while ${ONLY("strict")}: add strict in place of otherwise`,
      );
      expect(
        refusal({ gdpr: "processor", otherwise: "processor" }, [gdpr, second, strict], "kind"),
      ).toBe(
        `${AT} gives its kind under gdpr and otherwise, and leaves strict unanswered, while ${ONLY("strict")}: add strict`,
      );
      expect(
        refusal({ gdpr: "contract", otherwise: "legal-obligation" }, [gdpr, second, strict]),
      ).toBe(
        `${AT} gives otherwise "legal-obligation" for its basis, which rests on a rule or a contract of one law and answers for no other: give one per law, { gdpr: …, second: …, strict: … }`,
      );
      expect(refusal({ otherwise: "processor" }, [gdpr, strict], "kind")).toBe(
        `${AT} gives otherwise for its kind and names no law, while ${ONLY("strict")}: give one per law, { gdpr: …, strict: … } or { strict: …, otherwise: … }`,
      );
      expect(refusal({ gdpr: "contract", otherwise: "contract" }, [gdpr, terse])).toBe(
        `${AT} gives otherwise for its basis, which answers for no law left, since ${ONLY("terse")}: leave otherwise out`,
      );
      expect(refusal({ otherwise: "contract" }, [gdpr, terse])).toBe(
        `${AT} gives otherwise for its basis and names no law: give the value alone if every law but terse admits it, or one per law, { gdpr: …, terse: … }, where terse may be left out`,
      );
    });

    it("tells to add it by its name, and otherwise for the others alone", () => {
      expect(refusal({ gdpr: "processor" }, [gdpr, strict], "kind")).toBe(
        `${AT} gives its kind under gdpr and leaves strict unanswered: add strict`,
      );
      expect(refusal({ gdpr: "processor" }, [gdpr, second, strict], "kind")).toBe(
        `${AT} gives its kind under gdpr and leaves second and strict unanswered: add second and strict, or otherwise for the laws not named but strict`,
      );
      expect(refusal({ terse: "contract" }, [gdpr, terse])).toBe(
        `${AT} gives its basis under terse and leaves gdpr unanswered: add gdpr, or otherwise for the laws not named`,
      );
    });
  });

  describe("of what rests on a rule or a contract of one law, under two or more", () => {
    // What of the field's value each word is.
    const giving = (field: LawField, word: string): unknown =>
      field === "special" ? { condition: word } : field === "criminal" ? { authority: word } : word;
    const RULE =
      "which rests on a rule or a contract of one law and answers for no other: give one per law,";
    const ONE_LAW: readonly (readonly [LawField, readonly string[]])[] = [
      ["basis", ["legal-obligation", "public-task"]],
      [
        "special",
        [
          "employment-and-social-protection",
          "substantial-public-interest",
          "health-or-social-care",
          "public-health",
          "archiving-research-or-statistics",
        ],
      ],
      ["criminal", CRIMINAL_DATA_AUTHORITIES],
      ["erasureExemption", ["public-health", "archiving-research-or-statistics"]],
      ["ground", ["law"]],
    ];

    it.each(ONE_LAW)(
      "refuses a %s of %j alone and under otherwise, and takes it by name",
      (field, words) => {
        for (const word of words) {
          const value = giving(field, word);
          const whole = value === word ? "…" : "{ … }";
          const each = `{ gdpr: ${whole}, second: ${whole} }`;
          expect(refusal(value, undefined, field)).toBe(
            `${AT} gives its ${field} "${word}" alone, ${RULE} ${each}`,
          );
          for (const named of [{}, { gdpr: value }]) {
            expect(refusal({ ...named, otherwise: value }, undefined, field)).toBe(
              `${AT} gives otherwise "${word}" for its ${field}, ${RULE} ${each}`,
            );
          }
          expect(given({ gdpr: value, second: value }, undefined, field)).toEqual([value, value]);
          expect(given(value, [gdpr], field)).toEqual([value]);
        }
      },
    );

    it.each([
      ["basis", LEGAL_BASES],
      ["special", SPECIAL_CATEGORY_CONDITIONS],
      ["ground", AUTOMATED_DECISION_GROUNDS],
      ["kind", RECIPIENT_KINDS],
    ] as const)("takes every other %s alone and under otherwise", (field, words) => {
      const norms = ONE_LAW.find(([of]) => of === field)?.[1] ?? [];
      const shared = words.filter((word) => !norms.includes(word));
      expect(shared.length).toBeGreaterThan(0);
      for (const word of shared) {
        const value = giving(field, word);
        expect(given(value, undefined, field)).toEqual([value, value]);
        expect(given({ gdpr: value, otherwise: value }, undefined, field)).toEqual([value, value]);
      }
    });

    it("asks it of a law that has such a notion alone too, and of what is no word", () => {
      expect(refusal({ authority: "law" }, [gdpr, third], "criminal")).toBe(
        `${AT} gives its criminal "law" alone, ${RULE} { gdpr: { … } }`,
      );
      expect(refusal({}, undefined, "criminal")).toBe(
        `${AT} gives its criminal alone, ${RULE} { gdpr: { … }, second: { … } }`,
      );
      expect(refusal(null, undefined, "erasureExemption")).toBe(
        `${AT} gives its erasureExemption alone, ${RULE} { gdpr: …, second: … }`,
      );
      expect(refusal({ gdpr: {}, otherwise: undefined }, undefined, "criminal")).toBe(
        `${AT} gives otherwise for its criminal, ${RULE} { gdpr: { … }, second: { … } }`,
      );
      expect(given(undefined, undefined, "criminal")).toEqual([undefined, undefined]);
      // The word without its object is no condition, which is each law's to refuse.
      expect(given("public-health", undefined, "special")).toEqual([
        "public-health",
        "public-health",
      ]);
      // No law has such a notion, so none is there to name.
      expect(
        given({ authority: "law" }, [third, lawSaying("fifth", { fields: [] })], "criminal"),
      ).toEqual([undefined, undefined]);
    });

    it("goes alone by the words of every law that answers, and under otherwise by those of the laws not named", () => {
      const lax = lawSaying("lax", { norms: {} });
      const strict = lawSaying("strict", { norms: { basis: ["contract"] } });
      expect(refusal("legal-obligation", [lax, gdpr])).toBe(
        `${AT} gives its basis "legal-obligation" alone, ${RULE} { lax: …, gdpr: … }`,
      );
      expect(refusal("contract", [gdpr, strict])).toBe(
        `${AT} gives its basis "contract" alone, ${RULE} { gdpr: …, strict: … }`,
      );
      expect(given({ gdpr: "contract", otherwise: "legal-obligation" }, [gdpr, lax])).toEqual([
        "contract",
        "legal-obligation",
      ]);
      expect(refusal({ gdpr: "consent", otherwise: "contract" }, [gdpr, lax, strict])).toBe(
        `${AT} gives otherwise "contract" for its basis, ${RULE} { gdpr: …, lax: …, strict: … }`,
      );
    });
  });

  describe("of a field only the laws asked answer for", () => {
    const AT_RECIPIENT = 'Port customer.mailer, implementation "brevo": recipient';
    const fourth = lawSaying("fourth", {});
    const asking = (value: unknown, asked: readonly Law[], laws = [gdpr, second, fourth]) => {
      try {
        return laws.map(
          givenEachLaw({
            given: value,
            field: "safeguard",
            laws,
            at: AT_RECIPIENT,
            asked: { laws: asked, unasked: "takes none in US" },
          }),
        );
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigurationError);
        return (error as Error).message;
      }
    };

    it("refuses a value given alone, naming those laws, whatever the others have a notion of", () => {
      expect(asking("certification", [gdpr, fourth])).toBe(
        `${AT_RECIPIENT} gives its safeguard "certification" alone, which rests on a rule or a contract of one law and answers for no other: give one per law, { gdpr: …, fourth: … }`,
      );
      expect(asking("certification", [gdpr])).toBe(
        `${AT_RECIPIENT} gives its safeguard "certification" alone, which rests on a rule or a contract of one law and answers for no other: give one per law, { gdpr: … }`,
      );
      expect(asking("certification", [])).toEqual([undefined, undefined, undefined]);
      expect(asking(undefined, [gdpr])).toEqual([undefined, undefined, undefined]);
    });

    it("gives each of them the value under its name, and refuses one of otherwise", () => {
      expect(asking({ gdpr: "certification", fourth: "derogation" }, [gdpr, fourth])).toEqual([
        "certification",
        undefined,
        "derogation",
      ]);
      expect(asking({ gdpr: "certification", otherwise: "derogation" }, [gdpr, fourth])).toBe(
        `${AT_RECIPIENT} gives otherwise "derogation" for its safeguard, which rests on a rule or a contract of one law and answers for no other: give one per law, { gdpr: …, fourth: … }`,
      );
    });

    it("refuses a law that is not asked, in the words given for it", () => {
      expect(asking({ gdpr: "certification", second: "derogation" }, [gdpr])).toBe(
        `${AT_RECIPIENT} gives its safeguard for second, which takes none in US: leave second out`,
      );
    });

    it("counts a law answered or unanswered among those asked alone", () => {
      expect(asking({ gdpr: "certification" }, [gdpr])).toEqual([
        "certification",
        undefined,
        undefined,
      ]);
      expect(asking({ gdpr: "certification" }, [gdpr, fourth])).toBe(
        `${AT_RECIPIENT} gives its safeguard under gdpr and leaves fourth unanswered: add fourth`,
      );
      expect(asking({ gdpr: "certification", otherwise: "derogation" }, [gdpr])).toBe(
        `${AT_RECIPIENT} gives otherwise for its safeguard, while it names every law that has one: leave otherwise out`,
      );
    });

    it("refuses one per law while the app is under one law, asked or not", () => {
      const underOne = `${AT_RECIPIENT} gives its safeguard per law, and the app is under one: give the value alone`;
      expect(asking({ gdpr: "certification" }, [gdpr], [gdpr])).toBe(underOne);
      expect(asking({ gdpr: "certification" }, [], [gdpr])).toBe(underOne);
    });
  });
});

describe("givenEachLaw of a safeguard", () => {
  const read = (value: unknown, laws: readonly Law[] = [gdpr, second]) =>
    laws.map(
      givenEachLaw({
        given: value,
        field: "safeguard",
        laws,
        at: AT,
        asked: { laws, unasked: "takes none" },
      }),
    );
  const refused = (value: unknown, laws?: readonly Law[]) => {
    try {
      read(value, laws);
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigurationError);
      return (error as Error).message;
    }
    return null;
  };

  it("reads every object as one per law, whatever its keys", () => {
    expect(refused({ third: "treaty" })).toBe(
      `${AT} gives its safeguard for "third", which is not a law the app is under: laws names "gdpr", "second"`,
    );
    expect(refused({})).toBe(
      `${AT} gives its safeguard per law and names no law: give one under gdpr and second`,
    );
    expect(refused({ third: "treaty" }, [gdpr])).toBe(
      `${AT} gives its safeguard per law, and the app is under one: give the value alone`,
    );
  });

  it("gives a word given alone to one law alone, and each its own of one per law", () => {
    expect(read("treaty", [gdpr])).toEqual(["treaty"]);
    expect(refused("treaty")).toBe(
      `${AT} gives its safeguard "treaty" alone, which rests on a rule or a contract of one law and answers for no other: give one per law, { gdpr: …, second: … }`,
    );
    expect(read({ gdpr: "certification", second: "treaty" })).toEqual(["certification", "treaty"]);
  });
});
