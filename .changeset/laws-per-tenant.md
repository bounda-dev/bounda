---
"@bounda-dev/core": minor
"@bounda-dev/cli": minor
"@bounda-dev/cloudflare": minor
"@bounda-dev/react-router": minor
---

**Each tenant under the laws of its own country.** `runtime.personalData.laws` says which of the laws `bounda.personal-data.ts` declares a tenant is under: a list, or a function of the tenant, the same on Node and on Cloudflare. Without it, every tenant is under all of them.

```ts
const LAWS: Record<string, TenantLaws> = { "acme-es": ["gdpr"], "acme-br": ["lgpd"] };

export default defineConfig({
  storage,
  runtime: { personalData: { laws: ({ tenant }) => LAWS[tenant] } },
});
```

- The laws of a tenant decide what a forgetting keeps of its data, which laws an export can be asked under, what its exports, its record of processing, `recipientsOf` and `app.status()` say, and which places a store needs a safeguard for. A law the app does not declare, an empty list and a law named twice do not compile, nor start.
- `await app.getLaws()`, on every client, says which laws the tenant is under: `app.exportPersonalData(id, { laws: await app.getLaws() })`.
- The declaration is still checked against every law of the app.
- Taking a law from a tenant, or giving it one, waits as any change of the declaration does: nothing is destroyed until you accept it, with `bounda personal-data changes --tenant`.
- Every command with `--tenant` or `--all-tenants` acts under each tenant's laws. `bounda personal-data inventory --tenant` prints the tenant's record, and `personalDataInventory` takes a `tenant`; without one, the record is the whole app's.
- On Cloudflare every tenant shares one configuration, so its key wrapper and its read models on other adapters are now judged under every law of the app too, when a Worker that knows those laws starts and when an object opens.
- An erasure exemption that keeps nothing for a tenant, since another of its laws erases the category, is no longer stated in its exports nor in its record, which reports it as `void-exemption`.

What to change in an app under two laws or more: what each law says is now optional where no law was asked for, in `app.status()`, `recipientsOf`, a tenant's export and the record of processing, because a tenant may not be under it. Write `laws.gdpr?.basis` there. An export asked under a law still has it. An app under one law changes nothing.

See [laws per tenant](https://docs.bounda.dev/personal-data/laws-per-tenant/).
