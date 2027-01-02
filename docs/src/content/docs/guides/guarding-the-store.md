---
title: Checking a release against real data
description: Capture samples of what a real store holds and check every release against them.
---

An upcaster is usually tested with history you write by hand, which is the history you remembered.
The store holds the history that happened. Capture samples of it into a file you commit, and a test
fails when today's upcasters and schemas can no longer read one.

```bash
bounda samples capture
```

It opens the app [only to read it](/guides/opening-to-read/), reads the store, and writes `stored-samples.json` under
the project's root (`--output` names another file). For each event type, process state and
scheduled command, at each schema version the store holds, it keeps up to `--per-version` samples
(5 by default) of distinct shapes. Two samples have the same shape when they have the same keys
and the same kind of value under each, at every depth; a null and a present value differ, and so do
an empty array and a filled one. Oldest first, so the shapes old code wrote are not crowded out.
Retired types and the runtime's own events are left out, and so is metadata. The names are kept as stored, so a renamed type is checked through its lineage.

The file is meant to be committed, so capture removes what it can tell is personal, and no more:

- Every value today's marks make personal becomes `null`, as it reads once its person is
  forgotten: a sealed one, and one still in the clear because it was written before its field was
  marked and the [backfill](/personal-data/marking-later/) has not sealed it yet,
  whether in a field of that name or, in a record stored in an older shape, in one its upcasters
  carry into a personal field, which the check then hands them as `null`. A record stored in an
  older shape that its upcasters cannot bring to the current one, where its type marks a field,
  comes out with every value `null` but the ids of the persons it names, since nothing tells which
  of them a personal field takes; the check reports the upcaster that throws on it, unless it reads
  those `null`s. A field you mark leaves the file from the next capture, without waiting for the
  backfill.
- Every value exactly equal to an id of a person the record names (the event's `person`; whom
  today's marks name by its `person` field or its aggregate id, in the shape it is stored in or the
  one its upcasters bring it to; for a scheduled command, also whoever its sealed fields belong to)
  is replaced, wherever it stands as a whole value: in a payload, in a state or as an aggregate id.
  A string id gets a stand-in of the same form, the same one across the file: digits stay digits,
  letters keep their case, separators stay, a tag of one to eight lowercase letters and `_` (`cus_`)
  stays when the rest is at least twelve letters and digits with both cases, a cuid keeps its
  leading `c`, a UUID, ULID or hex id keeps its alphabet, a TypeID its prefix and alphabet, and a
  UUID its version and variant. A number id becomes its ordinal.
- Everything else is kept as written: values in the clear, which you declared not personal, an id
  inside a longer string, and the id of a person the record does not name. If one is more than you
  want committed, [mark it personal](/personal-data/marking-later/). Look over the
  file before you commit it.

Then check it in a test:

```ts
import { checkStoredSamples } from "@bounda-dev/core/testing";
import { expect, it } from "vitest";
import samples from "../stored-samples.json" with { type: "json" };
import { registry } from "../.bounda/registry.ts";

it("reads everything the store held", () => {
  expect(checkStoredSamples({ registry, samples })).toEqual([]);
});
```

The check builds the aggregates from the registry without starting an app, brings each sample to
today's shape with the app's own upcasters, and validates it against the current schema, taking
personal fields as nullable since the file holds them as `null`. It throws when the file is not one
`bounda samples capture` wrote. Each problem names what failed:

| `reason` | Meaning |
| --- | --- |
| `unknown` | The code declares nothing a sample was stored under: a type removed without being retired, or an aggregate or process gone without being retired; retired types, aggregates and processes have their events and process states read as stored and pass, but a scheduled command of a retired aggregate is still `unknown`, since no code can run it |
| `ahead` | The sample's schema version is past what the code reads, as an event newer code wrote |
| `upcast` | An upcaster threw on it |
| `schema` | The upcast result no longer satisfies the current schema; `path` names the field |

Each problem also carries:

- `kind`: `event`, `processState` or `scheduledCommand`.
- `aggregateType`: absent for a scheduled command, which belongs to none.
- `type`: the event type or the command type, and the process name for a process state.
- `schemaVersion`, and `index`, the sample's position in its own list of the file (`events`,
  `processStates` or `scheduledCommands`).
- `message`.

Capture again when the store has gained versions or shapes worth guarding, and review the diff of
the file as you would a change of code.

`app.captureStoredSamples({ perVersion })` is what the command calls, and `serializeStoredSamples`
from `@bounda-dev/core` is what writes the file.

## On Cloudflare

The CLI cannot open a Durable Object's store, so the object captures its own samples:
`captureStoredSamples(stub, { perVersion })` from `@bounda-dev/cloudflare` resolves to the text of
the same file, redacted the same way. Answer it from a route of your own Worker, behind your own
authentication, as you would [`status()`](/adapters/cloudflare/http-api/); `createWorker`
serves no operator route:

```ts
import { captureStoredSamples, tenantStub } from "@bounda-dev/cloudflare";
import config from "../bounda.config.ts";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/admin/stored-samples") {
      await requireOperator(request); // your authentication
      const tenant = url.searchParams.get("tenant") ?? "default";
      const samples = await captureStoredSamples(tenantStub({ config, env, tenant }));
      return new Response(samples, { headers: { "content-type": "application/json" } });
    }
    // the rest of your Worker
  },
} satisfies ExportedHandler<Env>;
```

Then save what it answers into the file you commit:

```bash
curl --fail -H "authorization: Bearer $OPERATOR_TOKEN" -o stored-samples.json \
  "https://<your-worker>/admin/stored-samples?tenant=acme"
```

Each object is one tenant's store: capture the tenants whose history you want guarded. The check
itself runs anywhere, given the file.
