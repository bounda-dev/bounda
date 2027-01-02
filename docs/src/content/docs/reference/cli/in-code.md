---
title: The same from code
description: The function behind each command, for a script, a job or a Worker.
---

Most commands are a thin layer over a function. Those below come from `@bounda-dev/core`, unless the
table says otherwise.

- `app` is a booted app: `boot()` or `boot({ tenant })`, from `@bounda-dev/core/node`.
- `app.as(actor)` is `--actor`.
- For a command that [only looks](/reference/cli/shared/#commands-that-only-look), the CLI takes
  [`bootReader()`](/guides/opening-to-read/) in place of `boot()`, so it writes nothing. The calls are the same.

`bounda forgotten` has no function. `app.events.read()` reads the events it lists, the
`PersonalDataForgotten` ones.

## Commands on an app

On Cloudflare, `connect(tenantStub({ config, env, tenant }))` gives a Worker the calls the
[Cloudflare table](/reference/cli/shared/#on-cloudflare) names.

| Command | In code |
| --- | --- |
| `bounda status` | `app.status()`, and `app.as(actor).subscriberFailures.list()` for the failures' text |
| `bounda rebuild` | `app.rebuildReadModel(name)`, or `app.as(actor).rebuildReadModel(name)` |
| `bounda dead-letters list` | `app.deadLetters.list({ status, kind, handler, limit })` |
| `bounda dead-letters retry` | `app.deadLetters.retry(id)` |
| `bounda dead-letters discard` | `app.deadLetters.discard(id)` |
| `bounda reproduce` | `(await app.captureReproduction(id)).reproduction`, the content of the `.json` |
| `bounda personal-data export` | `personalDataExportJson(await app.as(actor).streamPersonalData(person))` |
| `bounda personal-data changes` | `app.previewPersonalDataChanges()` |
| `bounda personal-data changes --apply` | `app.as(actor).acceptPersonalDataChanges()` |
| `bounda forget <person>` | `app.as(actor).forget(person, { categories, objection })` |
| `bounda forget --from` | `app.forgetAgain(entries, { actor })` |
| `bounda redact` | `app.as(actor).redact(person, { events })` |
| `bounda restrict` | `app.as(actor).restrict(person, { ground, categories })` |
| `bounda unrestrict` | `app.as(actor).unrestrict(person, { notice, ground, categories })` |
| `bounda recipients` | `(await app.status()).recipients` |
| `bounda recipients <person>` | `app.as(actor).recipientsOf(person)` |
| `bounda freeze-tenant` | `app.as(actor).freezeTenant(tenant)` |
| `bounda unfreeze-tenant` | `app.as(actor).unfreezeTenant(tenant)` |
| `bounda export-tenant` | `tenantExportJsonLines(await app.as(actor).exportTenant(tenant))` |
| `bounda forget-tenant` | `app.as(actor).forgetTenant(tenant, options)` |
| `bounda tenant-key rotate` | `app.as(actor).rotateTenantKey(options)` |
| `bounda tenant-key retire` | `app.as(actor).retireTenantKeys()` |
| `bounda forget-ledger apply` | `app.applyAgain(entries, { actor })` |
| `bounda samples capture` | `serializeStoredSamples(await app.captureStoredSamples({ perVersion }))`, the text of the file |
| `bounda restored` | `app.restored()` |

## Commands that start no app

`project` is what `loadProject`, from `@bounda-dev/core/node`, resolves: `config` and `registry` for the
tenant, `projectConfig`, the configuration as the project exports it, and `tenants()`, what its
`tenants` export names. `env` is `process.env`: without it a master key read from the environment is
not found.

| Command | In code |
| --- | --- |
| `bounda generate` | [`generate({ root })`](#generate) from `@bounda-dev/cli` |
| `bounda rebuild` | `rebuildReadModel({ config, registry, env, tenant, name, logger, actor })` |
| `bounda migrate` | `migrateTables({ config, laws, env, tenant })` |
| `bounda restore` | `storage.restore({ copy })`, on the `storage` that `withEncryptedFiles({ config, registry, env, tenant, work })` hands to `work` |
| `bounda rekey` | `fileEncryption.settle()`, on each adapter `withEncryptedFiles({ config, laws, env, tenant, work })` hands to `work`, when it has one |
| `bounda personal-data inventory` | `personalDataInventory({ registry, config, laws, tenant })` |
| `bounda personal-data changes --all-tenants` | The calls above, on the tenants `listTenants` finds |
| `bounda check-tenant-export` | `readTenantExport(createReadStream(file))` |
| `bounda tenant-key rewrap-master` | `rewrapTenantKeys({ config: projectConfig, laws, env, tenants: await tenants() })` |
| `bounda tenant-key status` | `inspectTenantKeys`, with the same arguments |
| `bounda tenant-key remove-stale` | `removeStaleTenantKeys`, with the same, a `logger`, and the `registry`, so that its records reach `bounda.audit.ts`. `only`, `despiteLostKeys` and `despiteForgetting` are the argument and the flags |
| `bounda forget-ledger prune` | [`pruneTenantForgetLedger({ config, registry, env, tenant, logger, errorText, actor })`](#prune-every-tenants-ledger) |
| `bounda forget-ledger stranded` | `listStrandedForgetLedgerEntries({ config: projectConfig, registry, env, tenant, tenants })` |

The commands log with `createConsoleLogger({ stream: process.stderr })` from `@bounda-dev/core/node`,
which writes every level to the stream it is given.

### The laws a function judges under

Every function that takes a configuration refuses a store kept where the app's privacy laws
[do not allow it](/personal-data/transfers/#what-is-refused), before it writes anything. One that
takes the `registry` reads the laws there. The others take them by name, as `laws`: what
`privacyLawsOf({ registry })` from `@bounda-dev/core` reads in a registry, or, without loading the
registry, what `loadPrivacyLaws` resolves.

```ts
import { migrateTables } from "@bounda-dev/core";
import { loadPrivacyLaws } from "@bounda-dev/core/node";

const laws = await loadPrivacyLaws({ root: process.cwd() });
await migrateTables({ config, laws, env: process.env });
```

`loadPrivacyLaws` imports `bounda.personal-data.ts` and nothing else of the project, so it runs
while a module of the app does not import. It resolves to `["gdpr"]` for a project without that
file, and rejects for a `laws` the app's start refuses, as `privacyLawsOf` throws for a registry
whose declaration exports none. Without `laws` and without a `registry`, a function judges under the
GDPR alone. Given `laws` that name none, a law Bounda does not admit, or one twice, it throws
`ConfigurationError`, whatever the configuration holds.

### `generate`

```ts
import { generate } from "@bounda-dev/cli";

const report = await generate({ root: process.cwd() });
report.written; // absolute paths written this run
report.warnings; // layout and inference warnings, per aggregate or read model
```

It throws `ConventionError` when the layout breaks a convention. `formatConventionError` and
`formatWarnings` format the error and the warnings as the command prints them.

### Prune every tenant's ledger

`--all-tenants` runs `pruneTenantForgetLedger` once per tenant and store.
`listForgetLedgerTenants({ config: projectConfig, laws, env, tenants: await tenants() })` lists the `stores`
that hold entries, each with the tenants it holds. Give each prune the `store` and its `through`, unless
the store's `named` holds the tenant: then the store is the one its configuration names.
