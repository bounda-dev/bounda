---
title: Idempotent commands
description: Let a client send a command again without running it twice, with a key that names the operation.
---

A command can reach the app twice: the client retried after a timeout, the user clicked twice, a
webhook was delivered again. The aggregate rejects what it must (`placeOrder` again is
`AlreadyPlaced`), but a rejection is the wrong answer to a retry of a command that went through,
and a command the aggregate takes twice, such as adding a line, does its work twice. An
**idempotency key** names one dispatch, so a second arrival under it answers what the first did
instead of running again. What the runtime already guarantees for the events and reactions inside
the app is in [delivery guarantees](/concepts/delivery-guarantees/); this page is about commands
that come from outside it.

## The `idempotencyKey` option

```ts
const placed = await app.commands.placeOrder(payload, { idempotencyKey: key });
```

The first dispatch under a key runs the command and remembers what it answered, in the same
transaction as the events it stores. Every later dispatch with the same key, the same command,
the same payload, the same `delay` and the same [actor](/concepts/ids-causation-and-correlation/#who-acts)
answers the same without running the handler: the same `StoredDispatch`, its `position` included, so [reading your own writes](/guides/deployment/#reading-your-own-writes)
waits for the same read models; the same `ScheduledDispatch` for a command with `delay`, which is
scheduled once; or the same rejection, thrown again as a `DomainError` with its code. A dispatch
that failed, with a `ConcurrencyError` after its retries, a `HANDLER_TIMEOUT` or an error of the
handler's, is not remembered, so the client's retry runs it.

Two dispatches racing for one key both run; one records its outcome and the other loses on the
key, rolls back whatever it stored, and answers what the key holds. The events land once.

The key names one command with one payload, one `delay` and one actor. The same key with another
command, with another payload, from another actor, or scheduled when it ran at once (or the other
way round, or with another delay), is a bug of the caller, not a retry: the dispatch rejects with
`IdempotencyKeyConflictError` (`IDEMPOTENCY_KEY_CONFLICT`) and runs nothing. The payload is
compared as JSON, keys in any order, with maps, sets and bigints compared by what they hold.

A key is a string of 1 to 255 characters that the caller chooses, one per operation the client
means to do once, such as a UUID made when the form is submitted and sent again on every retry of
it. It is remembered for `runtime.commands.idempotencyKeyLifetime`, 24 hours by default; past it
the key is free for another command, and the scheduled-command worker purges the record from
`bounda_idempotency_keys` ([configuration](/reference/configuration/runtime/#commands)).
What a command answered is the [personal data](/personal-data/forgetting/#remembered-answers) of the
person it touches, so it is kept encrypted under their keys, and erased when they are forgotten or
their data redacted: the same key then rejects with `IdempotentAnswerErasedError`
(`IDEMPOTENT_ANSWER_ERASED`) and runs nothing until it expires, so a late retry neither repeats the
command nor brings back what the person had erased. The key is stored only as an HMAC under the
database's key, its text sealed with the answer, so a key that quotes someone is never kept in the
clear either. An answer sealed under other [personal-data marks](/personal-data/forgetting/#remembered-answers)
than the app runs with is erased, and its key rejects the same way: a deploy that changes what is
marked personal erases the answers remembered before it. One that
[renames an event type](/guides/renaming-events/#renaming-an-event-type) changes no mark, so the
answers remembered before it replay after it, their `eventTypes` under the current names.

A key names a command by its lineage, not by its name, so a command
[renamed](/guides/stored-state/#scheduled-commands) keeps its keys: the same key sent again under
the new name, with the same payload and `delay`, answers what the command answered under the old
one, and a delayed command stays scheduled once. A payload in a new shape is another payload, so
the key with it is refused with `IdempotencyKeyConflictError`.

This is not the `idempotencyKey` a command handler receives: that one is the command's own id,
for the provider the handler calls, the same across the runs a concurrency conflict causes
([calling the outside world](/guides/calling-the-outside-world/#deciding-then-acting)). The
option is for whoever dispatches the command, and reaches the handler as `command.metadata`
does not: a replay never runs it.

## From a request

The host reads the key from the request and passes it on. A client that calls the route itself, a
script or another service, sends it in the `Idempotency-Key` header; a browser form, which sends no
headers, carries it in a hidden field. A request with neither dispatches without a key: never make
one up for it, since a key made on arrival is new on every retry.

```ts
const key = request.headers["idempotency-key"];
await app.commands.placeOrder(payload, typeof key === "string" ? { idempotencyKey: key } : {});
```

[Serving requests](/guides/serving-requests/) has the rest of that server. The
[React Router](/guides/react-router/#retrying-a-request-safely) integration reads the header and the
field by itself; the [Next.js](/guides/nextjs/#retrying-a-request-safely) one reads the header, and a Server
Action passes the field.

### From a form

Make the key on the server as the page is rendered, so that sending the same form again, twice in a
row or after a response that never came back, sends the same key and answers what the first submit
did:

```html
<input type="hidden" name="idempotencyKey" value="5f0c…" />
```

- **Once the user edits the form, it needs a fresh key.** A form corrected after a rejection is a new
  request, and under the old key it would be a conflict.
- **An id the form creates is made with the key**, on the server too, so that a retry sends the same
  payload.

### From `fetch`

The client makes the key once per operation and sends it again on every retry of it:

```ts
const key = crypto.randomUUID();
await fetch("/orders", { method: "POST", body, headers: { "Idempotency-Key": key } });
```

### Two dispatches of one command

A key names one command, so a request that dispatches several needs one for each, derived from its
own with `idempotencyKeyFor` from `@bounda-dev/core`:

```ts
for (const [index, seat] of seats.entries()) {
  await app.commands.reserveSeat(seat, { idempotencyKey: idempotencyKeyFor(key, `seat-${index}`) });
}
```

Under one key, the second dispatch would answer what the first did with the same payload, and
conflict with another. Answer a conflict with a 422 ([the status of each
refusal](/reference/errors/#over-http)).

## On Cloudflare

`connect(stub)` sends the option to the Durable Object with the command, where it works as above. The
JSON API of `createWorker` takes `delay` and `correlationId` from the query string and no key.

## In a policy or a process

The commands a policy or process dispatches get the same ids on every retry of the run, so a
scheduled one is stored once and a provider sees one key
([what the runtime promises](/guides/reacting-to-events/#what-the-runtime-promises)); they rarely
need an `idempotencyKey` of their own. One they pass is recorded with the run's unit of work and
answered from it on a later run.

## Elsewhere

[Stripe's `Idempotency-Key`](https://docs.stripe.com/api/idempotent_requests) remembers the first
response for 24 hours and refuses the key with other parameters, which is where the lifetime and
the fingerprint come from; the IETF's
[Idempotency-Key header](https://datatracker.ietf.org/doc/draft-ietf-httpapi-idempotency-key-header/)
draft names the header and the 422 for a mismatched payload.
