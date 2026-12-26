---
"@bounda-dev/core": minor
"@bounda-dev/cli": patch
---

Each privacy law now says what it says in types of its own. The `laws` of a person's export, a tenant's export, the record of processing, `recipientsOf` and `status()` are typed by the laws the project registers, each under its name in its own types, and a store reads back what each law said of a recipient as that law's. With the GDPR alone, the only law `laws` admits, every one of them has the type and the value it had, and what the stores keep and the CLI prints is the same to the letter. New types: `LawStatements`, what each law says by its name, and `AppLawStatements`, the part of it on one subject under the laws the app is under, which is what `laws` holds.
