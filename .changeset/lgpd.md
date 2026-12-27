---
"@bounda-dev/core": minor
"@bounda-dev/cli": minor
"@bounda-dev/cloudflare": minor
---

**An app can name `"lgpd"`, the General Data Protection Law of Brazil, among its laws, alone or beside the others.** `laws: ["gdpr", "lgpd"]` in `bounda.personal-data.ts` has every category, automated decision, recipient and store judged by it too, and the exports, `recipientsOf`, `status()` and the record of processing tell under `laws.lgpd` what it says. No lawyer has reviewed how Bounda reads it. An app that does not name it changes nothing.

- `basis` takes the ten of article 7, such as `credit-protection`, `health-care` and `research-body`. Where a category holds sensitive data, `special: { condition }`, one of article 11, takes the place of its basis under this law. `biometric-not-identifying` is sensitive under it. Article 11(II)(d) is two words: `legal-claims`, for proceedings, which keeps the data past a forgetting, and `contract-rights`, for a contract with the person, which does not.
- It reads no `criminal` and no `ground`, and an app under it alone is refused either.
- A `legal-obligation` requires a category kept, and `research-body`, `legal-claims` and `public-policy` let it be, as its basis or its condition. `erasureExemption` takes `research-body`.
- Adding it can end what a category under the GDPR kept past a forgetting. `bounda personal-data changes` says which and whose data would go, and nothing is destroyed until it is accepted.
- Transfers are measured from Brazil, with the European Economic Area alone adequate and its own safeguards, such as `brazilian-standard-clauses`, and each names its `country`, one in the European Economic Area included. The European standard contractual clauses are none of them.
- An export has the rights the law gives, such as `confirmation`, `decision-review` and `complaint-to-consumer-body`.
- `bounda personal-data inventory --law lgpd` and `bounda personal-data export --law lgpd` print them for that law alone.
