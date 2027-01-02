---
title: Opening an app only to read it
description: Look at an app's status, dead letters and data from beside it, and write nothing in its stores.
---

`bootReader()` opens an app's stores only to be read. It is for what looks at an app and does not run
it, such as an operator's script or a dashboard. Look with the code that is deployed where you can: if
yours is newer, nothing breaks, but some of what you ask may be refused.

```ts
import { bootReader } from "@bounda-dev/core/node";

const reader = await bootReader();
try {
  console.log(await reader.status());
  console.log(await reader.deadLetters.list());
} finally {
  await reader.stop();
}
```

It loads `.env`, the configuration and the registry, and takes the same options, as
[`boot()`](/guides/deployment/#booting) does. `createAppReader`, from `@bounda-dev/core`, is the same
over what you pass to `createApp`.

## Why not `boot()`

A start writes. It migrates Bounda's tables, adds the columns your read models gained, and records the
names of your events and which of their fields are personal. From then on, older code that does not
know those names [is refused](/guides/what-a-start-refuses/) at its next start. Right for a deploy, and
wrong for a look: run with code not deployed yet, it would stop the deployed app from starting.

A reader writes none of it, and the database sees to it too: PostgreSQL and a SQLite file refuse a write
on its connections, and a libSQL server commits nothing they send.

## What it reads

| It has | What it does |
| --- | --- |
| `status()`, `getLag()` | Where the background work stands |
| `deadLetters.list()`, `get()`, `count()` | The [runs that gave up](/guides/dead-letters/). It retries and discards none |
| `subscriberFailures.list()` | What holds each subscriber back |
| `events.read()` | The [global stream](/guides/reading-the-stream/) |
| `exportPersonalData()`, `streamPersonalData()`, `recipientsOf()` | What the app [holds of a person](/personal-data/exporting/), and who received it |
| `exportTenant()` | The [tenant's data](/personal-data/handing-back-a-tenant/), once it is frozen |
| `personalDataChanges()`, `previewPersonalDataChanges()` | What a [declaration](/personal-data/changing-the-declaration/) would change |
| `captureReproduction()`, `captureStoredSamples()` | What a [failing test](/guides/reproducing-a-failure/) and [stored samples](/guides/guarding-the-store/) are made from |
| `as(actor)` | The same, as `actor`, for the [access log](/personal-data/access-log/) |

It has no `commands` and no `queries`. What it reads of a person goes to the access log as when the app
reads it.

## What it refuses

- **A database without Bounda's tables, or with them in an older version than yours.** It creates and
  migrates nothing, so it opens with [`INVALID_CONFIGURATION`](/reference/errors/#invalid_configuration).
  Start the app there first, or use the version of Bounda that is deployed.
- **The rows of a read model whose table does not have the fields your code declares**, or that no
  app created yet. The rest opens. An export of a person, when such a read model holds personal data,
  needs the code that is deployed.
- **Personal data of a copy just restored**, until the app starts on it. The copy may bring back someone
  forgotten since, and only the app forgets them again. Until then those reads fail with
  [`RESTORE_UNRECONCILED`](/reference/errors/#restore_unreconciled), and `status()` answers. The same
  goes for a forgetting that a process stopped halfway.
- **Personal data while the [forget ledger](/personal-data/forget-ledger/) is down**, with
  [`FORGET_LEDGER_UNRECONCILED`](/reference/errors/#forget_ledger_unreconciled): only the ledger says
  whether the database is such a copy. `status()` answers, and says it could not read the ledger.

A reader goes by the tables it found as it opened. One you keep open, as a dashboard does, is opened
again after each deploy.

On Cloudflare only the tenant's object opens its storage, so there is no reader: make these calls from
a [Worker](/reference/cli/shared/#on-cloudflare).
