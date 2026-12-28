---
title: Personal data keys
description: "The master key, the tenant's key, the forget ledger and the retention: the keys under runtime.personalData."
---

Each key here goes under `runtime.personalData` in [`bounda.config.ts`](/reference/configuration/).
An app that marks a field `personal` needs the three of this example:

```ts
export default defineConfig({
  storage: sqlite({ path: "./data/app.db" }),
  runtime: {
    personalData: {
      keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY" }),
      tenantKeys: sqlite({ path: "./keys/tenant-keys.db" }),
      forgetLedger: { store: sqlite({ path: "./ledger/forget-ledger.db" }) },
    },
  },
});
```

- Without one it needs, the app does not start, with a `ConfigurationError` that says what to set.
- `memory()` brings its own of all three, gone with the process, and so does a [test
  app](/personal-data/testing/) over any adapter.
- All of them are app-wide: no [override](/reference/configuration/runtime/#overrides) per aggregate.
- Under a `storage` that declares a [location](/personal-data/transfers/), the three declare theirs.

## `retention`

How long a person may go without an event of the app's aggregates naming them before the runtime
forgets them. A duration, or whole calendar months or years, `"6mo"`, `"6y"`. No default: without
it, or a category's own, nobody is forgotten for inactivity and nothing is recorded for it.

- It forgets as `forget` does, with `reason: "retention"`: every category but those an [erasure
  exemption](/personal-data/categories/) keeps.
- It is the retention of the default category. Each category `bounda.personal-data.ts` declares has
  its own.
- A person's events span aggregates, so their inactivity is one clock, not one per aggregate.
- A person with any restriction is left alone until it is lifted. One active again after being
  forgotten starts a new clock.
- Turning it on over a history, or shortening it, destroys nothing until you [accept
  it](/personal-data/changing-the-declaration/). Whoever was already inactive for that long is
  forgotten in the first passes after that.

See [retention](/personal-data/retention/).

## `laws`

The privacy laws a tenant is under, among those `bounda.personal-data.ts` declares. Every one of them,
by default. A list, or a function of the tenant that returns one, or `undefined` for every law:

```ts
laws: ({ tenant }) => LAWS[tenant],
```

- It is typed as `TenantLaws`, from `@bounda-dev/core/config`.
- A law the app does not declare, an empty list or one with a law twice fails the start with
  `ConfigurationError`.

See [laws per tenant](/personal-data/laws-per-tenant/).

## `keyWrapper`

The master key, which wraps every tenant's key, so no copy of the database opens a personal field
without it. Required once the registry marks a field `personal`, except over `memory()`.

```ts
keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY", previous: ["BOUNDA_OLD_MASTER_KEY"] }),
```

| Option of `masterKey` | What it is |
|---|---|
| `from` | The environment variable that holds the key in force: 32 random bytes in base64, as `openssl rand -base64 32` prints |
| `previous` | The variables of the keys used before. The worker rewraps what they wrapped, in the background |
| `location`, `safeguard` | [Where the host keeps the key](/personal-data/transfers/) |

The variables are read from the host's environment when the app starts. One that is missing or
malformed fails the start with `ConfigurationError`.

For a KMS or a vault, give a wrapper of your own through
[`defineKeyWrapper`](/personal-data/keys/#a-kms-or-a-vault). See [where the keys
live](/personal-data/keys/) and [rotating the master
key](/personal-data/rotating-keys/#rotating-the-master-key).

## `tenantKeys`

Where the tenant's key lives, apart from the storage's database. Required with `keyWrapper`, except
over `memory()`.

| Store | Example |
|---|---|
| An adapter pointed at another database | `sqlite({ path: "./keys/tenant-keys.db" })`, `postgresql({ url: TENANT_KEYS_URL })` |
| A keeper on Cloudflare, in the app's jurisdiction | `durableObjectTenantKeys({ storage })` |
| Workers KV, for an app that names no jurisdiction | `kvTenantKeys({ binding })` |
| A store of your own | `defineTenantKeyStore(create, { location, safeguard })` |

- An adapter that points at the storage's own database fails the start.
- `forgetTenant` destroys the key there, and the copies a move left in the stores of
  [`formerTenantKeys`](#formertenantkeys) or in any other the project's configuration can name.

See [the tenant key store](/personal-data/keys/#the-tenant-key-store).

## `formerTenantKeys`

The stores a tenant's key was kept in before `tenantKeys`, which hold a copy of its record until it
is removed. A list, none by default.

- The app opens them when it starts only while `tenantKeys` holds no record of its tenant. It then
  moves the record into `tenantKeys`, and refuses to start, rather than make a key anew, while one
  of them cannot be read.
- `forgetTenant`, `removeKeyCopies()`, `bounda tenant-key status`, `remove-stale` and
  `rewrap-master` read each, and on Cloudflare `createWorker`'s `scheduled`.
- No location is checked, since a store named to be emptied must open wherever it is. The record of
  processing lists each.

See [moving a tenant's key](/personal-data/rotating-keys/#moving-a-tenants-key-to-another-store).

## `forgetLedger.store`

Where every forgetting, restriction, redaction and disclosure is recorded outside the database, so a
restored backup does not bring back everyone forgotten after it was taken. Required when the app
[declares personal data](#what-declares-personal-data).

| Store | Example |
|---|---|
| An adapter pointed at another database, which creates [its tables](#the-tables-it-creates) there on first use | `sqlite({ path: "./ledger/forget-ledger.db" })`, `postgresql({ url })` |
| A keeper on Cloudflare, from `@bounda-dev/cloudflare` | `durableObjectForgetLedger({ storage })` |
| A ledger of your own | `defineForgetLedger(create, { location, safeguard })` |

What the app does with it:

- **Before it commits**, each forgetting, restriction, redaction and disclosure is written there.
  One the ledger has not taken fails with
  [`FORGET_LEDGER_UNAVAILABLE`](/reference/errors/#forget_ledger_unavailable) and changes nothing,
  so trying again is safe.
- **When it starts**, it waits for the ledger to be reconciled, however long that takes. A ledger it
  cannot read fails the start with
  [`FORGET_LEDGER_UNRECONCILED`](/reference/errors/#forget_ledger_unreconciled).
- **In the background**, it copies every `PersonalDataForgotten` of the stream to it again, which
  marks each intention committed.
- **When a command or a handler concerns a person**, a mark is read there, which tells a database
  [restored under the app](/guides/after-a-restore/#commands-and-pending-work). A ledger that cannot
  be read refuses nothing unless a restore was found.
- A command that touches no personal data never calls it. [`bounda
  forgotten`](/reference/cli/forget-ledger/#bounda-forgotten) does not need it.

What is refused, with `ConfigurationError`:

- an adapter that points at the storage's own database;
- a ledger of your own that still sets `visibilityDelayMs`, or lacks `readLanded`: it must show every
  write it took to the next read (see [bringing your own](/personal-data/forget-ledger/));
- the option `strict`, which is gone: the ledger always is.

An entry holds the person's id, the event's id, the time, the reason and the fingerprints of the keys
it destroys. See [backups](/personal-data/forget-ledger/).

### What declares personal data

Any of these, and the app needs a ledger:

- a field marked `personal()` or `person()`, in an event's or a command's payload, a process's state
  or a read model;
- a read model that projects Bounda's `PersonalDataForgotten`;
- a category in `bounda.personal-data.ts`;
- an event the store holds of a type an earlier deploy marked so, even when no module marks
  anything now.

Without a `forgetLedger` such an app does not start, even when it names `formerForgetLedgers`. With the
generated `.bounda/register.d.ts`, `defineConfig` makes it a type error too, unless `storage` brings a
ledger of its own.

`memory()`, and SQLite in memory (`sqlite({ memory: true })`), bring a ledger in memory, since
nothing they keep outlives the process, and so does a [test app](/guides/testing/) over any adapter.
A `forgetLedger` you configure wins over it.

### The tables it creates

| Table | What it holds |
|---|---|
| `bounda_forget_ledger` | The entries |
| `bounda_forget_ledger_marks` | The mark that tells a [restore](/personal-data/restores/) made while the app was stopped |
| `bounda_forget_ledger_fence` | Each tenant's [fence](/personal-data/freezing-a-tenant/) |
| `bounda_forget_ledger_landing` | Where the ledger took each tenant's last write |

## `forgetLedger.reconcileEvery`

How often the running app reads the ledger again, one instance a round. Default `"5m"`
(`DEFAULT_FORGET_LEDGER_RECONCILE_EVERY_MS`).

Each round commits again, under its own id, time and reason, every forgetting the database does not
hold whose person still holds a key it names: one a restored backup rolled back, or one whose commit
never happened.

- The app also reads the ledger when it starts, and a restore the instances find reconciles at once.
- A Durable Object only runs a round on the passes it wakes for anyway. It reconciles on every start.

## `forgetLedger.keepFor`

How long an entry is kept after the forgetting. No default.

Set it longer than the oldest backup you can restore: an older backup brings back whoever the pruned
entries named. It must be longer than `reconcileEvery`.

- The instance that runs a periodic round prunes the older entries after it, so a SQL ledger is
  pruned only while an app of the tenant runs. The keeper prunes its own on its alarm.
- Without it, entries are kept until their tenant is [forgotten](/personal-data/forgetting-a-tenant/)
  and every recipient of its data told. That clears a tenant's entries whatever `keepFor` says.

## `forgetLedger.timeout`

How long one call to the ledger may take before it is given up with
[`FORGET_LEDGER_TIMEOUT`](/reference/errors/#forget_ledger_timeout). Default `"10s"`
(`DEFAULT_FORGET_LEDGER_TIMEOUT_MS`).

It bounds each call alone. The start waits for the reconciliation as a whole however long it takes.

## `formerForgetLedgers`

The ledgers a tenant's entries were kept in before `forgetLedger.store`, as a move to another store
leaves them. A list, none by default. Nothing else names them, and they hold those entries until they
are pruned or the tenant is forgotten. See [moving the
ledger](/personal-data/moving-the-ledger/).

Who reads them:

| Who | What it does |
|---|---|
| The app's reconciliation, at the start, at each periodic pass and wherever it finds a restore | Reads each after the ledger in force, from the cursor the database keeps of that store, and applies what the database lacks |
| The app, after its periodic reconciliation | Prunes past `forgetLedger.keepFor` each that can be pruned |
| [`bounda forget-ledger prune --all-tenants`](/reference/cli/forget-ledger/#bounda-forget-ledger-prune) | Prunes each, past the `keepFor` of each tenant it holds |
| [`bounda forget-ledger stranded`](/reference/cli/forget-ledger/#bounda-forget-ledger-stranded) | Reads each for the entries no app applies, those from before where the reconciliation reads it. [`bounda forget-ledger apply`](/reference/cli/forget-ledger/#bounda-forget-ledger-apply) takes them |
| `forgetTenant` | Records again the disclosures each holds that the database lost, and clears the tenant's entries once every recipient is told |
| The record of processing | Lists each |

When one fails:

- One that cannot be opened or read fails the reconciliation, which is held and tried again, and
  fails the start. The app opens each when it first reads it.
- One the configuration cannot open or reach as it stands fails the start with `ConfigurationError`,
  as it would in force: a ledger that sets `visibilityDelayMs` or lacks `readLanded`, for example.
- One that is the ledger in force, the same definition or an adapter of the same kind and options, is
  refused, and so is an adapter pointed at the storage's own database.

The details:

- An app that declares no personal data may name them without `forgetLedger`: it reads them alone,
  and keeps them until the tenant is forgotten.
- A store another tenant's configuration names is read by no reconciliation of this tenant until its
  own configuration names it here.
- No location is checked, since a store named to be emptied must open wherever it is.
- Two definitions of one store that only `storeId` tells apart, as two
  `durableObjectForgetLedger({ storage })` with one binding, are read once.
