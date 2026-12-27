---
"@bounda-dev/core": minor
"@bounda-dev/cli": minor
"@bounda-dev/cloudflare": minor
---

**An app can name `"ccpa"`, the California Consumer Privacy Act, among its laws, alone or beside the others.** `laws: ["gdpr", "ccpa"]` in `bounda.personal-data.ts` has every category, automated decision and recipient judged by it too, and the exports, `recipientsOf`, `status()` and the record of processing tell under `laws.ccpa` what it says. No lawyer has reviewed how Bounda reads it. An app that does not name it changes nothing.

- An export asked under it never shows a value of `government-ids`, `bank-or-card-numbers`, `health-ids`, `credentials` or `biometric`: it tells the category and reads `null`, with `never-disclosed` in `withheld`. A category that holds one of them holds no other kind. Such an export is asked under `ccpa` alone.
- It asks for no `basis`, and takes `legal-obligation` alone. `erasureExemption` takes `legal-claims` and `consented-research`.
- An automated decision says what it is `about`: `financial-services`, `housing`, `education`, `employment`, `healthcare` or `other`.
- A recipient is a `service-provider`, a `contractor` or a `third-party`. One the data is sold to or shared with is refused, since Bounda has no way yet for a person to opt out of it.
- `processedFor` takes `inferring-characteristics`, which is refused under this law for sensitive data. No other law reads it.
- It has no rule on other countries, so nothing under it takes a `safeguard`.
- Adding it can end what a category under the GDPR kept past a forgetting. `bounda personal-data changes` says which and whose data would go, and nothing is destroyed until it is accepted.
- `bounda personal-data inventory --law ccpa` prints what the declaration says of what a privacy policy must describe, with each category in the terms of the act.

Before you add it to an app that keeps one of those values beside other data, start 0.8.0 once with the declaration as it is, and split the category in a later deploy: a value is held back by the categories it was ever in, and Bounda knows what each held only from its first start.
