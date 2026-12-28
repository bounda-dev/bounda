---
title: Reproducing a failure in a test
description: Turn a dead letter into a test that fails as the handler did, with the history it read and no personal data in it.
---

A [dead letter](/guides/dead-letters/) says that a handler gave up, and on what event. Why it did is
often in the events before that one, which only the store holds. `bounda reproduce` captures them and
writes a test that fails on your machine as the handler did in production, and goes green once you
fix it. Personal values are replaced in what it writes, so you can commit it.

```bash
bounda dead-letters list
bounda reproduce 019a0c4e-3c9e-7a1b-9f1e-2b3c4d5e6f70 --output tests/overdrawn.test.ts
```

```
wrote /app/tests/overdrawn.test.ts
and its history, /app/tests/overdrawn.json
It fails as the handler did: TypeError.
```

Run it where the app's configuration opens the store that holds the letter, with the code you are going
to fix. [The command's reference](/reference/cli/operations/#bounda-reproduce) has its flags.

## The test

It is a [test app](/guides/testing/) with the captured history in it, and the letter to retry:

```ts
import { createTestApp } from "@bounda-dev/core/testing";
import { it } from "vitest";
import { registry } from "../.bounda/registry.ts";
import reproduction from "./overdrawn.json" with { type: "json" };

// It fails as the handler did: TypeError.
it("account.debitOnOrderPlaced handles OrderPlaced", async () => {
  const { app } = await createTestApp({ registry, reproduction });
  try {
    await app.deadLetters.retry(reproduction.letter.id);
  } finally {
    await app.stop();
  }
});
```

- The test app holds the captured history and the letter, still `failed`. Its clock starts at the
  moment of the failure.
- The [retry](/guides/dead-letters/#retrying-and-discarding) runs the failed handler alone. It rejects
  with the handler's error until the bug is fixed.
- Every [port](/guides/ports/) you leave out of `ports` is a double, the one the failure was captured
  with, so the test reaches no provider. Give yours where the answer matters.
- A handler that does not finish in four seconds meets its time-out then, whatever it is.
- `reproduction` brings its own events, so it does not go with
  [`events`](/guides/testing-old-history/). The other options of `createTestApp` work as always.
- It is yours from then on: name it after the bug, and add what the handler should have done. The
  command never writes over it.

## How it finds the history

The capture runs the handler again, in memory, on the events stored up to the failure. When the
handler reads a stream that is missing, such as another aggregate a command of it loads, the capture
adds it and starts over. Nothing is written to your store.

Every [port](/guides/ports/) is a double meanwhile, so no provider is called. **What a handler does
outside without a port, it does again**: a `fetch` in a policy goes out once more, and again for each
missing stream. A handler that does not finish in four seconds is taken for one that timed out.

The handler runs in the process that captures, which is the command's own.

## Whether it failed the same

The capture compares what the handler did with what the letter keeps. The command says so, there and in
a comment of the test, and `outcome` does [in code](#in-code):

| `status` | What it means |
| --- | --- |
| `repeats` | The same error: its class, its code and its message |
| `ports` | The handler used the ports in `ports`, and what they did is not stored. `when` says what makes it fail the same |
| `unconfirmed` | An error of the same class and code, but the letter's message can no longer be read, because its person was forgotten or restricted. It may be another failure |
| `differs` | It failed with `error` instead, or went through when that is `null` |

With `ports`, the doubles of the test do as `when` says:

- `"resolve"`: it fails the same when they resolve to nothing.
- `"reject"`: it fails the same when they reject with an error of the class the letter names. A port
  that failed so is the likely cause, but one whose answer made the handler throw looks alike.
- `null`: it depends on an answer, on how the port failed, or on an answer that never came. The test has
  a place for it, in `ports`, and until you write it they resolve to nothing:

```ts
const { app } = await createTestApp({
  registry,
  reproduction,
  ports: { payment: { gateway: { refund: async () => ({ refundId: "" }) } } },
});
```

`unconfirmed` and `differs` bring `ports` too: those the handler read and never called. A double has
none of the plain values of the port, such as a limit it holds.

With `differs`, the test fails for something else, or passes. Look first at the fields in `personal`,
which the command lists: the failure may depend on the exact value of one, which the file does not
hold, or on a plain value of a port in `ports`. It may also depend on something no event tells, such
as a variable of the environment or the time of day of the machine.

Two kinds of letter are refused with `DeadLetterNotRetriableError`: a
[recipient's](/personal-data/recipients/) notice, and that of a policy or a process that failed on one
of Bounda's own events, such as `PersonalDataForgotten`.

## What is in the file

- **Every value marked `personal`** is replaced by another of the same form: `ana@example.com` by
  `kfw@tqmzxbe.pla`, a birth date by another past date of the same century. One of an enum gets any of
  its members, drawn without looking at it, so it may get itself. The same value gets the same
  replacement in every field of its kind, so what compares two still works.
- **Every person's id**, and every actor's, is replaced the same way, wherever it is written. An id of
  up to five digits is replaced only in ids and in fields named as one, such as `customerId`: anywhere
  else, `5` is a quantity. So is a number of up to eight digits that is the id of someone the captured
  events do not name.
- **Copies of them** in other fields are replaced too, inside a longer text as well, unless they are
  too short to tell from any other word. A copy of an enum's member inside an id stays.
- **A value with no other form to take**, such as a boolean, is `null`. So is one the handler could not
  read, because its person was forgotten or their processing is
  [restricted](/personal-data/restricting/).
- **A key inside a personal value** is replaced too, unless the schema names it as a field.
- **The error's message is left out**, since it may quote a person. Its class and its code are there.

The form itself stays: how long a value is, where its signs are, which letters are capitals. And
everything you did not mark stays as it is stored, such as amounts, order ids and dates. **A copy of a
forgotten person's value stays as well**: once the value is gone, nothing can tell its copy. Read the file before you commit it to a public repository.

The capture opens personal data to replace it, so it is recorded in the
[access log](/personal-data/access-log/) as `captureReproduction`, with whose data it read.

## In code

`app.captureReproduction(id)` is what the command calls, on an app that opens the store:

```ts
import { writeFile } from "node:fs/promises";

const { reproduction, outcome, personal } = await app.captureReproduction("019a0c4e-…");
await writeFile("tests/overdrawn.json", JSON.stringify(reproduction, null, 2));
```

`personal` names the fields whose values the file replaces. Call it from a script and not from the app
that serves your users, since the handler runs in that process.

## On Cloudflare

The CLI cannot open a Durable Object's store, so the object captures the failure:
`captureReproduction(stub, letterId)` from `@bounda-dev/cloudflare` resolves to the JSON of what
`app.captureReproduction` returns. Answer it from a route of your own Worker, behind your own
authentication:

```ts
import { captureReproduction, tenantStub } from "@bounda-dev/cloudflare";
import config from "../bounda.config.ts";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/admin/failure") {
      await requireOperator(request); // your authentication
      const tenant = url.searchParams.get("tenant") ?? "default";
      const letter = url.searchParams.get("letter") ?? "";
      const failure = await captureReproduction(tenantStub({ config, env, tenant }), letter);
      return new Response(failure, { headers: { "content-type": "application/json" } });
    }
    // the rest of your Worker
  },
} satisfies ExportedHandler<Env>;
```

Save what it answers, and have the command write the test from it:

```bash
curl --fail -H "authorization: Bearer $OPERATOR_TOKEN" -o failure.json \
  "https://<your-worker>/admin/failure?tenant=acme&letter=019a0c4e-3c9e-7a1b-9f1e-2b3c4d5e6f70"
bounda reproduce --from failure.json --output tests/overdrawn.test.ts
```

The handler runs again inside the object, beside its requests, with the code that is deployed.
