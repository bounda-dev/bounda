---
title: Configuration
description: Every key of bounda.config.ts, what it does and its default.
sidebar:
  order: 1
---

`bounda.config.ts` exports `defineConfig({...})` from `@bounda-dev/core/config`. `boot()` reads it,
and `createApp` takes the same object; `createTestApp` does not read it. The configuration is
checked when the app is created: an unknown key, a value of the wrong type or a duration it cannot
read throws a `ConfigurationError` that lists every problem with its path.

```ts
import { defineConfig } from "@bounda-dev/core/config";
import { postgresql } from "@bounda-dev/postgresql";

export default defineConfig({
  storage: postgresql({ url: process.env.DATABASE_URL! }),
  ports: { order: { notifier: "smtp" } },
  runtime: { role: "worker", policies: { timeout: "1m" } },
});
```

A project that serves several tenants, each its own database, exports a function of the tenant
instead: `defineConfig(({ tenant }) => ({ storage: postgresql({ url, schema: tenant }) }))`.
`boot()`, the CLI and the React Router host call it with the tenant they serve, `BOUNDA_TENANT` or
`--tenant` naming it, `default` without either; `configForTenant({ config, tenant })` does the same
for code of your own. See [tenants](/guides/personal-data/#tenants). Such a project may also
export `tenants`, a list of the tenants it serves or a function that resolves to one, which
commands that go through every tenant reach beside those its stores list, as
[`bounda forget-ledger prune --all-tenants`](/guides/personal-data/#keeping-the-ledger-short),
[`bounda personal-data changes --all-tenants`](/reference/cli/#bounda-personal-data-changes),
[`bounda tenant-key rewrap-master`](/guides/personal-data/#rotating-the-master-key),
[`status` and `remove-stale`](/guides/personal-data/#moving-a-tenants-key-to-another-store) do, and
so does `forgetTenant` in an app `boot()` creates, which removes the copies of the tenant's key
those stores hold; `loadProject` hands it as `tenants()`, and `boot({ config, tenants })` takes it
with a configuration given directly.

**Durations** are a number of milliseconds or a string: a number followed by `ms`, `s`, `m`, `h`
or `d` (`"250ms"`, `"1.5s"`, `"7d"`). A duration read from the environment is a `string`, which the
types refuse; wrap it with `asDuration(process.env.X ?? "1m")`, which checks it.

## Top level

- **`storage`**, required. The adapter that holds the store: `sqlite({...})`, `postgresql({...})` or
  `cloudflare()`, whose `binding` names the Durable Object binding the Worker reaches it through,
  `"STORE"` by default. See [adapters](/adapters/).
- **`readModels`**, default `{}`. A different adapter for some read models, by read model name: `{
  orderSummary: postgresql({ url: READ_URL }) }`. The rest stay in `storage`. Under a `storage` that
  declares a [location](#data-location), each must declare one under the same legal regime, or
  another with the [safeguard](#stores-in-another-jurisdiction) that one takes.
- **`ports`**, default `{}`. The implementation each port uses, by module and port: `{ order: {
  notifier: "smtp" } }`. A port with one implementation may be left out; one with several must be
  named. The names are typed from the project. See [ports](/guides/project-layout/#ports-portts).
- **`runtime`**. How the app runs.

## Data location

Every adapter takes **`location`**, none by default: where its database keeps the data, such as
`"eu"`. `cloudflare()` takes its
[`jurisdiction`](/adapters/cloudflare/#data-location) instead, and `defineTenantKeyStore` and
`defineForgetLedger` take a `location` as their second argument, and so does `defineKeyWrapper`;
`masterKey` takes it beside `from`.

```ts
const location = "eu";

export default defineConfig({
  storage: postgresql({ url: process.env.DATABASE_URL!, location }),
  readModels: { search: sqlite({ url: process.env.SEARCH_URL!, location }) },
  runtime: {
    personalData: {
      keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY", location }),
      tenantKeys: postgresql({ url: process.env.TENANT_KEYS_URL!, location }),
      forgetLedger: { store: postgresql({ url: process.env.FORGET_LEDGER_URL!, location }) },
    },
  },
});
```

- A location is a country by its ISO 3166-1 alpha-2 code in lower case, such as `"de"`, `"ch"` or
  `"us"`, or an area: `"eu"` (the European Union), `"eea"` (the European Economic Area),
  `"fedramp"` and `"fedramp-high"` (the Durable Object jurisdictions of FedRAMP data centres in the
  United States), and `"global"` (anywhere in the world, as Workers KV keeps what it holds). The
  type is `DataLocation`. The app refuses to start on any other value, `"DE"`, `"EU"` and `"uk"`
  included, rather than guess where it is: a wrong guess would hide a transfer.
- Locations are compared by the legal regime each is under for chapter V of the GDPR, which
  `regimeOf` answers: the European Economic Area for `"eu"`, `"eea"` and the country of every
  member state, including the parts ISO codes apart where the GDPR applies, the Åland Islands
  (`"ax"`) and the outermost regions of France (`"gf"`, `"gp"`, `"mf"`, `"mq"`, `"re"`, `"yt"`); the
  United States for `"us"`, `"fedramp"` and `"fedramp-high"`; each other country its own; and none
  for `"global"`. Keeping data in `"de"` under a `storage` in `"eu"`, or in `"fedramp"` under one in
  `"us"`, is no transfer; in `"ch"` under one in `"eu"` it is. Keeping it in the European Economic
  Area under a `storage` outside it is none either: chapter V asks for nothing there.
- The location `storage` declares is the app's. The app refuses to start, with `ConfigurationError`,
  and [`bounda personal-data inventory`](/reference/cli/#bounda-personal-data-inventory) to draw the
  record, on a read model in `readModels`, `personalData.keyWrapper`, `personalData.tenantKeys` or
  `personalData.forgetLedger.store` that declares none, or one under another regime without the
  [safeguard](#stores-in-another-jurisdiction) it takes: each carries the persons' data, or the key that
  opens it, wherever it is kept, and encryption protects data from a transfer only while its keys
  stay behind. A `storage` in `"global"` is refused too: it places the app's data in no
  jurisdiction to judge the rest against.
- A `storage` that declares none holds nothing else to one, and each store says its own.
- The record of processing states each one's location next to everything kept there, the master
  key's included, and lists every store of personal data, and the key wrapper, that declares none
  as a finding, which makes the command exit `1`.
- Bounda cannot see where a server, a file or a process is, so a location is taken at its word; on
  Cloudflare an object
  checks its own jurisdiction, but not where a Worker's secrets are kept. A local file,
  `memory()` and `masterKey` declare where the host runs, and the app's processes run where its
  storage is.
- `create-bounda` writes `"eu"`. See [transfers out of the
  EEA](/reference/gdpr/#transfers-out-of-the-eea-articles-44-to-49).

### Stores in another jurisdiction

A store may be kept under another legal regime than `storage`'s when chapter V of the GDPR allows
the transfer. Its `location` says what it takes, as a [recipient's](/guides/personal-data/#recipients)
`country` does:

| Where the store is kept | `safeguard` |
|---|---|
| In the European Economic Area | none: it is no transfer out of it |
| In a country an adequacy decision covers whole (`ADEQUATE_COUNTRIES`) | none: the decision allows it (article 45) |
| In a country a decision covers for some recipients alone (`PARTIAL_ADEQUACY`) | [the one that names the decision](#partial-adequacy-decisions), such as `"data-privacy-framework"`, once you verified the provider is one of them, or one of the next row |
| Anywhere else, `"global"` included | `"standard-contractual-clauses"` (article 46(2)(c)), `"binding-corporate-rules"` (47), `"code-of-conduct"` (46(2)(e)) or `"certification"` (46(2)(f)) |

Every adapter, `masterKey`, `defineKeyWrapper`, `defineTenantKeyStore` and `defineForgetLedger` take
**`safeguard`** beside `location`. Here the keys are held in Switzerland, which an adequacy decision
covers whole, a read model is in the United States under standard contractual clauses, and the rest
of the data in the EU:

```ts
export default defineConfig({
  storage: postgresql({ url: process.env.DATABASE_URL!, location: "eu" }),
  readModels: {
    search: postgresql({
      url: process.env.SEARCH_URL!,
      location: "us",
      safeguard: "standard-contractual-clauses",
    }),
  },
  runtime: {
    personalData: {
      keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY", location: "ch" }),
      tenantKeys: postgresql({ url: process.env.TENANT_KEYS_URL!, location: "ch" }),
      forgetLedger: { store: postgresql({ url: process.env.FORGET_LEDGER_URL!, location: "eu" }) },
    },
  },
});
```

- The types take a `safeguard` only beside a `location` that asks for one, and only one that
  location takes. The app refuses to start, with a `ConfigurationError` that says what to write, on
  a store kept under another regime without the safeguard it takes; on a safeguard where none is
  taken, under `storage`'s own regime included; on a safeguard on `storage` itself or under a
  `storage` that declares no location, which leaves nothing to tell a transfer by; and on a
  `derogation`: article 49 allows one for occasional transfers alone, never for data kept somewhere
  as long as the app runs.
- A country an adequacy decision covers whole (Andorra, Argentina, Brazil, the Faroe Islands,
  Guernsey, Israel, the Isle of Man, Jersey, New Zealand, Switzerland, the United Kingdom and
  Uruguay, as of December 2026) takes no `safeguard`: nothing about the provider has to be verified
  for the decision to cover it, so the location alone says it, and the record and the exports give
  the transfer's `safeguard` as `adequacy`. Three of them still [leave something
  out](#what-a-decision-for-a-whole-country-leaves-out). The decisions for Canada, Japan, the
  Republic of Korea and the United States cover some recipients alone, as [partial adequacy
  decisions](#partial-adequacy-decisions) says.
- Bounda checks both lists against
  [the Commission's own](https://commission.europa.eu/law/law-topic/data-protection/international-dimension-data-protection/adequacy-decisions_en)
  every week, and a new decision or a revocation reaches them in the next release. With a decision
  that covers a whole country, the safeguard an app declares there is one the transfer no longer
  needs: the app no longer type-checks nor starts until you remove it. With one revoked, the app no
  longer type-checks where the country is a [recipient](/guides/personal-data/#recipients)'s, nor
  starts, until it declares the safeguard the transfer rests on from then on.
- Bounda also checks every week, on EUR-Lex, that each decision of the lists is still in force:
  a decision repealed, annulled or expired, even before the Commission's page says so, and an act
  in force that reads as a decision Bounda does not know (a new one, a renewal, an amendment) fail
  the check, and a decision whose validity ends within six months warns of it.
- The record of processing names each transfer, the legal regime it goes to, what it rests on and
  its article, next to everything kept there, as article 30(1)(e) asks, and each person's
  [export](/guides/personal-data/#exporting-a-persons-data) lists it in `stores`, as article
  15(2) asks, each with its `location` and, in `laws.gdpr.transfer`, its `safeguard`, `article`,
  `regime` and `partialAdequacy`, the regime `regimeOf` names: a store in `"fedramp"` is under `"US"`. A store in a country an adequacy
  decision covers whole is listed too, though it declares nothing: it is a transfer, which the
  decision allows.
- The safeguard itself, the clauses signed and the transfer impact assessment are yours: Bounda
  states what you declare. On Cloudflare, the keeper takes a
  [`jurisdiction`](/adapters/cloudflare/#data-location) of its own.

### Partial adequacy decisions

Four adequacy decisions cover some recipients in their country alone, and `PARTIAL_ADEQUACY` carries
each as data: the `safeguard` that names it, the `decision`, its `celex` number on EUR-Lex, whom it
`covers`, and the `condition` the recipient, or the provider that keeps a store, must meet.

| Country | `safeguard` | Decision | Covers | Leaves out |
|---|---|---|---|---|
| Canada (`"ca"`) | `"pipeda"` | Commission Decision 2002/2/EC | recipients subject to the Personal Information Protection and Electronic Documents Act, PIPEDA (article 1) | whoever is not subject to it for the data: it applies to private-sector organisations for what they handle in the course of commercial activities (recital 5) |
| Japan (`"jp"`) | `"appi"` | Commission Implementing Decision (EU) 2019/419 | business operators subject to the Act on the Protection of Personal Information, APPI (article 1(1)) | government bodies, central and local (recital 32); and press organisations, professional writers, universities and other academic bodies, religious bodies and political bodies, when any part of the purpose is, respectively, the press, writing for it, academic study, religious or political activity (article 1(2)). What such a body processes for another purpose, such as its payroll, is covered (recital 37) |
| Republic of Korea (`"kr"`) | `"pipa"` | Commission Implementing Decision (EU) 2022/254 | entities subject to the Personal Information Protection Act, PIPA (article 1(1)) | religious organisations for missionary activities, political parties for the nomination of candidates, and, for personal credit information, the entities the Financial Services Commission oversees (article 1(2)) |
| United States (`"us"`, `"fedramp"`, `"fedramp-high"`) | `"data-privacy-framework"` | Commission Implementing Decision (EU) 2023/1795 | organisations on the Data Privacy Framework List (article 1) | every organisation off the list; human resources data, unless the organisation's certification covers it (annex I); and journalistic material, always (recital 10) |

A store kept there, or a [recipient](/guides/personal-data/#recipients) there, rests on the decision
when its `safeguard` names it, which says you verified the condition:

```ts
export default defineConfig({
  storage: postgresql({ url: process.env.DATABASE_URL!, location: "eu" }),
  readModels: {
    search: postgresql({
      url: process.env.SEARCH_URL!,
      location: "us",
      safeguard: "data-privacy-framework",
    }),
  },
});
```

- Article 45(1) lets a decision cover "one or more specified sectors" of a country, and these four
  cover recipients, not the country. Outside that scope there is no adequacy decision for the
  transfer, which article 44 then allows only on an appropriate safeguard of article 46, such as
  standard contractual clauses, with the transfer impact assessment they come with. Whether the
  provider is in scope is a fact Bounda cannot see, so the types and the app ask you to state it,
  under articles 5(2) and 24, rather than read it into a country name.
- The types take each of these safeguards only in its own country. The app refuses to start, with a
  `ConfigurationError` that names the decision and its condition, on a store or a recipient there
  that declares none, or another country's.
- Bounda does not look the provider up: being in scope, and staying in it (a Data Privacy Framework
  certification is renewed every year, recital 9), is yours to verify while the transfer lasts.
  The record of processing names, next to the transfer, the decision and what to verify, so a
  review of the record asks it again; each person's export and a tenant's export give
  `partialAdequacy`, the decision as `PARTIAL_ADEQUACY` has it, on every such transfer, and `null`
  on any other.
- The Commission's list does not always say that a decision is partial: it qualifies Canada and the
  United States, and not Japan nor the Republic of Korea. The weekly check fails when the words it
  writes after a name change.

### What a decision for a whole country leaves out

Three decisions of `ADEQUATE_COUNTRIES` do not cover everything in their country. Bounda asks for
no safeguard there, since what they leave out is a kind of recipient or of transfer an app seldom
has, so check it if yours is one of these, and do not send the data on the decision if it is:

| Country | What its decision does not cover |
|---|---|
| Faroe Islands (`"fo"`) | the authorities of the Kingdom of Denmark there, such as the High Commissioner, the court, the police, the prison service and the Chief Medical Officer, which are not subject to the Faroese act (Commission Decision 2010/146/EU, article 1 and recital 6) |
| Brazil (`"br"`) | whoever is not subject to the General Data Protection Law, LGPD (Commission Implementing Decision (EU) 2026/179, article 1), which applies only in part to processing done exclusively for public safety, national defence, State security or criminal investigation, for academic research, or for journalism or art (recitals 30 to 35) |
| Israel (`"il"`) | a transfer that is not automated, when what follows in Israel is not automated either (Commission Decision 2011/61/EU, article 1(1) and recital 12) |

## `runtime`

- **`role`**, default `"all"`. What `app.start()` runs in this process: `"all"` and `"worker"` run
  the dispatcher and the scheduled-command worker, `"web"` runs neither. See
  [roles](/guides/deployment/#roles).

### Commands

- **`commands.timeout`**, default `"30s"`. How long one run of a command handler may take. Past it
  the dispatch rejects with `HANDLER_TIMEOUT`, the handler's `signal` aborts and nothing it returns
  is stored. Loading the aggregate and storing its events do not count.
- **`commands.concurrencyRetries`**, default `3`. How many times a command runs again when its
  append finds the stream moved, before a `ConcurrencyError` reaches the caller. Each run gets its
  own `timeout`.
- **`commands.idempotencyKeyLifetime`**, default `"24h"`. How long a command dispatched with an
  `idempotencyKey` is remembered, so a dispatch with the same key answers the same. Past it the
  key is free again, and the scheduled-command worker purges the record. See
  [idempotent commands](/guides/idempotent-commands/).

### Policies

- **`policies.timeout`**, default `"30s"`. How long one run of a policy handler may take. Past it
  the run is abandoned: its commands still running stop, later ones are refused with
  `REACTION_ABANDONED`, and its `signal` aborts.
- **`policies.retry`**, default exponential, 3 attempts, 1 s to 30 s. How a failed policy run, or
  a failed command scheduled with `delay`, is retried. Under `overrides`, a policy run takes the
  setting of the aggregate the policy belongs to, and a scheduled command that of the aggregate it
  is for. See [retry](#retry).
- **`policies.maxChainDepth`**, default `25`. How many hops a chain of reactions may take from the
  command that started it before a command is refused with `CHAIN_DEPTH_EXCEEDED`. Reaching it
  usually means two policies answer each other.

### Processes

- **`processes.timeout`**, default `"7d"`. How long a process stays open before `at-timeout.ts`
  runs, for a process whose `config` declares no `timeout`.
- **`processes.handlerTimeout`**, default `"30s"`. How long one run of a process handler, for an
  event or a deadline, may take. Past it the run is abandoned, as a policy's is.
- **`processes.retry`**, default the same as `policies.retry`'s, not what `policies.retry` is set
  to. How a failed process step or deadline is retried.

Each time limit also decides how long a claim lasts, so how soon another instance runs again what
a stopped one left: see [delivery guarantees](/concepts/delivery-guarantees/#the-inbox-handled-once-by-the-store).

### Dispatcher

- **`dispatcher.pollInterval`**, default `"100ms"`. How long the dispatcher waits between passes
  when it polls, and the pace of the scheduled-command worker, whose pass reads when the next
  command is due and claims only once one is.
- **`dispatcher.idleInterval`**, default `"30s"`. With an adapter that pushes notifications
  (PostgreSQL), how long an idle dispatcher waits for one before polling anyway. Ignored without
  notifications.
- **`dispatcher.batchSize`**, default `100`. Events read per subscriber per pass.
- **`dispatcher.projectionBatchTime`**, default `"250ms"`. How long a projection batch keeps its
  transaction open before it commits what it has and leaves the rest for the next one. Rebuilds
  honour it.
- **`dispatcher.backoff.baseDelay`, `.maxDelay`**, default `"1s"`, `"30s"`. How long background
  passes leave a subscriber alone after a failed batch: `baseDelay` after the first failure,
  doubling up to `maxDelay`. A batch that goes through resets it. See
  [a projection that keeps failing](/guides/deployment/#a-projection-that-keeps-failing).
- **`dispatcher.catchUp.timeout`, `.pollInterval`**, default `"2s"`, `"15ms"`. How long
  `catchUpReadModels({ through })`, and read-your-writes with it, waits for the read models a
  command changed, and how often it looks while another process holds them. Past `timeout` it logs a
  warning and the request reads what is there.

### Personal data

- **`personalData.retention`**, none by default. How long, a duration or whole calendar months or
  years such as `"6y"`, a person may go without an event of the
  app's aggregates naming them before the runtime forgets them, as `forget` does, with `reason:
  "retention"`, every category but those an [erasure exemption](/guides/personal-data/#categories) keeps: the retention of the default
  category. Each category `bounda.personal-data.ts` declares has its own retention besides, see
  [categories](/guides/personal-data/#categories). Without either, nobody is forgotten for
  inactivity and nothing is recorded for it. A
  person with any restriction is left alone until it is lifted; one active again after
  being forgotten starts a new clock. Turning it on over a history, or shortening it, destroys
  nothing until you [accept it](/guides/personal-data/#changing-the-declaration): whoever was already
  inactive for that long is forgotten in the first passes after that. It is app-wide and has no override per aggregate: a person's
  events span aggregates, so their inactivity is one clock, not one per aggregate. See
  [retention](/guides/personal-data/#retention).
- **`personalData.keyWrapper`**, required when the registry marks a field `personal`, except over
  `memory()`. Wraps the tenant's key, which wraps every person's key and the database's in turn, so
  no copy opens a personal field without the master key: `masterKey({ from: "BOUNDA_MASTER_KEY",
  previous: [...] })` names the environment variables that hold the current master key and the
  ones used before, 32 random bytes in base64 each (`openssl rand -base64 32`), read from the
  host's environment when the app starts; a variable missing or malformed fails the start with
  `ConfigurationError`. A KMS or a vault is given through `defineKeyWrapper`. Both take a
  [`location`](#data-location), where the host or the KMS keeps the master key, which a `storage`
  that declares one requires to be the same. Versions of the
  tenant's key wrapped under a previous master key are rewrapped by the worker in the background.
  `memory()` brings a master key of its own, gone with the process. See
  [where the keys live](/guides/personal-data/#where-the-keys-live).
- **`personalData.tenantKeys`**, required with `keyWrapper`, except over `memory()`. Where the
  tenant's key lives, apart from the storage's database: an adapter pointed at another database,
  such as `sqlite({ path: "./keys/tenant-keys.db" })` or `postgresql({ url: TENANT_KEYS_URL })`, a
  store from `defineTenantKeyStore`, or on Cloudflare `durableObjectTenantKeys({ storage })`, in the
  app's jurisdiction, or `kvTenantKeys({ binding })`, for an app that names none. An adapter that
  points at the storage's own database fails the start, and so, under a `storage` that declares a
  [location](#data-location), does a store that declares none, or another without a
  [safeguard](#stores-in-another-jurisdiction): `defineTenantKeyStore(create, { location,
  safeguard })` declares one's. `forgetTenant` destroys the key
  there, and the copies a move left in stores the configuration no longer names (see
  [moving a tenant's key](/guides/personal-data/#moving-a-tenants-key-to-another-store)). See
  [the tenant key store](/guides/personal-data/#the-tenant-key-store).
- **`personalData.formerTenantKeys`**, none by default. The tenant key stores a tenant's key was
  kept in before `tenantKeys`, which hold a copy of its record until it is removed. An app opens
  them when it starts only while `tenantKeys` holds no record of its tenant, and moves its record
  from there into `tenantKeys`, refusing to start rather than make a key anew while one cannot be
  read; `forgetTenant`, `removeKeyCopies()`, `bounda tenant-key status`, `remove-stale` and
  `rewrap-master` read each, and on Cloudflare `createWorker`'s `scheduled`. No
  location is checked, since a store named to be emptied must open wherever it is; the record of
  processing lists each. See
  [moving a tenant's key](/guides/personal-data/#moving-a-tenants-key-to-another-store).
- **`personalData.forgetLedger`**, required when the app declares personal data, except over
  `memory()`: when the registry marks a field `personal()` or `person()`, in an event's or a
  command's payload, a process's state or a read model, a read model projects bounda's
  `PersonalDataForgotten`, or `bounda.personal-data.ts` declares a category. Where every forgetting, restriction, redaction and disclosure is recorded outside the
  database, before it commits, by person's id, event id, time, reason and the fingerprints of the
  keys it destroys, and how the app reconciles with it, since a restored backup would otherwise
  bring back everyone forgotten after it was taken. Such an app without it does not start, with a
  `ConfigurationError` that names what declares personal data and what to set; so does one that
  names `formerForgetLedgers` alone. With the generated `.bounda/register.d.ts`, `defineConfig`
  makes it a type error too, unless `storage` brings one. `memory()`, and SQLite in memory
  (`sqlite({ memory: true })`), bring a ledger of their own, in memory, as nothing they keep
  outlives the process, and so does a test app over any adapter (see
  [testing](/guides/testing/)); a `forgetLedger` configured wins over either. An app that declares
  no personal data needs none. Nothing is forgotten, restricted, redacted or disclosed that the
  ledger has not taken: the call fails with [`FORGET_LEDGER_UNAVAILABLE`](/reference/errors/#codes)
  and changes nothing, so trying again is safe. The start waits for the reconciliation however
  long it takes, and a ledger it cannot read fails it with
  [`FORGET_LEDGER_UNRECONCILED`](/reference/errors/#codes). Commands that touch no personal data
  never call it, and `bounda forgotten`, which reads the event store without starting the app,
  does not need it. See [backups](/guides/personal-data/#backups). It holds:
  - **`store`**, required. The ledger: an adapter pointed at another database than `storage`, such
    as `sqlite({ path: "./ledger/forget-ledger.db" })` or `postgresql({ url })`, which creates its
    `bounda_forget_ledger` table there on first use, with `bounda_forget_ledger_marks` for the mark
    that tells a [restore](/guides/personal-data/#restores) made while the app was stopped,
    `bounda_forget_ledger_fence` for each tenant's [fence](/guides/personal-data/#freezing-a-tenant)
    and `bounda_forget_ledger_landing` for where it took each tenant's last write;
    `durableObjectForgetLedger({ storage })` from `@bounda-dev/cloudflare` on Cloudflare; or a
    ledger of your own through `defineForgetLedger`, in a store that shows every write it took to
    the next read, with `readLanded` (one that still sets `visibilityDelayMs`, or lacks
    `readLanded`, fails the start, see [bringing your own](/guides/personal-data/#the-forget-ledger)),
    whose `location` option declares where it keeps its entries, as the record of processing states
    it and a `storage` that declares a [location](#data-location) requires.
    The runtime also copies every `PersonalDataForgotten` to it again from the stream in the
    background, which marks each intention committed. An adapter pointing at
    the storage's own database fails the start.
  - **`reconcileEvery`**, `5m` by default (`DEFAULT_FORGET_LEDGER_RECONCILE_EVERY_MS` in
    `@bounda-dev/core/config`). The app reads the ledger when it starts and, while it runs, again
    this often, one instance a round, and commits again, under its own id, time and reason, each
    forgetting the database does not hold whose person still holds a key it names: one a restored
    backup rolled back, or one whose commit never happened; a restore the instances find
    reconciles at once. A Durable Object only runs a round on the passes it wakes for anyway; it
    reconciles on every start.
  - **`keepFor`**, none by default. How long an entry is kept after the forgetting; set it longer
    than the oldest backup you can restore. The instance that runs a periodic round prunes the
    older entries after it, so a SQL ledger is pruned only while an app of the tenant runs; the
    keeper prunes its own on its alarm. Without it entries are kept until their
    tenant is [forgotten](/guides/personal-data/#forgetting-a-tenant) and every recipient of its
    data told, which clears a tenant's entries whatever `keepFor` says.
  - **`timeout`**, `10s` by default (`DEFAULT_FORGET_LEDGER_TIMEOUT_MS` in
    `@bounda-dev/core/config`). How long each call to the ledger may take before it is given up
    with [`FORGET_LEDGER_TIMEOUT`](/reference/errors/#codes). It bounds each call alone: the start
    waits for the reconciliation as a whole however long it takes.
- **`personalData.formerForgetLedgers`**, none by default. The forget ledgers a tenant's entries
  were kept in before `forgetLedger.store`, as a move to another store leaves them, which hold
  those entries until they are pruned or the tenant is forgotten: nothing else names them. The
  app's reconciliation reads each after the ledger in force, at the start, at its periodic pass
  and wherever it finds a restore, from the cursor the database keeps of that store, and applies
  what the database lacks, as it does for the ledger in force; it opens each when it first reads
  it, and one that cannot be opened fails the reconciliation, held and tried again, and the start;
  one the configuration cannot open or reach as it stands, such as one that sets
  `visibilityDelayMs` or lacks `readLanded`, fails the start with `ConfigurationError`, as such a
  ledger in force does.
  After its periodic reconciliation the app prunes each that prunes past `forgetLedger.keepFor`.
  An app that declares no personal data may name them without `forgetLedger`: the reconciliation
  reads them alone, and keeps them until the tenant is forgotten; one that declares personal data
  is refused without `forgetLedger`, as with no ledger at all. A store another tenant's configuration names is
  read by no reconciliation of this tenant until its own configuration names it here.
  `bounda forget-ledger prune --all-tenants` prunes each, past the `keepFor` of each
  tenant it holds; `bounda forget-ledger stranded` reads each for the entries no app applies, those
  from before where the reconciliation reads it, for `bounda forget-ledger apply`; `forgetTenant` records again the disclosures each
  holds that the database lost, and clears the tenant's entries in each once every recipient is
  told. No location is checked, since a store named to be emptied must open wherever it is; the
  record of processing lists each. One that is the ledger in force, the same definition or an
  adapter of the same kind and options, or an adapter pointed at the storage's own database, fails
  the configuration with `ConfigurationError`; two definitions of one store that tell it apart only
  by `storeId`, as two `durableObjectForgetLedger({ storage })` with one binding do, are read once when a walk
  opens them. See [moving the ledger](/guides/personal-data/#moving-the-ledger).

### Dead letters

- **`deadLetters.retention`**, `30d` by default (`DEFAULT_DEAD_LETTER_RETENTION_MS` in
  `@bounda-dev/core/config`). How long a dead letter is kept once it was retried or discarded.
  Past it, the scheduled-command worker removes it, its error text and payload with it; a `failed`
  letter is never removed. A letter that names a person whose processing is
  [restricted](/guides/personal-data/#restricting-processing) stays until the restriction is
  lifted, unless what it holds of them no longer opens, their key gone, since nothing of theirs is
  left in it to keep. A process instance whose letter was discarded stays given up after the letter
  is gone. It is app-wide. See
  [keeping resolved letters](/guides/dead-letters/#keeping-resolved-letters).

### Subscriber failures

- **`subscriberFailures.retention`**, `30d` by default (`DEFAULT_SUBSCRIBER_FAILURE_RETENTION_MS`
  in `@bounda-dev/core/config`). How long the last failure of a subscriber is kept once the
  subscriber got past it, or, for a subscriber the app no longer runs, once it last failed on it.
  Past it, the scheduled-command worker removes it, its error text with it; a failure a subscriber
  is still stuck on stays. A failure whose text is sealed under a person whose processing is
  [restricted](/guides/personal-data/#restricting-processing) stays until the restriction is
  lifted, unless the text no longer opens, its person forgotten, since nothing of theirs is left
  in it to keep. It is app-wide. See [error text](/reference/observability/#error-text).

### Telemetry

- **`telemetry.errorText`**, `"omit"` by default. Whether the runtime's log lines and spans carry
  the text of an error. With `"omit"` they carry its class and its `code` alone: the message of an
  error a handler throws may quote personal data it read, and logs and traces keep it in the clear,
  where `forget` never reaches. Errors whose message Bounda writes from names and ids alone, such
  as `ConcurrencyError` or a dead letter not found, keep it. `"include"` adds the message and the
  stack of every error, for development; `createTestApp` and the dev server of
  `@bounda-dev/react-router` default to it, and `bounda --error-text` turns it on for one command.
  The environment variable `BOUNDA_ERROR_TEXT` overrides it, as `.dev.vars` does in development on
  Cloudflare. See [error text](/reference/observability/#error-text).

### Per aggregate

- **`overrides`**, default `{}`. Settings for one aggregate, by aggregate name: `commands.timeout`,
  `policies` and `processes` with the keys above, and `snapshot`. What an override leaves out comes
  from the app's settings.
- **`overrides.<aggregate>.snapshot`**, none by default. Opts the aggregate into
  [snapshots](/concepts/long-streams/#snapshots) of its state, written in the background and loaded
  from instead of the stream's first event:
  - **`every`**, required. A stream is snapshotted each time its version reaches a multiple of
    `every`.
  - **`verify`**, default `0.01`. The share of the loads from a snapshot, 0 to 1, checked against a
    fold of the whole stream. A snapshot that folds to another state is logged, dropped and not
    used. An app from `createTestApp` checks every load and throws `SnapshotError` instead.
  - **`version`**, default `1`. Part of what a snapshot is valid for, next to the
    `stateFingerprint` the generator computes from the modules that shape the state. Raise it to
    retire every snapshot of the aggregate when the fold changed through something the fingerprint
    cannot see, such as a package or a module behind a path alias.

A process can set its own lifetime in its `config`,
`({ events }) => ({ startedBy: [...], timeout: "48h" })`, which wins over `processes.timeout` and
over an override.

## `retry`

`policies.retry` and `processes.retry` take the same shape. `strategy` is required whenever
`retry` is given; the other keys fall back to the defaults.

| Key | Default | What it does |
| --- | --- | --- |
| `strategy` | `"exponential"` | `"none"` gives up on the first failure; `"fixed"` waits `baseDelay` each time; `"linear"` waits `baseDelay` times the retry number; `"exponential"` doubles `baseDelay` with each retry. |
| `maxAttempts` | `3` | Runs in all, the first one included, before the failure becomes a dead letter. |
| `baseDelay` | `"1s"` | The first wait. |
| `maxDelay` | `"30s"` | No wait is longer than this. |

Only failures that may pass are retried. A rejection is an answer, not a failure; a payload that
does not validate, a missing module, a broken configuration, a chain that went too deep or events
that do not fit the aggregate (`VALIDATION_FAILED`, `NOT_FOUND`, `INVALID_CONFIGURATION`,
`CHAIN_DEPTH_EXCEEDED`, `CREATION_ORDER`) become a dead letter at once, since they would fail the
same way again. See [errors](/reference/errors/).

```ts
runtime: {
  policies: { retry: { strategy: "exponential", maxAttempts: 5, maxDelay: "2m" } },
  overrides: {
    // a policy whose command can never succeed on a second try; the commands scheduled for
    // `order` are not retried either
    order: { policies: { retry: { strategy: "none" } } },
  },
},
```

## Outside `bounda.config.ts`

- **React Router**: the `bounda()` Vite plugin takes `consistency`, `debounceMs` and
  `tenantApps`; see [its options](/guides/react-router/#options). `boundaMiddleware()` in
  `app/root.tsx` takes the `actor` and the `tenant` of each request; see
  [who makes a request](/guides/react-router/#who-makes-a-request) and
  [tenants](/guides/react-router/#tenants).
- **Cloudflare**: `createBoundaObject` takes `passesPerAlarm`, `createWorker` takes `tenantOf`
  and `consistency`, and `connect` takes `consistency`; see
  [the Cloudflare adapter](/adapters/cloudflare/#how-it-runs). With React Router, the
  middleware's `tenant` names it; see [on Cloudflare](/guides/react-router/#on-cloudflare).
- **Tests**: `createTestApp` takes its own `ports` and `config`; see [testing](/guides/testing/).
