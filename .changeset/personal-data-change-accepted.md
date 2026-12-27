---
"@bounda-dev/core": minor
"@bounda-dev/postgresql": minor
"@bounda-dev/cloudflare": minor
"@bounda-dev/react-router": minor
"@bounda-dev/cli": minor
---

**Editing how you keep personal data destroys nothing until you accept it.** A shorter retention, an erasure exemption dropped or a field moved to a category kept for less applied at once to everyone, so a typo in `bounda.personal-data.ts` destroyed data for good at the next pass of the worker. Now each database keeps the declaration it accepted. While the code declares something else, data goes only when both let it: in the retention, in a `forget`, and in what a restore forgets again.

```bash
bounda personal-data changes          # what waits, and how many persons' data accepting it destroys
bounda personal-data changes --apply  # accept it
```

**If you relied on a shorter retention applying as it was deployed, run the second one after the deploy**, once the new code runs on every instance. What keeps data for as long or longer needs nothing.

- `app.personalDataChanges()`, `app.previewPersonalDataChanges()` and `app.acceptPersonalDataChanges()` do the same from code, on every client, a Worker's included. The preview also counts whom each recipient would be told of, and who is restricted, whose data goes once the restriction is lifted. Each database accepts on its own: `--tenant` and `--all-tenants` go through tenants, which `listTenants` lists for code of your own.
- `runtime.personalData.retention` waits like the retention of a category. `bounda status` shows what waits, and the access log records who accepted it.
- `forgetTenant` refuses while a category that left `legal-obligation` waits, as it does before the change, unless `despiteLegalObligations` says otherwise.
- The `keptUntil` and `restrictedUntil` of an export say when the runtime forgets the data, under both declarations.

**Moving a field to another category no longer loses what the law keeps.** After such a deploy, a value stays sealed in the old category until the worker gets to it. Forgetting the old category meanwhile destroyed it, though the new one keeps it; and what an earlier forgetting had kept was lost by the move itself. Now:

- A value goes by the category its field is in, whether or not the worker got to it, also when an upcast renamed the field in the same deploy, and in scheduled commands and dead letters too.
- What a forgetting had kept stays kept, and what was in force stays in force.
- A value already past its retention in the old category ends there, instead of starting the new one's.
- `redact` refuses, with a `ValidationError` that names the move, a field of an older event that would take along one whose move waits. Accept the move, or redact both.
- The worker no longer writes the same dead letter again without end, when it holds a value of a person forgotten before its field was marked and the field has moved since.

An adapter of your own gives `Storage` and its transactions an `acceptedDeclaration` store, which `acceptedDeclarationStoreContract` checks, and its `personalKeys` a `keep`, which stores a key as one a forgetting already kept. See [changing the declaration](https://docs.bounda.dev/personal-data/changing-the-declaration/).
