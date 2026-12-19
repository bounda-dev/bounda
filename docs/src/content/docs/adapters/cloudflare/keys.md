---
title: Keys and the forget ledger on Cloudflare
description: Where a Cloudflare app keeps its master key, each tenant's key and the record of who was forgotten, and how to rotate or move them.
---

An app on Cloudflare that declares personal data keeps three things outside the tenant's object: the
master key, each tenant's key and the forget ledger. You need this page when you set the app up, when
you rotate the master key and when you move keys to another store.

The project `create-bounda` writes has all three. In an app of your own:

1. Set the [master key](#the-master-key) as a secret of the Worker.
2. Add the [keeper](#tenant-keys), a second Durable Object class that holds each tenant's key.
3. Name the [forget ledger](#the-forget-ledger), which the keeper holds too.

An app declares personal data with a field marked `personal()` or `person()`, or with a category in
`bounda.personal-data.ts`. [Encryption keys](/personal-data/keys/) explains how the keys relate.

## The master key

The [master key](/personal-data/keys/#a-master-key) wraps the keys below it. It is a secret of the
Worker, shared by every tenant's object and never in an object's SQLite:
`masterKey({ from: "BOUNDA_MASTER_KEY" })` reads it from the object's `env`.

Set it before the first deploy:

```sh
npx wrangler secret put BOUNDA_MASTER_KEY
```

- **In development**, a project from `create-bounda` has one generated in `.dev.vars`, which
  `wrangler dev` and the tests in `workerd` read and Git ignores.
- **With Deploy to Cloudflare**, the button asks for it, from the `.dev.vars.example` that names it.
- **Without it**, an object fails to start, with a `ConfigurationError` that names the variable.

## Tenant keys

Each object is a [tenant](/personal-data/keys/#tenants). Its key wraps the keys of its persons and of
its database. The key lives outside the object, so that
[forgetting the tenant](/personal-data/forgetting-a-tenant/) also reaches every point-in-time restore
of the object's storage.

`durableObjectTenantKeys({ storage })` keeps each tenant's key in a **keeper**: a Durable Object of its
own, one per tenant, of the class `createBoundaKeeper` returns. The key is wrapped under the master key,
and the keeper is in the [jurisdiction](/adapters/cloudflare/data-location/) `storage` names.

```ts
// bounda.config.ts
import { cloudflare, durableObjectForgetLedger, durableObjectTenantKeys } from "@bounda-dev/cloudflare";
import { defineConfig, masterKey } from "@bounda-dev/core/config";

const storage = cloudflare({ jurisdiction: "eu" });

export default defineConfig({
  storage,
  runtime: {
    personalData: {
      keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY", location: "eu" }),
      tenantKeys: durableObjectTenantKeys({ storage }),
      forgetLedger: { store: durableObjectForgetLedger({ storage }) },
    },
  },
});
```

```ts
// src/worker.ts
import { createBoundaKeeper, createBoundaObject } from "@bounda-dev/cloudflare";

export class Store extends createBoundaObject({ registry, config }) {}
export class Keeper extends createBoundaKeeper({ registry, config }) {}
```

```jsonc
// wrangler.jsonc
"durable_objects": {
  "bindings": [
    { "name": "STORE", "class_name": "Store" },
    { "name": "KEEPER", "class_name": "Keeper" }
  ]
},
"migrations": [{ "tag": "v1", "new_sqlite_classes": ["Store", "Keeper"] }]
```

- **The binding** is `KEEPER`, for both stores, unless their `binding` names another. An object whose
  `env` lacks it fails to start, with a `ConfigurationError` that names it.
- **The tenant's name** is the one the object was reached through, `idFromName`'s, or its id when it has
  none.
- **The `registry`** is the app's. Its `bounda.audit.ts` receives the record of each prune the keeper's
  alarm makes of a forget ledger kept there.
- **Another jurisdiction** for the keepers takes a safeguard: see
  [Keepers in another jurisdiction](/adapters/cloudflare/data-location/#keepers-in-another-jurisdiction).

### Operating a tenant

The object answers these calls through its stub, and `connect(stub)` types them:

| Call | What it does |
| --- | --- |
| `freezeTenant`, `unfreezeTenant` | [Freezes](/personal-data/freezing-a-tenant/) the tenant, its alarm unarmed until the freeze is lifted |
| `exportTenant` | [Hands the tenant back](/personal-data/handing-back-a-tenant/) before it is forgotten |
| `forgetTenant` | [Forgets the tenant](/personal-data/forgetting-a-tenant/) |
| `rotateTenantKey`, `retireTenantKeys` | [Rotates the tenant's key](/personal-data/rotating-keys/#rotating-the-tenants-key), `reseal` included, and retires its old versions |
| `personalDataChanges` | Shows the changes of a [declaration that keeps less](/personal-data/changing-the-declaration/) |
| `previewPersonalDataChanges` | Counts what accepting them would destroy |
| `acceptPersonalDataChanges` | Accepts them |

### After a tenant is forgotten

Every command, query and other use of the tenant's data rejects with `TenantForgottenError`, which
`createWorker` answers with a `410`. What still answers is what an operator needs: `status()`,
`getLag()`, the dead letters, `forgetTenant` again and `removeKeyCopies`.

Once the tenant's recipients are told, the object empties its storage with `deleteAll()` and holds
nothing but the forgetting. Two things outlast that for a while:

- **The object's history.** Cloudflare keeps a storage's point-in-time history for
  [30 days](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/). What was not
  sealed under the tenant's key, a read model's column
  [in the clear](/personal-data/read-models/#in-the-clear), stays there until then.
- **The keeper's history**, kept as long. Bounda never restores a keeper. One restored by hand to before
  a forgetting brings the tenant's key back, which opens its data again if the tenant's object is
  restored too, until that history ages out.

### Workers KV instead of keepers

`kvTenantKeys({ binding })` keeps the records in a Workers KV namespace instead, for an app whose
`cloudflare()` names no jurisdiction. KV is cached outside any jurisdiction, so an app with one refuses
to start on it, unless it
[declares where the records may be, with a safeguard](/adapters/cloudflare/data-location/#tenant-keys-in-workers-kv).

- Bind the namespace under `kv_namespaces`. `wrangler deploy` creates it when the binding has no id.
- Each tenant's record is one KV entry, named `bounda/tenant-keys/` and the tenant's name. `prefix` keeps the records
  under another root, for two apps on one namespace.
- KV has no compare-and-set. Each tenant's record is written by its own object alone, one write at a
  time, so none is needed.

## The forget ledger

The [forget ledger](/personal-data/forget-ledger/) is the record of every forgetting. Cloudflare can
restore a Durable Object's storage to a point in time, which brings back the keys of everyone forgotten
after it. The restore restarts the object, and an object that starts reads the ledger and forgets them
again.

`durableObjectForgetLedger({ storage })`, in the configuration [above](#tenant-keys), keeps it in the
tenant's keeper: outside the object and in the same jurisdiction.

- **An app that declares personal data needs one.** Its object does not start without it, with a
  `ConfigurationError`.
- **`keepFor` removes old entries.** The keeper removes each one once past it, on its own alarm, whether
  the tenant's object is awake or not
  ([keeping the ledger short](/personal-data/ledger-upkeep/#keeping-the-ledger-short)).
- **A keeper that does not answer stops what depends on it.** A forgetting the keeper does not take fails
  and forgets nobody. An object whose keeper cannot be read does not start.

There is no forget ledger in Workers KV. KV shows a key it has taken "up to 60 seconds or more" after it
was written, with no bound stated
([how KV works](https://developers.cloudflare.com/kv/concepts/how-kv-works/)). A reconciliation reading
it could never tell that it had read every forgetting a restore lost. The keeper's reads see every write
at once.

## Rotating the master key

A [rotation of the master key](/personal-data/rotating-keys/#rotating-the-master-key) rewraps each
tenant's key in the tenant key store. On Cloudflare the tenant's own object does it, so an object that
sleeps through the rotation would keep its key under the previous master key. The `scheduled` of
`createWorker` wakes those objects.

1. Put the new master key in force, with the old one as `previous`.
2. Give the Worker a cron trigger while the rotation is under way:

   ```jsonc
   // wrangler.jsonc
   "triggers": { "crons": ["*/30 * * * *"] }
   ```

3. Wait until a run logs `bounda worker found no tenant left under a previous master key`.
4. Remove `previous`.

Each run lists the tenants of the store still under a previous master key and calls `wake()` on each
one's object, which arms its alarm at once and rewraps its record there. The run logs how many it woke
and how many failed to wake, each of these named in an error line of its own.

A Worker of your own exports `scheduled` the same way, from the handler `createWorker` returns.

The same run also sweeps the [former tenant key stores](#moving-tenant-keys). Each part runs though the
other fails.

## Moving tenant keys

A tenant moves to another tenant key store when you change the KV prefix or binding, or go from KV to
keepers. Name the store it left among `formerTenantKeys`:

```ts
// bounda.config.ts
runtime: {
  personalData: {
    keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY" }),
    tenantKeys: durableObjectTenantKeys({ storage }),
    formerTenantKeys: [kvTenantKeys({ binding: "TENANT_KEYS" })],
  },
},
```

No copy by hand is needed. When an object starts and the store in force holds no record of its tenant,
it [moves the record](/personal-data/rotating-keys/#moving-a-tenants-key-to-another-store) from the
former store before anything reads it.

### Removing the copies left behind

A move leaves a
[copy of the key](/personal-data/rotating-keys/#moving-a-tenants-key-to-another-store) in the store the
tenant left. The Node CLI cannot reach a KV namespace or a keeper, so the tenant's own object removes it,
the one writer of its record, in KV too.

Give the Worker the same [cron trigger](#rotating-the-master-key). Each run calls `removeKeyCopies()` on
the object of every tenant a former store holds a record of:

| What the former store holds | What the object does |
| --- | --- |
| The only record of the tenant | Moves it into the store in force as it starts, then removes the copy left behind |
| A copy whose every key the store in force holds, or retired | Removes it |
| A copy of a tenant whose forgetting the store in force holds | Removes it |
| Any other copy | Leaves it, as `bounda tenant-key remove-stale` does |

Keep the cron trigger and the former store until a run removes and leaves none.

Forgetting a tenant removes its copies too: `forgetTenant` does it once the tenant is forgotten, and its
`keyCopies` names them, as in Node.

### Reading the log of a run

Each run logs `bounda worker swept the former tenant key stores`, with:

- how many tenants it reached, and of how many `only` a former store held a record;
- how many copies it removed and how many it left;
- how many objects failed, and how many stores it could not list.

A tenant whose copies stay gets an error line of its own. Its `named` says what the store in force held
against each copy left:

| `named` | Why the copy stays |
| --- | --- |
| `differs` | It holds keys the store in force neither holds nor retired |
| `anew` | It holds the tenant's forgetting, and the store in force a live record |
| `null` | It was left before it was judged |

- **`anew` stays on every run.** The tenant was
  [forgotten and made anew](/personal-data/rotating-keys/#moving-a-tenants-key-to-another-store). Forget it
  if it is not meant to live again. If it is, call `removeKeyCopies({ despiteForgetting: true })` on its
  object, from a Worker of your own.
- **An object that failed** may be one whose database the former store's record does not belong to. It
  refuses to start, as it would with the record copied by hand.
- **While the store in force cannot be read**, no former store is.
- **The store in force is never swept**, even when it is also named as a former one. A KV store is told
  apart by its binding and prefix, a keeper by its binding and jurisdiction.

## Moving the forget ledger

A [ledger moved](/personal-data/moving-the-ledger/) to keepers of another binding or
jurisdiction leaves its entries in the keepers it left. Name them among `formerForgetLedgers`:

```ts
forgetLedger: { store: durableObjectForgetLedger({ storage }), keepFor: "35d" },
formerForgetLedgers: [durableObjectForgetLedger({ storage, binding: "OLD_KEEPER" })],
```

The object then reads the former ledgers too, and applies what its storage lacks. So a restore to before
the move needs nothing by hand.

- **Name every store** a tenant's entries were kept in. An object reads only the ones its own
  configuration names.
- **Keep each one named** while a restorable copy of the object's storage may need it. No command applies
  by hand what a former ledger holds, since only the object opens its storage
  ([Limitations](/reference/limitations/)).

## How it works

### The keeper

- Each tenant's record is a row in its keeper's SQLite, written under compare-and-set. The ledger's
  entries are beside it when the app keeps its ledger there, in the tables
  [an adapter creates](/adapters/tables/#the-forget-ledger-and-the-tenant-key-store) for both.
- One more keeper, the directory, lists the tenants with a record in `bounda_keeper_tenants`, which a
  rotation of the master key goes through.
- Restoring a tenant's object leaves its keeper as it was.
- A keeper checks where it was created, as a tenant's object does. It refuses every call outside the
  jurisdiction its store is kept in, or for a tenant other than its own.

### Writing to the ledger

- Every forgetting writes its intention to the keeper before the object commits it. One the object did not
  get to commit, because it was evicted or its transaction failed, is committed at its next start.
- The ledger's [fence](/personal-data/freezing-a-tenant/) is a row in the keeper, checked in the same
  transaction as every append and raised mark. A freeze or a forgetting refuses them from any object at
  once.
- Once a [forgotten tenant](/personal-data/forgetting-a-tenant/)'s recipients are all told, its object has
  the keeper remove every entry and mark of its ledger, and the alarm with them, before it empties its own
  storage. The keeper keeps the tenant's key record, which records the forgetting.

### Entries that wait while the object sleeps

Some entries cannot be applied yet, such as a redaction the object can never apply whole. The keeper's
alarm would remove such an entry once past `keepFor`, so the object's reconciliation
[copies it under a later time](/personal-data/ledger-upkeep/#a-ledger-that-erases-entries-on-its-own) first: once it is
half of `keepFor` old, or `keepFor` less `reconcileEvery` when that comes sooner.

The periodic reconciliation never wakes an object on its own. For an object asleep that long, the keeper's
alarm does:

- It wakes the object through the binding `cloudflare()` names, once the oldest entry is that old.
- While an entry still is, it wakes it again each half of what `keepFor` leaves past that age.
- It reckons with the `keepFor` the app told it last. Lowering `keepFor` never lets the alarm remove an
  entry before it wakes the object for it.
- A wake that fails, or a Worker without that binding, is logged through the keeper's `logger` and tried
  again within the hour.

### Reading former forget ledgers

- The object's reconciliation reads each former ledger after the one in force: at its start, at its
  periodic pass and wherever it finds a restore. It opens each when it first reads it, and reads on from
  the cursor its storage keeps of that store.
- After its periodic reconciliation, it prunes a former keeper past the `keepFor` of the ledger in force,
  and keeps each entry its storage lacks that something still applies. A former keeper also removes its
  entries past that `keepFor` on its own alarm. Every opening of it sets that `keepFor`.
- When the tenant is forgotten, the object records again the disclosures each former ledger holds that its
  storage lost. Once every recipient is told, it clears the tenant's entries there behind its fence, each
  clear recorded as `clearForgetLedger`, before it empties its storage.
