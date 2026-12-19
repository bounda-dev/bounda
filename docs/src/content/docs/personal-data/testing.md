---
title: Testing that nothing is left
description: Assert in a test that no table, log or trace still holds a value of someone you forgot.
---

A test app needs no master key, tenant key store nor forget ledger: without them, `createTestApp`
keeps keys and a ledger of its own in memory for each adapter it is given, the same for every test
app over that adapter, so one opens what another sealed and reconciles with what another recorded.
A `forgetLedger` the test configures is used instead. Tests that open one database through adapters of their own, as two
instances of the app would, pass the same `createTestKeys()` to each:

```ts
import { createTestApp, createTestKeys } from "@bounda-dev/core/testing";

const runtime = { personalData: createTestKeys() };
const first = await createTestApp({ registry, adapter: postgresql({ url }), config: { runtime } });
const second = await createTestApp({ registry, adapter: postgresql({ url }), config: { runtime } });
```

`createTestApp` forgets like any app, and `expectForgotten` checks that nothing of the person is
left readable:

```ts
import { createTestApp, expectForgotten } from "@bounda-dev/core/testing";

const { app } = await createTestApp({ registry });
await app.commands.registerCustomer({ customerId: "c-1", email: "ana@example.com", plan: "pro" });
await app.forget("c-1");
await app.runUntilIdle();
expect(await app.queries.getCustomer({ customerId: "c-1" })).toMatchObject({ email: null });
await expectForgotten(app, "c-1");
```

It looks for every value the person had: each value of a field marked `personal()` that the test
app sealed under a key they no longer hold, in an event, a process's state, a command it stored or
a dead letter, a cancelled command's included, and each value a read model kept in a field marked
`.personal()` for them before its category was forgotten. It searches every place the runtime keeps
something, read as stored, never through the APIs that open fields: every table of the storage
and of each read model's adapter, unmarked columns and JSON documents included, so a projection
that copied the email into a column it did not mark is found; the forget ledger; every entry
the app logged through the test app's `logger`; and every span it started, its attributes, status,
exceptions and events. A test app logs the text of errors so a failing
test says what failed, which an app outside a test does not do by default (see
[`runtime.telemetry.errorText`](/reference/observability/#error-text)): that text, in logs and
spans, is searched only when the test's `config` sets `errorText` itself. A person given a key again after the forgetting
keeps what they gave since: only what was sealed under the keys they lost is looked for.

When it finds a value, it rejects with `NotForgottenError`, whose message lists each place and
says what to do about each kind:

```
Person "c-1" was not forgotten everywhere: 1 place still holds a value of theirs in the clear.
  - "ana@example.com" in bounda_rm_customer_directory, customer_id=c-1, greeting
What to do:
  - A read model kept the value: mark the field .personal(), which seals it under the person's key; for a field kept in the clear with .personal({ clear: true }), project PersonalDataForgotten and delete the row or clear the field.
```

`error.found` holds the same as data: `{ value, store, row, field }` for each. It is a plain
`async` function, so it works under any test runner.

A value is matched whatever its case, inside any longer text: an error message, a log line, a
JSON column. One shorter than `MIN_SUBSTRING_LENGTH` characters is matched only as a whole word,
since `Ana` turns up inside `Banana`; key material and ciphertext are compared whole, never
searched inside, since a short value turns up in random text by chance. Numbers count as their
digits, booleans and `null` not at all, and a value equal to the person's id is never looked for,
since ids stay by design. Give test data values that appear nowhere else, as `ana@example.com`
does.

The options say what else to look for and where:

```ts
await expectForgotten(app, "c-1", {
  values: ["Ana G.", "+34 600 123 456"],
  places: { mailer: mailer.sent },
});
```

- `values`: what a handler or a projection derived from the person's fields, a lowercased
  email or a formatted phone number, which no seal holds.
- `before`: the person's [export](/personal-data/exporting/), taken before they were forgotten;
  every value it opened is looked for.
- `places`: anything else, under the name the report gives it: what a test double of a port was
  sent, so a test proves the [recipient's handler](/personal-data/recipients/) erased it there too.
- `categories`: the [categories](/personal-data/categories/) to check alone, after
  `forget(personId, { categories })`: what was sealed or kept of the person in them, and the
  fields of `before` in them, are looked for, and the person must hold no key in force of them.

Without `categories` it looks for what was sealed under every key the person no longer holds, so a
category an exemption kept past the forgetting, whose key they still hold, is left out: that
data stays lawfully, and its values may turn up anywhere it was kept. It refuses to pass for want
of something to look for: a person who still holds their keys, or one with no value to look for
and no `values`, rejects with an `Error` saying so, and so does one who still holds a key in force
of a category `categories` names.

Each app records the spans it starts for its own witness, beside the tracer provider registered
globally, which still receives every one, and without needing one: tests running in parallel see
none of each other's spans, and a provider the test registers, an SDK's included, is left as it is.

`expectRedacted` checks a [rectification](/personal-data/correcting/): once fields of a person are
redacted, that what they held can be read nowhere.

```ts
import { createTestApp, expectRedacted } from "@bounda-dev/core/testing";

const [registered] = (await app.exportPersonalData("c-1")).events;
await app.redact("c-1", { events: [{ ...registered, fields: ["email"] }] });
await app.commands.correctEmail({ customerId: "c-1", email: "ana@new.example" });
await app.runUntilIdle();
await expectRedacted(app, "c-1");
```

It looks for every value the app's redactions of the person made unreadable, as each read
before, and the `values` the test adds, where `expectForgotten` looks, every table as stored, the
forget ledger, the logs and the spans, with the same rules and options for `values` and
`places`; and since the person still holds their keys, it also opens
every value stored sealed that a key still held opens, so the old value copied into another event,
a process's state, a command or a read model and left unredacted is found too. It rejects with
`NotRedactedError`, whose `found` holds `{ value, store, row, field }` for each, a sealed one's
field named with `(sealed)`, and whose message says what to do; and with an `Error` when it has
nothing to look for. Given an adapter instead of the app it searches that adapter's tables as
stored, for `values` alone. Either way it rejects while the worker has not settled a redaction of
the person, a `found` of `store` `"readModel"` naming the event types it reached: until then a read
model that projects one may hold a copy derived from the old value, a hash or a value reformatted,
that no search finds.

`expectRestricted` checks the other right a person may exercise, the restriction of their
processing: once they are restricted, that what the app hands out holds nothing the restriction
covers.

```ts
import { createTestApp, expectRestricted } from "@bounda-dev/core/testing";

await app.restrict("c-1", { ground: "accuracy-contested" });
await app.catchUpReadModels();
await expectRestricted(app, "c-1", {
  places: {
    "pro customers": await app.queries.customersOnPlan({ plan: "pro" }),
    "mailer": mailer.sent,
  },
});
```

It exports the person, and looks for the value of every field the export marks `restricted`, and
for the `values` the test adds, in the `places` the test passes, the results of its queries or
what a test double of a port was sent, and in the app's dead letters and subscriber failures as
`list` gives them. A value is matched as `expectForgotten` matches one. When it finds one, it
rejects with `NotRestrictedError`, whose `found` holds `{ value, place, field }` for each and whose
message says what to do. A person with no restriction, or none of whose values a restriction
covers, rejects with an `Error` saying so.

`expectTenantForgotten` checks a [tenant's forgetting](/personal-data/forgetting-a-tenant/): that the app refuses
every call, that its database holds no key, no snapshot and no remembered answer, no subscriber
failure or dead letter but those of the notices of the forgetting, that the tenant key store holds
no version of its key, that the forget ledger holds no entry and no mark of the tenant once every
recipient was told, which `app.runUntilIdle()` gets to, and that no value of any of its persons
turns up in the clear wherever `expectForgotten` searches:

```ts
import { createTestApp, expectTenantForgotten } from "@bounda-dev/core/testing";

const { app } = await createTestApp({ registry, tenant: "acme" });
await app.commands.registerCustomer({ customerId: "c-1", email: "ana@example.com", plan: "pro" });
await app.runUntilIdle();
await app.forgetTenant("acme");
await expectTenantForgotten(app);
```

Given the app, it looks for every value of every person the app sealed or a read model kept,
and the `values` the test adds; given an adapter, such as one over a database restored from a copy,
it checks that adapter's tables for `values` alone. It rejects with `TenantNotForgottenError`, whose
`problems` list what is left beside values, and `found` the values, as `{ value, store, row,
field }`.

`app.runUntilIdle()` never moves a test's clock to a retention deadline, or every person the test
created would be forgotten; a test reaches it by moving the clock itself:

```ts
const { app, clock } = await createTestApp({
  registry,
  config: { runtime: { personalData: { retention: "30d" } } },
});
await app.commands.registerCustomer({ customerId: "c-1", email: "ana@example.com", plan: "pro" });
await app.runUntilIdle();
clock.advance(31 * 86_400_000);
await app.runUntilIdle();
expect((await app.exportPersonalData("c-1")).events[0]?.data).toEqual({ email: null });
```

## An app built otherwise

An app built with `createApp` or `boot()`, those `createBounda` from `@bounda-dev/react-router`
boots, and a Durable Object take a witness instead of being test apps: `createWitness()` from
`@bounda-dev/core/testing` records what each app given it seals, keeps, logs and traces, as a test
app does for itself, so the expectations look for the same values in the same places, with nothing
passed by hand.

```ts
import { createApp } from "@bounda-dev/core";
import { createWitness, expectForgotten } from "@bounda-dev/core/testing";

const witness = createWitness();
const app = await createApp({ registry, config, witness });
await app.commands.registerCustomer({ customerId: "c-1", email: "ana@example.com", plan: "pro" });
await app.forget("c-1");
await app.runUntilIdle();
await expectForgotten(app, "c-1");
```

`boot({ witness })` takes it as `createApp` does, and logs what it logs itself through it;
`createBounda({ witness })` hands it to the boot of every app it serves, as `boot`'s `witness`, and
logs what a request throws through it. The expectations take the app, a client of it, or the
witness, which stands for every app it watches that has not stopped: pass the witness when the
host keeps the app to itself, as `createBounda` does. A witness that watches apps of several
tenants keeps each tenant's persons apart, since the same id names another person in another
tenant: each is looked for in its own tenant's tables, logs and spans, and `expectTenantForgotten`
checks the tenants one of whose apps refuses calls. `witness.logger(logger)` returns a logger
whose every entry is searched too, for what a host or a test logs beside the app. The text of
errors an app given a witness logs and traces is searched, since only its configuration made it
write it. An app given none records nothing and costs nothing; a witness is for tests alone, as it
keeps all it saw for as long as it is reachable.

A Durable Object runs its app in `workerd`, from the Worker's module, which a test does not build:
`witnessObjects` from `@bounda-dev/cloudflare/testing` gives the objects of a class it opens from
then on a witness, each object's persons apart, and the hosts it names, the Worker in front or
React Router's `createBounda` on Cloudflare, log through it too; the expectations take the object
inside `runInDurableObject` (see [Testing on Cloudflare](/adapters/cloudflare/#testing)).

`expectForgotten` also takes an adapter instead, and then searches that adapter's tables for
`values` and `before` alone: for a copy of a database restored from before the forgetting, or the
storage of an app given no witness. It reads the whole database, so point it only at a test's, and
call it before `app.stop()`: an in-memory database is gone once the app stops. It works on every
adapter: the in-memory one, SQLite, the Durable Object and PostgreSQL alike, each through its
`inspect()`. A SQLite file [encrypted under the tenant's key](/personal-data/keys/#encrypted-database-files) opens only
through the adapter the app opened it with, `app.config.storage`.
