---
title: Serving requests
description: Put Bounda behind any server or framework. What the code in front of the app does for each request, in one file.
---

Bounda has no routes, no middleware and no opinion on your framework: it is an app object your server
calls. Whatever receives the request, a plain Node server, the handlers of a web framework or a
queue's consumer, boots the app once and then calls `app.commands` and `app.queries`.

That code in front of the app is its **host**. Bounda brings three, for
[Cloudflare](/adapters/cloudflare/), for [React Router](/guides/react-router/) and for
[Next.js](/guides/nextjs/); with anything else you write it, and this page is all it takes.

## A whole host

This one uses Node's own `http` and nothing else, over the project `npm create bounda@latest` makes:

```ts
// src/server.ts
import { createServer, type IncomingMessage } from "node:http";
import { text } from "node:stream/consumers";
import { errorFields, readYourWrites } from "@bounda-dev/core";
import { boot } from "@bounda-dev/core/node";

const app = await boot({ signals: false });
app.start();
const bounda = readYourWrites(app);

// Your authentication: the id of whoever makes the request.
const userOf = (request: IncomingMessage) => String(request.headers["x-user"] ?? "anonymous");

const STATUS: Readonly<Record<string, number>> = {
  VALIDATION_FAILED: 400,
  DOMAIN_ERROR: 409,
  CONCURRENCY_CONFLICT: 409,
  IDEMPOTENCY_KEY_CONFLICT: 422,
};

const server = createServer(async (request, response) => {
  const answer = (status: number, body: unknown) =>
    response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  try {
    const client = bounda.as(userOf(request));
    const url = new URL(request.url ?? "/", "http://localhost");

    if (request.method === "POST" && url.pathname === "/orders") {
      const key = request.headers["idempotency-key"];
      const placed = await client.commands.placeOrder(
        JSON.parse(await text(request)), // the command's schema validates it
        typeof key === "string" ? { idempotencyKey: key } : {},
      );
      return answer(201, { position: placed.position });
    }
    if (request.method === "GET" && url.pathname === "/orders") {
      const customerId = url.searchParams.get("customer") ?? "";
      return answer(200, await client.queries.listOrders({ customerId }));
    }
    return answer(404, { error: "Not found" });
  } catch (error) {
    if (error instanceof SyntaxError) return answer(400, { error: "Not JSON" });
    const fields = errorFields({ error });
    const status = STATUS[fields.errorCode ?? ""];
    if (status !== undefined) return answer(status, { error: (error as Error).message });
    console.error("request failed", fields);
    return answer(500, { error: "Something went wrong" });
  }
});
server.listen(Number(process.env.PORT ?? 3000));

// Finish the requests in flight, then the app's own work.
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => server.close(() => app.stop()));
}
```

```bash
npx bounda generate && node src/server.ts
```

In a framework the same lines go to other places: the top of the file to a module that every request
shares, `userOf` to where the framework knows the session, and the `catch` to its error handler.

## What a host does

| | With | Without it |
| --- | --- | --- |
| Boots one app for the process | [`boot()`](/guides/deployment/#booting), and `start()` | a request that boots its own opens the database every time |
| Says who asks | [`as(id)`](/concepts/ids-causation-and-correlation/#who-acts) | the events do not name who caused them |
| Waits for its own writes | [`readYourWrites`](/guides/deployment/#reading-your-own-writes) | the page after a form may not show what the form did |
| Passes the request's key | [`idempotencyKey`](/guides/idempotent-commands/) | a retry runs the command twice |
| Answers a refusal with its status | the error's `code`, and [the status of each](/reference/errors/#over-http) | a rejection looks like a crash |
| Logs what it did not expect | `errorFields` | an error's message, which may quote [personal data](/personal-data/), stays in the log |
| Stops in order | `app.stop()` once the server has closed | a request in flight finds the app stopped |

Only the first is needed to start.

- **Read the code, not the class.** An error that comes back from a
  [Durable Object](/adapters/cloudflare/) is a plain `Error` with the same `code`, so a host that goes
  by it works in both places.
- **Waiting is the host's choice.** A webhook that answers 200 and reads nothing calls `app` itself,
  and pays for no wait ([why](/concepts/read-your-writes/)).
- **The actor is an id**, never a name or an email: events keep it in the clear.

## Where the background work runs

`app.start()` runs policies, processes, projections and delayed commands in the same process as the
server. To keep them apart, give the server the role `web` and run another process as `worker`
([roles](/guides/deployment/#roles)). Where no process stays up between requests, as in a serverless
function, call `runUntilIdle({ maxPasses })` from a timer instead, as the same section shows. [With
Next.js on Vercel](/guides/nextjs-hosting/#on-vercel), Bounda does it for you.

## While you develop

Run `bounda generate --watch` beside your server, so that a new module has its types as you save it.

## Several tenants

Boot one app for each and pick it by the request: see [tenants](/guides/deployment/#tenants).
