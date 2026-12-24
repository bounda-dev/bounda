---
"@bounda-dev/core": patch
---

**`expectForgotten` and `expectTenantForgotten` no longer fail because a command was dispatched with an `idempotencyKey`.** They took the answer remembered under the key for the person's data, and reported its event ids, types and versions wherever they turned up. The answer is no longer looked for, nor is the message of a rejection in it: name in `values` what such a message quotes that no marked field holds. They look, as documented, only for the values of fields marked personal, those a read model kept, and what the test gives them. A test whose person has none of these is now told there is nothing to look for, as it is without an `idempotencyKey`.
