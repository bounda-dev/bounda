---
"@bounda-dev/core": minor
---

**Forgetting a category now reaches what a projection copied of it into a column of another.** An invoice, kept by law for six years, holds the email the customer gave on consent. Withdrawing the consent, or forgetting the customer, destroyed the email in the event and left it readable in the invoice until somebody rebuilt the read model. Now the copy is sealed under the keys of both categories, so it reads as `null` once either is forgotten, in the live database and in any copy of it. What a forgetting keeps of the category it comes from is kept in the copy too, read only on a basis, and ends with its retention. A column kept in the clear is emptied, or its row deleted when the column is not optional.

- **Rebuild the read models with a personal column in another category than the event's field it copies** (`bounda rebuild <read-model>`): rows written before this version do not say which category they were copied from.
- **To keep a value for as long as the column's category, mark the event's field in that category.** The address an invoice must keep is `invoices` in the event too.
- **After you move a field to another category, rebuild the read models that copy it into a third one.** Until then their rows go with the category the field left.

[Copied from another category](https://docs.bounda.dev/personal-data/read-models/#copied-from-another-category) says what the runtime tells as a copy.
