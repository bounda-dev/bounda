---
title: Configuration
description: Every key of bounda.config.ts with its default, each linked to what it does.
---

`bounda.config.ts` exports `defineConfig({...})` from `@bounda-dev/core/config`:

```ts
import { defineConfig } from "@bounda-dev/core/config";
import { postgresql } from "@bounda-dev/postgresql";

export default defineConfig({
  storage: postgresql({ url: process.env.DATABASE_URL! }),
  ports: { order: { notifier: "smtp" } },
  runtime: { role: "worker", policies: { timeout: "1m" } },
});
```

`boot()` reads it, and `createApp` takes the same object. `createTestApp` does not read it: it
takes its own (see [testing](/guides/testing/)).

## Every key

| Key | Default | What it decides |
|---|---|---|
| [`storage`](#storage) | required | The database that holds the events |
| [`readModels`](#readmodels) | `{}` | Another database for some read models |
| [`ports`](#ports) | `{}` | The implementation each port uses |

Under `runtime`:

| Key | Default | What it decides |
|---|---|---|
| [`role`](/reference/configuration/runtime/#role) | `"all"` | Whether this process does the background work |
| [`commands.timeout`](/reference/configuration/runtime/#commandstimeout) | `"30s"` | How long a command handler may take |
| [`commands.concurrencyRetries`](/reference/configuration/runtime/#commandsconcurrencyretries) | `3` | How often a command runs again after losing a race |
| [`commands.idempotencyKeyLifetime`](/reference/configuration/runtime/#commandsidempotencykeylifetime) | `"24h"` | How long an `idempotencyKey` is remembered |
| [`policies.timeout`](/reference/configuration/runtime/#policiestimeout) | `"30s"` | How long a policy handler may take |
| [`policies.retry`](/reference/configuration/runtime/#policiesretry) | exponential, 3 runs | How a failed policy, or a failed scheduled command, is retried |
| [`policies.maxChainDepth`](/reference/configuration/runtime/#policiesmaxchaindepth) | `25` | How many hops a chain of reactions may take |
| [`processes.timeout`](/reference/configuration/runtime/#processestimeout) | `"7d"` | How long a process stays open before `at-timeout.ts` runs |
| [`processes.handlerTimeout`](/reference/configuration/runtime/#processeshandlertimeout) | `"30s"` | How long a process handler may take |
| [`processes.retry`](/reference/configuration/runtime/#processesretry) | exponential, 3 runs | How a failed process step or deadline is retried |
| [`dispatcher.pollInterval`](/reference/configuration/runtime/#dispatcherpollinterval) | `"100ms"` | How long the dispatcher waits between passes |
| [`dispatcher.idleInterval`](/reference/configuration/runtime/#dispatcheridleinterval) | `"30s"` | How long an idle one waits for a notification, on an adapter that pushes them |
| [`dispatcher.batchSize`](/reference/configuration/runtime/#dispatcherbatchsize) | `100` | Events read per subscriber per pass |
| [`dispatcher.projectionBatchTime`](/reference/configuration/runtime/#dispatcherprojectionbatchtime) | `"250ms"` | How long a projection batch keeps its transaction open |
| [`dispatcher.backoff`](/reference/configuration/runtime/#dispatcherbackoff) | `"1s"` to `"30s"` | How long a failing subscriber is left alone |
| [`dispatcher.catchUp`](/reference/configuration/runtime/#dispatchercatchup) | `"2s"`, every `"15ms"` | How long read-your-writes waits for a read model |
| [`deadLetters.retention`](/reference/configuration/runtime/#deadlettersretention) | `"30d"` | How long a settled dead letter is kept |
| [`subscriberFailures.retention`](/reference/configuration/runtime/#subscriberfailuresretention) | `"30d"` | How long a past failure of a subscriber is kept |
| [`telemetry.errorText`](/reference/configuration/runtime/#telemetryerrortext) | `"omit"` | Whether logs and spans carry the text of errors |
| [`overrides`](/reference/configuration/runtime/#overrides) | `{}` | Other settings for one aggregate |
| [`overrides.<aggregate>.snapshot`](/reference/configuration/runtime/#overridesaggregatesnapshot) | none | Snapshots of that aggregate's state |

Under `runtime.personalData`:

| Key | Default | What it decides |
|---|---|---|
| [`retention`](/reference/configuration/personal-data/#retention) | none | How long an inactive person is kept |
| [`laws`](/reference/configuration/personal-data/#laws) | every law of the app | The privacy laws a tenant is under |
| [`keyWrapper`](/reference/configuration/personal-data/#keywrapper) | required with personal fields | The master key |
| [`tenantKeys`](/reference/configuration/personal-data/#tenantkeys) | required with `keyWrapper` | Where the tenant's key lives |
| [`formerTenantKeys`](/reference/configuration/personal-data/#formertenantkeys) | none | The stores that key lived in before |
| [`forgetLedger.store`](/reference/configuration/personal-data/#forgetledgerstore) | required with personal data | Where every forgetting is recorded, outside the database |
| [`forgetLedger.reconcileEvery`](/reference/configuration/personal-data/#forgetledgerreconcileevery) | `"5m"` | How often the running app reads the ledger |
| [`forgetLedger.keepFor`](/reference/configuration/personal-data/#forgetledgerkeepfor) | none | How long an entry is kept |
| [`forgetLedger.timeout`](/reference/configuration/personal-data/#forgetledgertimeout) | `"10s"` | How long one call to the ledger may take |
| [`formerForgetLedgers`](/reference/configuration/personal-data/#formerforgetledgers) | none | The ledgers used before |

Beside the configuration, the file may export [`tenants`](#one-configuration-per-tenant). Every
adapter takes a [`location` and a `safeguard`](/personal-data/transfers/).

## `storage`

The adapter that holds the store: `sqlite({...})`, `postgresql({...})` or `cloudflare()`. See
[adapters](/adapters/) for the options of each. Required.

`cloudflare({ binding })` names the Durable Object binding the Worker reaches the store through,
`"STORE"` by default.

## `readModels`

A different adapter for some read models, by read model name. Default `{}`: all of them stay in
`storage`.

```ts
readModels: { orderSummary: postgresql({ url: READ_URL }) },
```

Under a `storage` that declares a [location](/personal-data/transfers/), each must declare one too:
under the same legal regime, or another with the
[safeguard](/personal-data/transfers/#in-another-jurisdiction) that one takes.

## `ports`

The implementation each port uses, by module and port. Default `{}`.

```ts
ports: { order: { notifier: "smtp" } },
```

A port with one implementation may be left out. One with several must be named. The names are typed
from the project. See [ports](/guides/ports/).

## One configuration per tenant

A project that serves several tenants, each its own database, exports a function of the tenant:

```ts
export default defineConfig(({ tenant }) => ({
  storage: postgresql({ url: process.env.DATABASE_URL!, schema: tenant }),
}));
```

- `boot()`, and so every host on it, and the CLI call it with the tenant they serve: the one
  `BOUNDA_TENANT`, `--tenant` or the host names, `default` without any.
- Each tenant needs a database of its own: [one that serves another tenant is
  refused](/personal-data/keys/#a-database-serves-one-tenant).
- `configForTenant({ config, tenant })` does the same for code of your own.
- To keep one tenant's data in another country, return the
  [`location`](/personal-data/transfers/#declaring-it) of its stores from the same function. To put it
  under the privacy laws of its own, return [their list](/personal-data/laws-per-tenant/).

Such a file may also export **`tenants`**: a list of the tenants it serves, or a function that
resolves to one. What goes through every tenant reaches these beside those its stores list:

- [`bounda forget-ledger prune --all-tenants`](/reference/cli/forget-ledger/#bounda-forget-ledger-prune)
  and [`bounda personal-data changes --all-tenants`](/reference/cli/declaration/#bounda-personal-data-changes);
- [`bounda tenant-key rewrap-master`](/reference/cli/tenant-key/#bounda-tenant-key-rewrap-master),
  [`status`](/reference/cli/tenant-key/#bounda-tenant-key-status) and
  [`remove-stale`](/reference/cli/tenant-key/#bounda-tenant-key-remove-stale);
- `forgetTenant` in an app `boot()` creates, which removes the copies of the tenant's key those
  stores hold.

In code, `loadProject` hands it as `tenants()`, and `boot({ config, tenants })` takes it with a
configuration given directly. See [tenants](/personal-data/keys/#tenants).

## Durations

A number of milliseconds, or a number followed by `ms`, `s`, `m`, `h` or `d`: `"250ms"`, `"1.5s"`,
`"7d"`.

A duration read from the environment is a `string`, which the types refuse. Wrap it with
`asDuration(process.env.X ?? "1m")`, which checks it.

## What is checked

The configuration is checked when the app is created. An unknown key, a value of the wrong type or
a duration it cannot read throws one `ConfigurationError` that lists every problem with its path.

## Outside the file

Who makes a request, which tenant it is for and whether it waits for its own writes are the
[host](/guides/serving-requests/)'s to say, so they are arguments of the host:

| Host | Takes |
| --- | --- |
| Your own server | What you call: [`as(id)`, `readYourWrites`, `boot({ tenant })`](/guides/serving-requests/#what-a-host-does) |
| Cloudflare | `createBoundaObject` takes `passesPerAlarm`, `createWorker` takes `tenantOf` and `consistency`, and `connect` takes `consistency` ([the Cloudflare adapter](/adapters/cloudflare/#how-it-runs)) |
| React Router | Its Vite plugin takes `consistency`, `debounceMs` and `tenantApps` ([options](/guides/react-router-hosting/#options)), and its middleware the [`actor`](/guides/react-router/#who-makes-a-request) and the `tenant`, on [Node](/guides/react-router-hosting/#tenants) and on [Cloudflare](/guides/react-router-hosting/#on-cloudflare) |
| Next.js | `createBounda` takes the [`actor`](/guides/nextjs/#who-makes-a-request), the [`tenant`](/guides/nextjs-hosting/#tenants) and `tenantApps` |

In a test, `createTestApp` takes its own `ports` and `config` (see [testing](/guides/testing/)).
