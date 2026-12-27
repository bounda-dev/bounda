---
"@bounda-dev/core": minor
"@bounda-dev/cli": minor
"@bounda-dev/sqlite": minor
"@bounda-dev/postgresql": minor
"@bounda-dev/cloudflare": minor
"@bounda-dev/react-router": minor
"create-bounda": minor
---

**An app says which privacy laws it is under, and what each law says of its data is told apart from what the app declares.** `bounda.personal-data.ts` exports `laws`, as `["gdpr"]`. What the exports, the record of processing, `recipientsOf` and `status` tell of a law, a basis, a right, an exemption, a transfer, is now in `laws.gdpr` of the thing it is said of.

What to change in an app:

1. Add `export const laws = ["gdpr"] satisfies PersonalData.Laws;` to `bounda.personal-data.ts`, then run `bounda generate`. Without it the file does not compile and the app does not start. An app without that file is under the GDPR and changes nothing.
2. Where code reads what Bounda tells, read it from its new place:

| Of | Before | Now |
| --- | --- | --- |
| a person's export, and its stream's header | `rights` | `laws.gdpr.rights` |
| a category, in the exports and the record | `basis`, `special`, `criminal`, `erasureExemptions` | `laws.gdpr`, under the same names |
| an automated decision | `ground` | `laws.gdpr.ground` |
| a recipient, in `recipientsOf`, the exports, the record and `status` | `kind`, `transfer` | `laws.gdpr.kind`, `laws.gdpr.transfer` |
| a category of a recipient | `basis` | `laws.gdpr.basis` |
| a store kept in another jurisdiction, in the exports | `transfers`, each with its safeguard | `stores`, each with its `laws.gdpr.transfer` |
| a holder or a record of the inventory | `transfer` | `laws.gdpr.transfer` |
| what an export held back | each `withheld`'s `article` | `laws.gdpr.withheld` of the export or the record, by `reason` |

3. A `PersonalDataAccess` written by hand for an export, as a test of `onPersonalDataAccess` may have, takes the laws it was asked under: add `laws: ["gdpr"]` to its `detail`.
4. `PersonRecipient`, what `recipientsOf` and the exports list, is now a union told apart by `status`: `DisclosedPersonRecipient` or `UndisclosedPersonRecipient`. Code that reads one goes on as it was. `interface Mine extends PersonRecipient` becomes `type Mine = PersonRecipient & { … }`, and one written by hand as `presumed` or `declared` has `null` dates and says what each law says in `laws`.

- `bounda personal-data inventory --law gdpr`, and `personalDataInventory`'s `laws`, draw the record for the laws they name; each finding says in `askedBy` which laws it matters to.
- A disclosure is stored with what each law said of its recipient then, so one recorded before the app declared a law is told without that law. A custom `RecipientStore` and a forget ledger of your own keep `laws` where they kept `kind` and `transfer`.
- New types: `PrivacyLaw`, `PersonalDataLaws`, `RecipientLaws`, `LawStatements` and those of what the GDPR says (`GdprCategory`, `GdprRecipient`, `GdprStore`, `GdprExport`, `GdprRecord` and the rest), with `PRIVACY_LAWS`. `ExportedStore` takes the place of `ExportedTransfer`, and `StoreTransfer` that of `InventoryTransfer`.
