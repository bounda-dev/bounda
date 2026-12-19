---
"@bounda-dev/core": minor
"@bounda-dev/cli": minor
"create-bounda": minor
---

**Every category of personal data says what it holds, whatever the law.** `holds`, required on each category of `bounda.personal-data.ts`, lists the kinds of data it contains, such as `identifiers`, `purchases`, `health` or `government-ids`, and each law deduces from them what it asks. It takes the place of `special.kinds`.

What to change in an app:

1. Add `holds` to every category, a retired one too: `holds: ["identifiers"]`, or `[]` for one that contains none of the kinds Bounda names.
2. Move `special.kinds` there, under its new name, and leave the condition: `special: { kinds: ["health"], condition: "explicit-consent" }` is now `holds: ["health"], special: { condition: "explicit-consent" }`. A category with `criminal` holds `criminal-records`.

| In `special.kinds` | In `holds` |
| --- | --- |
| `racial-or-ethnic-origin` | `ethnicity` |
| `political-opinions` | `political-views` |
| `religious-or-philosophical-beliefs` | `beliefs` |
| `trade-union-membership` | `union-membership` |
| `sex-life-or-sexual-orientation` | `sexuality` |
| `genetic`, `biometric`, `health` | the same, with `health-ids` for a patient's or a health insurance's number |

- A category that holds special categories of data without `special`, or `criminal-records` without `criminal`, does not compile, and the error says which is missing. One that gives either without holding such data fails in `.bounda/types.ts`. The app refuses to start on both.
- A person's export, a tenant's and the record of processing tell each category's `holds`, `null` for the default one. `laws.gdpr.special` keeps its `kinds`, those of `holds` that article 9(1) lists.
- `bounda personal-data inventory` reports a personal field whose name says a kind of data its category does not say it holds, `looks-undeclared` in place of `looks-special`, now with identity documents, bank and card numbers, coordinates and nationality too.
- `isNot` on a field's mark answers a name that misleads, `personal(z.string(), { category: "profile", isNot: ["government-ids"] })`, and `.personal({ isNot })` in a read model: the finding goes, and the record lists what was ruled out. A kind Bounda does not know is refused, as in `holds`.
- `PersonalDataKind`, `PERSONAL_DATA_KINDS` and `GdprSpecialCategories` are new; `SpecialCategoryData` is the condition alone.
