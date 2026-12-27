---
"@bounda-dev/core": minor
"@bounda-dev/cli": minor
"@bounda-dev/cloudflare": minor
---

**An app can name `"fadp"`, the Swiss Federal Act on Data Protection, among its laws, alone or beside the others.** `laws: ["gdpr", "fadp"]` in `bounda.personal-data.ts` has every category, automated decision, recipient and store judged by it too, and the exports, `recipientsOf`, `status()` and the record of processing tell under `laws.fadp` what it says. No lawyer has reviewed how Bounda reads it. An app that does not name it changes nothing.

- A category's `basis` and a decision's `ground` are optional under it, and it has no `special` nor `criminal`: what is sensitive follows from what the category `holds`.
- `erasureExemption` takes `legal-claims`, `public-interest` or `archiving-research-or-statistics`, each kept for its retention. The first two are words of this law alone: `{ fadp: "legal-claims" }` is enough beside a law that keeps the category itself, and refused beside one that would erase it.
- Adding it can end what a category under the GDPR kept past a forgetting. `bounda personal-data changes` says which and whose data would go, and nothing is destroyed until it is accepted.
- Transfers are measured from Switzerland, with its own adequate countries and safeguards, such as `swiss-us-data-privacy-framework` and `recognised-standard-clauses`, and each names its `country`, one in the European Economic Area included.
- An export has the rights the act gives, such as `note-of-dispute` and `prohibition-of-disclosure`.
- `bounda personal-data inventory --law fadp` and `bounda personal-data export --law fadp` print them for that law alone.
