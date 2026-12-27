---
title: Data location on Cloudflare
description: Keep every tenant's object, its keys and its forget ledger in one jurisdiction, or the keys in another.
---

`cloudflare({ jurisdiction })` names the
[jurisdiction](https://developers.cloudflare.com/durable-objects/reference/data-location/) every tenant's
object is created in. Cloudflare then runs the object and keeps its SQLite only there, whichever part of
the world its requests come from. Read this page before the first deploy, since an object never moves.

```ts
// bounda.config.ts
import { cloudflare } from "@bounda-dev/cloudflare";
import { defineConfig } from "@bounda-dev/core/config";

export default defineConfig({ storage: cloudflare({ jurisdiction: "eu" }) });
```

| `jurisdiction` | The app's [location](/personal-data/transfers/) |
| --- | --- |
| `"eu"` | The European Economic Area |
| `"us"`, `"fedramp"`, `"fedramp-high"` | The United States |
| None | Not declared: each object is placed near its first request |

Any other value is refused with a `ConfigurationError`.

## Choose before the first deploy

`create-bounda` writes `jurisdiction: "eu"`: Bounda's defaults favour personal data staying in the
European Union, and an object placed elsewhere cannot be moved later. For an audience far from Europe,
take it out before the first deploy.

With a jurisdiction added later, every tenant is reached in a new, empty object, and its data stays in the
old one. What happens then depends on its [key](/adapters/cloudflare/keys/#tenant-keys):

| The tenant's key store | The new object |
| --- | --- |
| Keepers of `durableObjectTenantKeys({ storage })`, which follow `storage`'s jurisdiction | Finds a new, empty keeper too, and the tenant starts over with no data |
| A store that stays where it was | Refuses to start, since the tenant's key belongs to the old object |

## Reaching an object

The same name in two jurisdictions is two objects, so a tenant reached in both would have its data split
between them. Everything that reaches an object therefore takes the jurisdiction from the configuration:

- every host Bounda brings, `createWorker` among them;
- `tenantStub({ config, env, tenant })`, for a Worker of your own;
- `boundaNamespace({ config, env })`, which you resolve once where the Worker starts.

`env.STORE.idFromName` written by hand does not. The object checks where it was created before it stores
anything. One created in another jurisdiction than the configuration's, or in one when the configuration
names none, refuses to start with a `ConfigurationError`.

## What else must be there

With a jurisdiction, everything that holds personal data, or the key that opens it, is compared with it by
[legal regime](/personal-data/transfers/#when-it-is-a-transfer). The app refuses to start on one that
declares no location, and on one under another regime, unless it declares the
[safeguard](/personal-data/transfers/#in-another-jurisdiction) that one takes.
[`bounda personal-data inventory`](/reference/cli/declaration/#bounda-personal-data-inventory) refuses
the same.

Which regime takes which safeguard is for the privacy laws the app is under to say, and
[everything that takes the configuration judges it under them](/personal-data/transfers/#what-is-refused).
The tenant's object when it starts, `createBoundaKeeper` and a `createWorker` given the `registry`
read them there. `boundaNamespace`, `tenantStub` and a `createWorker` without the `registry` take
them as `laws`, the `laws` that `bounda.personal-data.ts` exports, and judge under the GDPR alone
without them, as an app without that file is. A tenant [under fewer
laws](/personal-data/laws-per-tenant/#on-cloudflare) changes nothing here: every store
the configuration names, and the key wrapper, are judged under every law of the app.

| What | How it says where it is |
| --- | --- |
| Keepers: `durableObjectTenantKeys({ storage })`, `durableObjectForgetLedger({ storage })` | They are in `storage`'s jurisdiction, unless they name [one of their own](#keepers-in-another-jurisdiction) |
| A read model on `cloudflare()` | It lives in the tenant's object, so its `cloudflare()` names the same jurisdiction as `storage`, or none when `storage` names none. Another is refused |
| A read model on another adapter, such as a PostgreSQL server or a Turso database | `location: "eu"`, or another under the same regime, such as `"de"` |
| The key wrapper | `masterKey({ from, location: "eu" })`, or a KMS through `defineKeyWrapper` |
| A tenant key store of your own | `defineTenantKeyStore(create, { location: "eu" })` |
| A forget ledger of your own | `defineForgetLedger(create, { location })` |
| Workers KV | It is in no jurisdiction: see [Tenant keys in Workers KV](#tenant-keys-in-workers-kv) |

Two things are yours to answer for:

- **A declared location.** The object checks its own jurisdiction, but Bounda takes every other location
  at its word. It cannot see where Cloudflare keeps a Worker's secrets, so that includes the master key in
  `BOUNDA_MASTER_KEY`.
- **The Worker.** The jurisdiction holds the objects, not the Worker in front of them, which runs near each
  request.

## Tenant keys in Workers KV

Workers KV holds to no jurisdiction. Its
[compatibility table](https://developers.cloudflare.com/data-localization/compatibility/) says
jurisdictional restrictions for KV pairs are not supported today, and even a namespace created in a
[jurisdiction](https://developers.cloudflare.com/kv/reference/data-location/) is cached outside it. So
`kvTenantKeys` declares no location by default, and an app with a jurisdiction refuses to start on it.

To use KV under a jurisdiction, declare that the records may be anywhere in the world, with the safeguard
that allows it:

```ts
kvTenantKeys({ binding, location: "global", safeguard: "standard-contractual-clauses" })
```

`"global"` is the only `location` it takes, and only together with a `safeguard`. The safeguard of an
adequacy decision is refused, since a decision covers a country, never anywhere.

## Keepers in another jurisdiction

`durableObjectTenantKeys` and `durableObjectForgetLedger` take a **`jurisdiction`** of their own, with the
**`safeguard`** it takes, as any
[store in another jurisdiction](/personal-data/transfers/#in-another-jurisdiction) does. Here the objects
are in the EU and the tenants' keys in the US:

```ts
const storage = cloudflare({ jurisdiction: "eu" });

export default defineConfig({
  storage,
  runtime: {
    personalData: {
      keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY", location: "eu" }),
      tenantKeys: durableObjectTenantKeys({
        storage,
        jurisdiction: "us",
        safeguard: "data-privacy-framework",
      }),
      forgetLedger: { store: durableObjectForgetLedger({ storage }) },
    },
  },
});
```

| Keepers in | `safeguard` |
| --- | --- |
| `"eu"` | None |
| `"us"`, `"fedramp"`, `"fedramp-high"`, under objects in the EU | `"data-privacy-framework"`, or one of articles 46 and 47 |
| `storage`'s own legal regime, such as `"fedramp"` under objects in `"us"` | None: both are in the United States, so it is no transfer |

`"data-privacy-framework"` rests on the EU-US Data Privacy Framework's adequacy decision, which covers only
the organisations on its list. Naming it says you verified that Cloudflare is one
([partial adequacy decisions](/personal-data/transfers/#partial-adequacy-decisions)).

- **The app refuses to start** on a keeper under another legal regime without the safeguard it takes, and
  on one under `storage`'s with a safeguard. The types take a `safeguard` only beside a `jurisdiction` in
  the United States.
- **Under two laws or more** a keeper's `safeguard`, and a Workers KV store's, is given
  [one per law](/personal-data/transfers/#under-several-laws), as any store's.
- **Choose before the first keeper exists**, as for the objects. A tenant whose key is reached in a new
  jurisdiction finds none there. To move keepers that exist, name the ones they leave as
  [former stores](/adapters/cloudflare/keys/#moving-tenant-keys).
- **A tenant has a keeper in each jurisdiction** when its key and its ledger are kept apart, both through
  the one `KEEPER` binding. Each store's keepers are created in its jurisdiction and never leave it. A
  keeper refuses a store's calls from outside that store's jurisdiction.

## Checking it

`bounda personal-data inventory` says where each holder and store is kept: `cloudflare, in eu`. Without a
jurisdiction it lists the storage, and every store that declares no location, as findings.

It states a transfer next to the store, by the legal regime it goes to, with what to verify of the
provider:

```
tenant-keys, in us, transferred to US under data-privacy-framework (article 45), on Commission Implementing Decision (EU) 2023/1795, ...
```

Each person's export lists the transfer in `stores`, with its `location` and, in `laws.gdpr.transfer`, its
`regime` and its `partialAdequacy`.

## Running locally

`workerd` has no jurisdictions where it runs locally, under `wrangler dev`, `vite dev` and the tests. Every
object stays on your machine there, and the setting is ignored.
