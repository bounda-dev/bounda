import { describe, expect, it } from "vitest";
import type { PersonalDataModule } from "../../modules/personal-data.ts";
import { buildPersonalCategories } from "../personal-data/categories.ts";
import { gdpr } from "./gdpr.ts";

const said = {
  retention: "1y",
  purposes: ["Serve the person"],
  holds: ["identifiers"],
  sources: ["data-subject"],
};

const health = { ...said, holds: ["health"] };

const built = buildPersonalCategories({
  retention: null,
  module: {
    laws: ["gdpr"],
    automatedDecisions: {},
    categories: {
      consented: { basis: "consent", ...said },
      contracted: { basis: "contract", ...said },
      obliged: { basis: "legal-obligation", ...said },
      tasked: { basis: "public-task", ...said },
      interested: { basis: "legitimate-interests", ...said },
      marketed: { basis: "consent", ...said, processedFor: ["direct-marketing"] },
      pitched: { basis: "legitimate-interests", ...said, processedFor: ["direct-marketing"] },
      studied: { basis: "contract", ...said, processedFor: ["statistics"] },
      archived: {
        basis: "contract",
        ...said,
        processedFor: ["statistics"],
        erasureExemption: "archiving-research-or-statistics",
      },
      surveyed: { basis: "public-task", ...said, processedFor: ["statistics"] },
      claimed: { basis: "contract", ...health, special: { condition: "legal-claims" } },
      disputed: {
        basis: "legitimate-interests",
        ...health,
        special: { condition: "legal-claims" },
      },
      screened: { basis: "contract", ...health, special: { condition: "public-health" } },
    },
  } as unknown as PersonalDataModule,
});

const each = <Told>(tell: (typeof gdpr)["keeps" | "ends" | "objectable" | "pendsObjection"]) =>
  Object.fromEntries(built.all.map((category) => [category.name, tell(category)])) as Record<
    string,
    Told
  >;

describe("what the GDPR says of a forgetting", () => {
  it("is reached by an objection on public-task or legitimate-interests, for direct marketing, and for research or statistics off public-task", () => {
    expect(each(gdpr.objectable)).toEqual({
      default: false,
      consented: false,
      contracted: false,
      obliged: false,
      tasked: true,
      interested: true,
      marketed: true,
      pitched: true,
      studied: true,
      archived: true,
      surveyed: true,
      claimed: false,
      disputed: true,
      screened: false,
    });
  });

  it("weighs an objection on public-task or legitimate-interests, never for direct marketing", () => {
    expect(each(gdpr.pendsObjection)).toEqual({
      default: false,
      consented: false,
      contracted: false,
      obliged: false,
      tasked: true,
      interested: true,
      marketed: false,
      pitched: false,
      studied: false,
      archived: false,
      surveyed: true,
      claimed: false,
      disputed: true,
      screened: false,
    });
  });

  it("keeps past a request what an exemption of article 17(3) spares, and past an objection that reaches it only a legal obligation or legal claims", () => {
    const gone = { obliged: false, request: false, objection: false };
    const kept = { obliged: false, request: true, objection: true };
    expect(each(gdpr.keeps)).toEqual({
      default: gone,
      consented: gone,
      contracted: gone,
      obliged: { obliged: true, request: true, objection: true },
      tasked: { obliged: false, request: true, objection: false },
      interested: gone,
      marketed: gone,
      pitched: gone,
      studied: gone,
      archived: { obliged: false, request: true, objection: false },
      surveyed: { obliged: false, request: true, objection: false },
      claimed: kept,
      disputed: kept,
      screened: kept,
    });
  });

  it("has a category end on consent, on special data on explicit consent, and for direct marketing", () => {
    const consent = "it is on consent, which a withdrawal ends";
    const marketing = "it is processed for direct-marketing, which an objection stops at once";
    expect(each(gdpr.ends)).toEqual({
      default: null,
      consented: consent,
      contracted: null,
      obliged: null,
      tasked: null,
      interested: null,
      marketed: consent,
      pitched: marketing,
      studied: null,
      archived: null,
      surveyed: null,
      claimed: null,
      disputed: null,
      screened: null,
    });
    const { of } = buildPersonalCategories({
      retention: null,
      module: {
        laws: ["gdpr"],
        automatedDecisions: {},
        categories: {
          agreed: { basis: "contract", ...health, special: { condition: "explicit-consent" } },
        },
      } as unknown as PersonalDataModule,
    });
    expect(gdpr.ends(of("agreed") ?? built.default)).toBe(
      "its special categories of data rest on explicit-consent, which a withdrawal ends",
    );
  });
});
