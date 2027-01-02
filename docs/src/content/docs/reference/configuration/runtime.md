---
title: Runtime keys
description: "How long handlers may take, how failures are retried and how the background work paces itself: the keys under runtime."
---

Each key here goes under `runtime` in [`bounda.config.ts`](/reference/configuration/):

```ts
export default defineConfig({
  storage: sqlite({ path: "./data/app.db" }),
  runtime: {
    role: "worker",
    commands: { timeout: "10s" },
    policies: { retry: { strategy: "exponential", maxAttempts: 5, maxDelay: "2m" } },
    overrides: {
      order: { policies: { retry: { strategy: "none" } } },
    },
  },
});
```

The times are [durations](/reference/configuration/#durations). Those of `personalData` have [a page
of their own](/reference/configuration/personal-data/).

The time limits of a handler, `commands.timeout`, `policies.timeout` and `processes.handlerTimeout`, also
decide how long a claim lasts, so how soon another instance runs again what a stopped one left: see
[delivery guarantees](/concepts/delivery-guarantees/#the-inbox-handled-once-by-the-store).

## `role`

What `app.start()` runs in this process. Default `"all"`.

| Role | The dispatcher | The scheduled-command worker |
|---|---|---|
| `"all"`, `"worker"` | runs | runs |
| `"web"` | does not | does not |

See [roles](/guides/deployment/#roles).

## Commands

### `commands.timeout`

How long one run of a command handler may take. Default `"30s"`.

Past it the dispatch rejects with `HANDLER_TIMEOUT`, the handler's `signal` aborts and nothing it
returns is stored. Loading the aggregate and storing its events do not count.

### `commands.concurrencyRetries`

How many times a command runs again when its append finds the stream moved, before a
`ConcurrencyError` reaches the caller. Default `3`.

Each run gets its own `commands.timeout`.

### `commands.idempotencyKeyLifetime`

How long a command dispatched with an `idempotencyKey` is remembered, so a dispatch with the same
key answers the same. Default `"24h"`.

Past it the key is free again, and the scheduled-command worker purges the record. See [idempotent
commands](/guides/idempotent-commands/).

## Policies

### `policies.timeout`

How long one run of a policy handler may take. Default `"30s"`.

Past it the run is abandoned: its `signal` aborts, its commands still running stop, and later ones
are refused with `REACTION_ABANDONED`.

### `policies.retry`

How a failed policy run, or a failed command scheduled with `delay`, is [retried](#retry). Default
exponential: 3 runs, 1 s to 30 s apart.

Under [`overrides`](#overrides), a policy run takes the setting of the aggregate the policy belongs
to, and a scheduled command that of the aggregate it is for.

### `policies.maxChainDepth`

How many hops a chain of reactions may take from the command that started it. Default `25`.

The command after that is refused with `CHAIN_DEPTH_EXCEEDED`. Reaching it usually means that two
policies answer each other.

## Processes

### `processes.timeout`

How long a process stays open before its `at-timeout.ts` runs. Default `"7d"`.

A process can set its own in its `config`, which wins over this key and over an override:

```ts
export const config = ({ events }) => ({ startedBy: [...], timeout: "48h" });
```

### `processes.handlerTimeout`

How long one run of a process handler, for an event or a deadline, may take. Default `"30s"`.

Past it the run is abandoned, as a [policy's](#policiestimeout) is.

### `processes.retry`

How a failed process step or deadline is [retried](#retry). Default exponential: 3 runs, 1 s to
30 s apart, whatever `policies.retry` is set to.

## Dispatcher

### `dispatcher.pollInterval`

How long the dispatcher waits between passes when it polls. Default `"100ms"`.

It also paces the scheduled-command worker, whose pass reads when the next command is due and claims
only once one is.

### `dispatcher.idleInterval`

How long an idle dispatcher waits for a notification before it polls anyway. Default `"30s"`.

It counts only with an adapter that pushes notifications: PostgreSQL's and `memory()`.

### `dispatcher.batchSize`

How many events each subscriber reads per pass. Default `100`. A [rebuild](/guides/rebuilding/)
starts there and reads up to five times as many at once while its batches fit well within
`projectionBatchTime`. In a Durable Object, whose clock may stand still while it works, it may stay
at `batchSize`.

### `dispatcher.projectionBatchTime`

How long a projection batch keeps its transaction open before it commits what it has and leaves the
rest for the next one. Default `"250ms"`. Rebuilds honour it too.

### `dispatcher.backoff`

How long background passes leave a subscriber alone after a failed batch.

| Key | Default | What it does |
|---|---|---|
| `backoff.baseDelay` | `"1s"` | The wait after the first failure, doubled after each one |
| `backoff.maxDelay` | `"30s"` | No wait is longer than this |

A batch that goes through resets it. See [a projection that keeps
failing](/guides/rebuilding/#a-projection-that-keeps-failing).

### `dispatcher.catchUp`

How long `catchUpReadModels({ through })`, and read-your-writes with it, waits for the read models a
command changed.

| Key | Default | What it does |
|---|---|---|
| `catchUp.timeout` | `"2s"` | How long it waits. Past it, it logs a warning and the request reads what is there |
| `catchUp.pollInterval` | `"15ms"` | How often it looks while another process holds them |

## What failed

### `deadLetters.retention`

How long a dead letter is kept once it was retried or discarded. Default `"30d"`
(`DEFAULT_DEAD_LETTER_RETENTION_MS`).

Past it, the scheduled-command worker removes the letter, with its error text and payload. App-wide.

- A `failed` letter is never removed.
- One that names a person whose processing is [restricted](/personal-data/restricting/) stays until
  the restriction is lifted, unless their key is gone, since nothing of theirs is left in it to keep.
- A process instance whose letter was discarded stays given up after the letter is gone.

See [keeping resolved letters](/guides/dead-letters/#keeping-resolved-letters).

### `subscriberFailures.retention`

How long the last failure of a subscriber is kept. Default `"30d"`
(`DEFAULT_SUBSCRIBER_FAILURE_RETENTION_MS`). App-wide.

It counts from when the subscriber got past the failure, or, for a subscriber the app no longer
runs, from its last failure. Past it, the scheduled-command worker removes it with its error text.

- A failure a subscriber is still stuck on stays.
- One whose text is sealed under a person whose processing is
  [restricted](/personal-data/restricting/) stays until the restriction is lifted, unless the person
  was forgotten and the text no longer opens.

See [error text](/reference/observability/#error-text).

### `telemetry.errorText`

Whether the runtime's log lines and spans carry the text of an error. Default `"omit"`.

| Value | What they carry |
|---|---|
| `"omit"` | The error's class and its `code`. An error whose message Bounda writes from names and ids alone, such as `ConcurrencyError` or a dead letter not found, keeps its message |
| `"include"` | The message and the stack of every error, for development |

The message of an error a handler throws may quote personal data it read. Logs and traces keep it in
the clear, where `forget` never reaches.

What wins over this key:

- The environment variable `BOUNDA_ERROR_TEXT`, or `.dev.vars` in development on Cloudflare.
- `bounda --error-text`, which turns it on for one command.

`createTestApp` and the [dev server](/guides/react-router/) of `@bounda-dev/react-router` default to
`"include"`, and `next dev` shows what a request throws whole, whatever it says. See [error
text](/reference/observability/#error-text).

## Per aggregate

### `overrides`

Settings for one aggregate, by aggregate name. Default `{}`.

```ts
overrides: {
  order: { commands: { timeout: "2m" }, snapshot: { every: 100 } },
},
```

Each takes `commands.timeout`, every key of `policies` and `processes` above, and `snapshot`. What an
override leaves out comes from the app's settings.

### `overrides.<aggregate>.snapshot`

Opts the aggregate into [snapshots](/concepts/long-streams/#snapshots) of its state, written in the
background and loaded from instead of the stream's first event. Without it none are taken.

| Key | Default | What it does |
|---|---|---|
| `every` | required | A stream is snapshotted each time its version reaches a multiple of `every` |
| `verify` | `0.01` | The share of the loads from a snapshot, 0 to 1, checked against a fold of the whole stream |
| `version` | `1` | Raise it to retire every snapshot of the aggregate |

- A snapshot that `verify` finds to fold to another state is logged, dropped and not used. An app
  from `createTestApp` checks every load and throws `SnapshotError` instead.
- A snapshot is valid for its `version` and for the `stateFingerprint` the generator computes from
  the modules that shape the state. Raise `version` when the fold changed through something the
  fingerprint cannot see, such as a package or a module behind a path alias.

## Retry

[`policies.retry`](#policiesretry) and [`processes.retry`](#processesretry) take the same shape.
`strategy` is required whenever `retry` is given; the other keys fall back to the defaults.

| Key | Default | What it does |
| --- | --- | --- |
| `strategy` | `"exponential"` | See below |
| `maxAttempts` | `3` | Runs in all, the first one included, before the failure becomes a dead letter |
| `baseDelay` | `"1s"` | The first wait |
| `maxDelay` | `"30s"` | No wait is longer than this |

| `strategy` | The wait before each retry |
| --- | --- |
| `"none"` | None: it gives up on the first failure |
| `"fixed"` | `baseDelay` each time |
| `"linear"` | `baseDelay` times the retry number |
| `"exponential"` | `baseDelay`, doubled with each retry |

### What is never retried

A failure that would come back the same way becomes a dead letter at once. Anything else is retried.

| What failed | Code |
| --- | --- |
| A rejection the run fails with, its command's own or one it let through | `DOMAIN_ERROR`, `FOREIGN_REJECTION` |
| A payload that does not validate | `VALIDATION_FAILED` |
| A missing module | `NOT_FOUND` |
| A broken configuration | `INVALID_CONFIGURATION` |
| A chain that went too deep | `CHAIN_DEPTH_EXCEEDED` |
| Events that do not fit the aggregate | `CREATION_ORDER` |
| An idempotency key used for another command, or whose answer was erased | `IDEMPOTENCY_KEY_CONFLICT`, `IDEMPOTENT_ANSWER_ERASED` |
| Data under a restriction the run gives no basis for | `PROCESSING_RESTRICTED` |

A rejection a reaction gets from its command is an answer, not a failure: the handler goes on. See
[errors](/reference/errors/).

### An example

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
