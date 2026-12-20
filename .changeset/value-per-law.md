---
"@bounda-dev/core": minor
"@bounda-dev/cli": minor
---

**A category's basis, condition, authority and exemption, and a decision's ground, can be given under the law's name.** Each is a law's word, so `bounda.personal-data.ts` takes it alone, as before, or one per law: `basis: { gdpr: "legal-obligation" }`. Under one law both say the same, and nothing an app declares has to change.

- The generator's `PersonalData.Categories` and `PersonalData.AutomatedDecisions` now follow the laws the file exports as `laws`: they are `PersonalDataCategoriesOf<…>` and `AutomatedDecisionsOf<…>` of the file, both new. Run `bounda generate`.
- `PersonalDataCategory`, `PersonalDataCategories`, `AutomatedDecision` and `AutomatedDecisions` are what they were: each value alone, so code that reads `category.basis` or `decision.ground` through them compiles and hovers as before. Only the generator's two types take the object, so code that reads `PersonalData.Categories[string]["basis"]` now finds the word or `{ gdpr: … }`, and narrows with `typeof basis === "string"`.
- Under several laws a value alone is every law's, so it compiles only when every one admits it, and an object answers each law that has such a notion, with `otherwise` for the laws not named. The compiler refuses the rest where the value is written and says what to write, `PersonalDataDeclaration` in `.bounda/types.ts` names the category, the value and the law, and the app refuses to start on the same.
- A category one law requires kept while another has it end, as on a basis a withdrawal ends, is refused: declare two categories.
- `special` and `criminal` are given whole under a law's name, `special: { gdpr: { condition: … } }`, and a law named is given a value: `undefined` under its name is refused, by the types and at the start.
- What the compiler says of a `bounda.personal-data.ts` under one law changes in three ways. A word the GDPR does not name for a basis, an exemption or a ground is refused as `not assignable to type '{ readonly gdpr: LegalBasis; } | LegalBasis'`, where it said `'LegalBasis'`. A field left out is `required in type 'DeclaredCategoryUnder<["gdpr"]>'` or `'AutomatedDecisionUnder<string, ["gdpr"]>'`, where it said `'DeclaredCategory'` and `'AutomatedDecision<string>'`. And a `special` or `criminal` that is no object of theirs, as `{}` or one with a misspelled key, is told against `'SpecialCategoryData | { readonly gdpr: SpecialCategoryData; }'`, without the property it lacks or the spelling it meant.
