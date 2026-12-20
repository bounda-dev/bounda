---
"@bounda-dev/core": minor
"@bounda-dev/cli": minor
---

**A category's basis, condition, authority and exemption, and a decision's ground, can be given under the law's name.** Each is a law's word, so `bounda.personal-data.ts` takes it alone, as before, or one per law: `basis: { gdpr: "legal-obligation" }`. Under one law both say the same, and nothing an app declares has to change.

- The generator's `PersonalData.Categories` and `PersonalData.AutomatedDecisions` now follow the laws the file exports as `laws`: they are `PersonalDataCategoriesOf<…>` and `AutomatedDecisionsOf<…>` of the file, both new, and `PersonalDataCategory`, `AutomatedDecision` and `AutomatedDecisions` take the laws as a type argument. Run `bounda generate`.
- `PersonalDataCategory["basis"]`, `["special"]`, `["criminal"]` and `["erasureExemption"]`, and `AutomatedDecision["ground"]`, are wider: the value, or the object that gives it under the law's name. Code that read them as the value alone narrows first.
- Under several laws a value alone is every law's, so it compiles only when every one admits it, and an object answers each law that has such a notion, with `otherwise` for the laws not named. The compiler refuses the rest where the value is written and says what to write, `PersonalDataDeclaration` in `.bounda/types.ts` names the category, the value and the law, and the app refuses to start on the same.
- A category one law requires kept while another has it end, as on a basis a withdrawal ends, is refused: declare two categories.
- A basis the GDPR does not name is now refused as `not assignable to type '{ readonly gdpr: LegalBasis; } | LegalBasis'`.
