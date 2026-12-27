---
title: Laws per tenant
description: Put each tenant under the privacy laws of its own country, so its data is kept, exported and recorded by those alone.
---

A tenant is one customer of your app, with its own database. Without more, every tenant is under
every [law the app is under](/personal-data/categories/#the-laws-the-app-is-under). So in an app under
`gdpr` and `lgpd`, the invoice Spain requires kept is kept for the Brazilian customer too, and an
export of its data speaks of the GDPR. `runtime.personalData.laws` says which of them each tenant is
under:

```ts
// bounda.personal-data.ts: every law of the app
export const laws = ["gdpr", "lgpd"] satisfies PersonalData.Laws;
```

```ts
// bounda.config.ts
import { defineConfig, type TenantLaws } from "@bounda-dev/core/config";

const LAWS: Record<string, TenantLaws> = {
  "acme-es": ["gdpr"],
  "acme-br": ["lgpd"],
};

export default defineConfig({
  storage,
  runtime: { personalData: { laws: ({ tenant }) => LAWS[tenant] } },
});
```

Which laws reach a customer is yours to say. Bounda knows neither where it is nor whom its data is
about, and does not warn of a law left out.

## What it takes

- **A function of the tenant**, on every host. In a [configuration that is itself a function of the
  tenant](/reference/configuration/#one-configuration-per-tenant), a list does the same:
  `laws: LAWS[tenant]`. On Cloudflare one configuration serves every tenant, so only the function
  tells them apart.
- **Fewer laws than the app's, never others.** A law `bounda.personal-data.ts` does not declare, an
  empty list and a law named twice do not compile, and the app does not start on them.
- **Nothing**, `undefined`, for a tenant under every law of the app. In the example, any tenant that
  is not in the table.
- **By the tenant's name.** A Durable Object reached through an id without a name has its id for one.

## What it changes

The laws of the tenant decide what happens with its data:

| What | Under the tenant's laws alone |
| --- | --- |
| [Forgetting](/personal-data/forgetting/) | What is kept past it, and past an [objection](/personal-data/forgetting/#after-an-objection) |
| [Exporting](/personal-data/exporting/#the-laws-it-is-asked-under) | The laws it can be asked under. Another is refused, and the error names those the tenant is under |
| [Recipients](/personal-data/recipients/#telling-the-person), [a tenant's data](/personal-data/handing-back-a-tenant/) and `app.status()` | What each law says of them |
| [The record of processing](/personal-data/processing-record/) | Drawn with `--tenant`, or `personalDataInventory({ registry, config, tenant })`. Without a tenant it is the whole app's |
| [Where a store is kept](/personal-data/transfers/#what-is-refused) | Which places need a safeguard. One given for a law the tenant is not under is ignored. The types still ask for one [under each law of the app](/personal-data/transfers/#under-several-laws) |

So with the laws above, forgetting a person of `acme-br` erases an invoice kept on
`basis: { gdpr: "legal-obligation", otherwise: "contract" }`, and forgetting one of `acme-es` keeps it.

What it does not change is the declaration. It is checked against every law of the app, whatever the
tenant, so a mistake in it fails to compile today and not the day a customer of that country arrives.

Every command that takes `--tenant` or `--all-tenants` acts on each tenant under its own laws.

### An exemption that comes to nothing

A category can be kept only because one law requires it. For a tenant that is not under that law, an
`erasureExemption` another law claims may then keep nothing, since [every law has to let the category
be](/personal-data/categories/#what-rests-on-a-rule-of-one-law). That tenant starts, a forgetting erases the category, and neither
its exports nor its record state the exemption. Its record has a
[finding](/reference/cli/declaration/#findings-of-the-inventory) that names the law it is claimed under and the
one that erases it.

### On Cloudflare

A tenant's object knows its tenant, so its data follows the laws of that tenant as anywhere. A Worker
walks every tenant, and a keeper serves any. So every store the configuration
names, and the master key, are [judged](/adapters/cloudflare/data-location/#what-else-must-be-there)
under every law of the app, whatever `runtime.personalData.laws` gives.

## Asking which laws a tenant is under

`getLaws()`, on the app and on every `BoundaClient`, in React Router and on Cloudflare too, resolves
to them, in the order `bounda.personal-data.ts` names them. So the code that asks for an export is the
same for every tenant, and keeps no list of its own:

```ts
const exported = await app.exportPersonalData("c-42", { laws: await app.getLaws() });
```

In an app under [`ccpa`](/reference/ccpa/#what-an-export-never-shows) and another law that does not
compile, since an export under `ccpa` is asked alone. Ask for one under each:

```ts
for (const law of await app.getLaws()) {
  const exported = await app.exportPersonalData("c-42", { laws: [law] });
}
```

A [forgotten tenant](/personal-data/forgetting-a-tenant/) is refused it, as any other call.

## In the types

The compiler cannot know which laws a tenant is under. In an app under two laws or more, what each
law says is optional wherever no law was asked for: in `app.status()`, `recipientsOf`, a tenant's
export and the record of processing.

```ts
const recipients = await app.recipientsOf("c-42");
recipients[0]?.laws.gdpr?.kind;

const exported = await app.exportPersonalData("c-42", { laws: ["gdpr"] });
exported.laws.gdpr.rights; // asked for, so it is there
```

In an app under one law nothing changes: every tenant is under that one.

## Changing a tenant's laws

Taking a law from a tenant, or giving it one, can end what a category was kept on. So it is a
[change of the declaration](/personal-data/changing-the-declaration/): the tenant's database goes on
keeping what it kept until you accept.

```bash
bounda personal-data changes --tenant acme-br
bounda personal-data changes --tenant acme-br --apply
```

- The first prints which categories are kept for less and how many persons' data accepting destroys.
- A law taken by mistake destroys no invoice. Give it back, and nothing waits.
- `recipientsOf` and a tenant's export tell of a past disclosure under the laws the tenant is under now,
  with what each said of the recipient [then](/personal-data/recipients-over-time/#what-a-disclosure-keeps).
- The `forgottenRecipient` parts of a tenant's export count persons under the laws the tenant was under
  when each was forgotten. After a swap they say nothing under the new law, and someone whose data went to
  a recipient on terms that differed only under the law taken is counted once for each.
