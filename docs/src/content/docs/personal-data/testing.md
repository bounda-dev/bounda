---
title: Testing personal data
description: Assert in a test that no table, log or trace still holds a value of someone you forgot, and that nothing restricted is handed out.
---

Four functions check in a test what your app does with personal data. Each resolves when nothing is
wrong, and otherwise rejects naming each place a value was found and what to do about it.

| After | Await | It checks that |
|---|---|---|
| `forget` | [`expectForgotten(app, personId)`](#nothing-left-of-a-forgotten-person) | no value the person had is readable |
| `forgetTenant` | [`expectTenantForgotten(app)`](#nothing-left-of-a-forgotten-tenant) | nothing of the tenant is left, and the app serves nothing |
| `redact` | [`expectRedacted(app, personId)`](#nothing-left-of-a-value-corrected) | no old value is readable |
| `restrict` | [`expectRestricted(app, personId, { places })`](#nothing-handed-out-of-a-restricted-person) | what the app hands out holds nothing restricted |

They come from `@bounda-dev/core/testing`. They are plain `async` functions, so they work under any
test runner, and on every adapter. They take an app from [`createTestApp`](/guides/testing/), or [one
built otherwise](#an-app-built-otherwise). To test that whoever received the data was told, see
[recipients told](#recipients-told).

## Nothing left of a forgotten person

`createTestApp` forgets like any app. Forget the person, run until idle, then check:

```ts
import { createTestApp, expectForgotten } from "@bounda-dev/core/testing";

const { app } = await createTestApp({ registry });
await app.commands.registerCustomer({ customerId: "c-1", email: "ana@example.com", plan: "pro" });
await app.forget("c-1");
await app.runUntilIdle();
expect(await app.queries.getCustomer({ customerId: "c-1" })).toMatchObject({ email: null });
await expectForgotten(app, "c-1");
```

Call it before `app.stop()`: an in-memory database is gone once the app stops.

### What it looks for

- Each value of a field marked `personal()` that the app sealed under a key the person no longer
  holds: in an event, a process's state, a command it stored or a dead letter. A cancelled command's
  values count.
- Each value a read model kept in a field marked `.personal()` for them before its category was
  forgotten.

Of what it finds on its own, it leaves out what the person may lawfully still have there:

- What they gave since, when they were given a key again after the forgetting.
- A category an [exemption](/personal-data/categories/#purposes-and-exemptions) kept past the
  forgetting, whose key they still hold. Its values may turn up anywhere it was kept.

### Where it looks

Everywhere the runtime keeps something, read as stored and never through the APIs that open fields:

- every table of the storage and of each read model's adapter, unmarked columns and JSON documents
  included;
- the forget ledger;
- every entry the app logged;
- every span it started: its attributes, status, exceptions and events.

So a projection that copied the email into a column it did not mark is found. In a read model:

| The column | What happens |
|---|---|
| [Sealed at rest](/personal-data/read-models/#sealed-at-rest) | It holds only ciphertext, which needs a key the person still holds. It passes once they are forgotten, whether or not the read model projects the forgetting |
| Kept in the clear, or not marked | Its value is found until the read model's projection of `PersonalDataForgotten` clears it |

The text of errors, in logs and spans, is searched only when the test's `config` sets
[`runtime.telemetry.errorText`](/reference/observability/#error-text) itself. A test app logs that
text so a failing test says what failed, which an app outside a test does not do by default.

### When it finds a value

It rejects with `NotForgottenError`, whose message lists each place and says what to do about each
kind:

```
Person "c-1" was not forgotten everywhere: 1 place still holds a value of theirs in the clear.
  - "ana@example.com" in bounda_rm_customer_directory, customer_id=c-1, greeting
What to do:
  - A read model kept the value: mark the field .personal(), which seals it under the person's key; for a field kept in the clear with .personal({ clear: true }), project PersonalDataForgotten and delete the row or clear the field.
```

`error.found` holds the same as data: `{ value, store, row, field }` for each.

### More to look for

The options add values and places, or narrow the check to some categories:

```ts
await expectForgotten(app, "c-1", {
  values: ["Ana G.", "+34 600 123 456"],
  places: { mailer: mailer.sent },
});
```

| Option | What it is |
|---|---|
| `values` | What a handler or a projection derived from the person's fields, such as a lowercased email or a formatted phone number, which no seal holds |
| `before` | The person's [export](/personal-data/exporting/), taken before they were forgotten. Each value in the `data` of its events, scheduled commands, dead letters and read model rows is looked for. Without `categories`, that includes those of a category an exemption kept: name the forgotten ones in `categories` to leave it out |
| `places` | Anything else to search, under the name the report gives it. With what a test double of a port was sent, the test proves the [recipient's handler](/personal-data/recipients/) erased it there too |
| `categories` | The [categories](/personal-data/categories/) to check alone, after `forget(personId, { categories })` |

With `categories`, it looks for what was sealed or kept of the person in them, and for the fields of
`before` in them.

### When it has nothing to look for

It rejects with an `Error` that says so, and never passes for want of a value:

- the person has no value to look for, and you gave neither `values` nor `before`;
- the person was never forgotten, so they still hold their keys, and you gave neither;
- `categories` names one the person still holds a key in force of, whatever else you gave.

## How a value is matched

All the expectations match alike.

- Whatever its case, inside any longer text: an error message, a log line, a JSON column.
- One shorter than `MIN_SUBSTRING_LENGTH` characters only as a whole word, since `Ana` turns up
  inside `Banana`.
- A JSON document you keep as text is one value. A copy kept as the same text is found whole, however
  deep in another document, and a word in it, such as a country, is not taken for it. A copy that was
  parsed, or spaced in another way, is not found.
- Key material, blind index columns and ciphertext are compared whole and never searched inside,
  since a short value turns up in random text by chance.
- Numbers count as their digits. Booleans and `null` do not count.
- A value equal to the person's id is never looked for, since ids stay by design.

Give test data values that appear nowhere else, as `ana@example.com` does.

## Nothing left of a forgotten tenant

`expectTenantForgotten` checks a [tenant's forgetting](/personal-data/forgetting-a-tenant/):

```ts
import { createTestApp, expectTenantForgotten } from "@bounda-dev/core/testing";

const { app } = await createTestApp({ registry, tenant: "acme" });
await app.commands.registerCustomer({ customerId: "c-1", email: "ana@example.com", plan: "pro" });
await app.runUntilIdle();
await app.forgetTenant("acme");
await expectTenantForgotten(app);
// Once the worker has told every recipient, the ledger must hold nothing of the tenant either.
await app.runUntilIdle();
await expectTenantForgotten(app);
```

- The app refuses every call.
- Its database holds no key, no snapshot and no remembered answer of the tenant.
- It holds no subscriber failure or dead letter but those of the notices of the forgetting.
- The tenant key store holds no version of the tenant's key.
- The forget ledger holds no entry and no mark of the tenant, once every recipient was told, which
  `app.runUntilIdle()` gets to.
- No value of any of its persons turns up in the clear wherever `expectForgotten` searches: every
  value the app sealed or a read model kept, of every person, and the `values` you add.

It rejects with `TenantNotForgottenError`. Its `problems` list what is left beside values, and
`found` the values, as `{ value, store, row, field }`. It takes `values` and `places`.

## Nothing left of a value corrected

`expectRedacted` checks a [correction](/personal-data/correcting/): once fields of a person are
redacted, that what they held can be read nowhere.

```ts
import { createTestApp, expectRedacted } from "@bounda-dev/core/testing";

const [registered] = (await app.exportPersonalData("c-1")).events;
await app.redact("c-1", { events: [{ ...registered, fields: ["email"] }] });
await app.commands.correctEmail({ customerId: "c-1", email: "ana@new.example" });
await app.runUntilIdle();
await expectRedacted(app, "c-1");
```

It looks for every value the app's redactions of the person made unreadable, as each read before,
and for the `values` you add. It looks in two ways:

- As stored, where `expectForgotten` looks, and in your `places`.
- Opened: the person still holds their keys, so it opens every sealed value that a key still held
  opens. An old value copied into another event, a process's state, a command or a read model, and
  left unredacted there, is found.

It rejects with `NotRedactedError`, whose message says what to do and whose `found` holds
`{ value, store, row, field }` for each. A sealed one's field is named with `(sealed)`. With nothing
to look for, it rejects with an `Error`.

### Wait for the worker

A read model writes `null` over its copies of an old value as it projects the redaction, and the
worker rebuilds every read model that projects a redacted event. Until it has, one may hold a copy
derived from the old value, a hash or a value reformatted, that no search finds.

So call `expectRedacted` after `runUntilIdle()`. Before the worker has settled each redaction of the
person it rejects, with a `found` of `store` `"readModel"` that names the event types the redaction
reached.

## Nothing handed out of a restricted person

`expectRestricted` checks the [restriction](/personal-data/restricting/) of a person's processing:
that what the app hands out holds nothing the restriction covers.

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

- It looks for the value of every field the person's export marks `restricted`, and for the `values`
  you add. It exports the person to know them, which the [access
  log](/personal-data/access-log/) records as any export.
- It searches the `places` you pass, the results of your queries or what a test double of a port was
  sent, and the app's dead letters and subscriber failures as `list` gives them to an operator.
- An app under two laws or more passes `laws`, the [laws that export is asked
  under](/personal-data/exporting/#the-laws-it-is-asked-under), which the types then require. What a
  restriction covers is the same under each.

It rejects with `NotRestrictedError`, whose `found` holds `{ value, place, field }` for each and
whose message says what to do. It rejects with an `Error` that says so when no restriction covers any
value of the person, or when they have none. Data an exemption kept past their forgetting counts as
restricted.

## Recipients told

A port that [sends personal data](/personal-data/recipients/) takes a [double](/guides/testing/#doubles)
as any port does. On its own the double is nobody: what it is sent is recorded as disclosed to no one,
as through an implementation whose `recipient` is `null`.

`standInFor` makes a double stand in for one of the port's implementations, by its file name. What it
is sent is recorded as disclosed to the recipient that implementation declares, and the test never
builds that implementation:

```ts
import { createTestApp, standInFor } from "@bounda-dev/core/testing";

const told: string[] = [];
const { app } = await createTestApp({
  registry,
  ports: {
    customer: {
      mailer: standInFor("mailchimp", {
        welcome: async () => {},
        erase: async ({ personId }: { personId: string }) => void told.push(personId),
        suppress: async () => {},
        resume: async () => {},
      }),
    },
  },
});
await app.commands.registerCustomer({ customerId: "c-1", email: "ana@example.com" });
await app.runUntilIdle();
expect(await app.recipientsOf("c-1")).toMatchObject([
  { port: "customer.mailer", implementation: "mailchimp", name: "Mailchimp", status: "disclosed" },
]);
await app.forget("c-1");
await app.runUntilIdle();
expect(told).toEqual(["c-1"]);
```

- `app.recipientsOf` says what was recorded as disclosed.
- After `forget`, `restrict`, `unrestrict` or `redact`, `runUntilIdle()` hands each notice to the
  recipients that received the person's data. The port's handlers get the double, so the test reads
  what it was told.

### Two providers, one after the other

A person's data may have gone to one provider, and to another since. To test that both are told, give
a list with a stand-in for each, the first the one the app sends through now. Here `mailchimp` and
`brevo` are doubles like the one above, and the second test app opens the adapter the first wrote to:

```ts
import { createTestApp, memory, standInFor } from "@bounda-dev/core/testing";

const adapter = memory();
const before = await createTestApp({
  registry,
  adapter,
  ports: { customer: { mailer: standInFor("mailchimp", mailchimp) } },
});
await before.app.commands.registerCustomer({ customerId: "c-1", email: "ana@example.com" });
await before.app.runUntilIdle();
await before.app.stop();

const { app } = await createTestApp({
  registry,
  adapter,
  ports: { customer: { mailer: [standInFor("brevo", brevo), standInFor("mailchimp", mailchimp)] } },
});
await app.forget("c-1"); // told through mailchimp, whose double received the data
await app.runUntilIdle();
```

### When a recipient is not told

- **You gave no stand-in for it.** A test app never builds an implementation the test did not give
  it, so it tells none. The notice is filed as a dead letter, and `runUntilIdle()` throws, saying
  which `standInFor` to pass.
- **Its handler throws.** It is retried, `runUntilIdle()` moving the clock through its back-off, and
  filed as a [dead letter](/guides/dead-letters/) of kind `recipient` once its attempts run out. The
  test retries it with `app.deadLetters.retry`.

## Retention

`app.runUntilIdle()` never moves the clock to a [retention](/personal-data/retention/) deadline, or
every person the test created would be forgotten. Move the clock yourself:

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

## Keys and the forget ledger

A test app needs no master key, tenant key store nor forget ledger. Given none, it keeps its own in
memory for each adapter, the same for every test app over that adapter. One opens what another
sealed, and reconciles with what another recorded. A `forgetLedger` the test configures wins.

Tests that open one database through two adapters, as two instances of the app would, pass the same
`createTestKeys()` to each:

```ts
import { createTestApp, createTestKeys } from "@bounda-dev/core/testing";

const runtime = { personalData: createTestKeys() };
const first = await createTestApp({ registry, adapter: postgresql({ url }), config: { runtime } });
const second = await createTestApp({ registry, adapter: postgresql({ url }), config: { runtime } });
```

Pass them one forget ledger too, such as `forgetLedger: { store: ledger }` with one `memory()` for
both. Each adapter keeps a ledger of its own otherwise.

## An app built otherwise

An app a test did not build with `createTestApp` takes a witness. `createWitness()` records what each
app given it seals, keeps, logs and traces, as a test app does for itself, so the expectations look
for the same values in the same places:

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

| Built with | Give it the witness | What else is recorded |
|---|---|---|
| `createApp` | `createApp({ witness })` | |
| `boot()` | `boot({ witness })` | What `boot` logs itself |
| A Durable Object | [`witnessObjects`](#a-durable-object) | What the object and its hosts log |

`createBounda` of `@bounda-dev/react-router` boots the app itself, so it takes the witness [as an
option](/guides/react-router-hosting/#without-the-plugin) and hands it to `boot`.

A witness is for tests alone: it keeps all it saw for as long as it is reachable. An app given none
records nothing and costs nothing.

### What to pass the expectation

The app, a client of it, or the witness. The witness stands for every app it watches that has not
stopped, so pass it when the host keeps the app to itself. `expectRestricted` takes only an app or a
client of it, which it exports the person through.

- **Apps of several tenants.** The same id names another person in another tenant, so each is looked
  for in its own tenant's tables, logs and spans. `expectTenantForgotten` checks the tenants one of
  whose apps refuses calls.
- **The text of errors.** It is searched in what the app logs and traces, since only the app's
  configuration made it write it.
- **What a host or a test logs beside the app.** `witness.logger(logger)` returns a logger whose
  every entry is searched too.

### A Durable Object

A Durable Object runs its app in `workerd`, from the Worker's module, which a test does not build.
`witnessObjects` from `@bounda-dev/cloudflare/testing` gives a witness to the objects of a class it
opens from then on, each object's persons apart. The hosts in front that you name to it log through it
too. Inside `runInDurableObject`, `expectForgotten`, `expectRedacted` and `expectTenantForgotten` take
the object. See [testing on Cloudflare](/adapters/cloudflare/#testing).

### A copy of a database

`expectForgotten`, `expectRedacted` and `expectTenantForgotten` also take an adapter: for a copy of a
database restored from before the forgetting, or the storage of an app given no witness. They search
that adapter's tables alone.

| Given an adapter | What it looks for |
|---|---|
| `expectForgotten` | `values` and `before` |
| `expectRedacted` | `values`. It still rejects while a redaction of the person is not settled |
| `expectTenantForgotten` | `values`, and what is left of the tenant in those tables |

- It reads the whole database through the adapter's `inspect()`, so point it only at a test's.
- A SQLite file [encrypted under the tenant's key](/personal-data/keys/#encrypted-database-files)
  opens only through the adapter the app opened it with, `app.config.storage`.

### How spans are recorded

Each app records the spans it starts for its own witness, beside the tracer provider registered
globally, which still receives every one. None needs to be registered. Tests running in parallel see
none of each other's spans, and a provider the test registers, an SDK's included, is left as it is.
