---
"@bounda-dev/core": minor
"@bounda-dev/sqlite": minor
"@bounda-dev/postgresql": minor
"@bounda-dev/cloudflare": minor
---

**A store gives its `safeguard` per law when the app is under two laws or more.** Every adapter, `masterKey`, `defineKeyWrapper`, `defineTenantKeyStore`, `defineForgetLedger` and the Cloudflare keepers take it alone, as before, or one under each law's name, with `otherwise` for the laws not named: `safeguard: { gdpr: "data-privacy-framework", otherwise: "standard-contractual-clauses" }`. A law answers only where keeping the store there takes a safeguard under it, and the record of processing and each person's export tell, under each law's name, what that law was given. Under one law nothing changes: the options, what the compiler says of them and what the start refuses are as they were, and the form per law is refused.

- `AppDataLocationOptions`, in `@bounda-dev/core/adapter`, is `DataLocationOptions` for the laws the project's `bounda.personal-data.ts` names, and what the adapters and stores now take. An adapter of your own takes it in place of `DataLocationOptions` to do the same; `DataLocationOptions` stays what the GDPR alone takes. Under the GDPR alone an adapter typed with `DataLocationOptions` compiles as before. In a project under two laws or more it does not where it hands those options to `placementOf` or `memory`, or reads a definition's `safeguard` as a `StoreSafeguard`: there it takes `AppDataLocationOptions` and `AppStoreSafeguard`.
- `AppSafeguardIn<Location>` is the safeguard a store kept in that location declares under those laws, for a store always kept in the same place. `AppStoreSafeguard` is what a definition carries: `AdapterDefinition`, `Placement`, `TenantKeyStoreDefinition`, `ForgetLedgerDefinition` and `KeyWrapperDefinition` have it as their `safeguard`, which under the GDPR alone is `StoreSafeguard`, as before.
- Under two laws or more, a store that gives a safeguard no law takes there, none where one takes it, one for a law that takes none there or that the app is not under, or leaves a law unanswered, is refused at the start by its name, and by every command that loads the project. The compiler says the first three where the store is declared, and a safeguard per law without a location.
