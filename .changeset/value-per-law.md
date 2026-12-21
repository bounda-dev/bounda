---
"@bounda-dev/core": minor
"@bounda-dev/cli": minor
---

**Under two laws or more, a category's basis, condition, authority and exemption, and a decision's ground, can be given one per law.** Each is a law's word, so `bounda.personal-data.ts` takes it alone, as before, or under each law's name, with `otherwise` for the laws not named: `basis: { gdpr: "legal-obligation", otherwise: "contract" }`. `"gdpr"` is still the only law `laws` admits, so nothing an app declares changes, and nothing the compiler says of it.

- The generator's `PersonalData.Categories` and `PersonalData.AutomatedDecisions` now follow the laws the file exports as `laws`: they are `PersonalDataCategoriesOf<…>` and `AutomatedDecisionsOf<…>` of the file, both new. Under one law they are `PersonalDataCategories` and `AutomatedDecisions`, as before. Run `bounda generate`.
- `PersonalDataCategory`, `PersonalDataCategories`, `AutomatedDecision` and `AutomatedDecisions` are what they were: each value alone.
- Under one law a value per law is refused, by the types and at the start: `gives its basis per law, and the app is under one: give the value alone`.
- Under several laws a value alone is every law's, so it compiles only when every one admits it, and an object answers each law that has such a notion, with `otherwise` for the laws not named. `special` and `criminal` are given whole under a law's name, and a law named is given a value: `undefined` under its name is refused. The compiler refuses the rest where the value is written and says what to write, `PersonalDataDeclaration` in `.bounda/types.ts` names the category, the value and the law, and the app refuses to start on the same.
- A category one law requires kept while another has it end, as on a basis a withdrawal ends, is refused: declare two categories.
