---
title: Commands and rejections
description: "A command is a file: the shape of the request, the ways it may say no, and the decision."
---

A command is a request its aggregate may refuse, and `commands/<name>.ts` holds the whole of it:
`payload` is the shape of the request, `rejections` the ways it may say no, and `handler` decides
and returns the events that happened:

```ts
// app/domain/order/commands/place-order.ts
import type { Command } from "./+types/place-order";

export const payload = ({ z, person, notPersonal }: Command.PayloadArgs) =>
  z.object({
    orderId: notPersonal(z.uuid()),
    customerId: person(z.string()),
    skus: notPersonal(z.array(z.string()).min(1)),
  });

export const rejections = ({ command }: Command.RejectionsArgs) => ({
  AlreadyPlaced: `Order ${command.aggregateId} was already placed`,
  OutOfStock: "Some of the items are out of stock",
});

export const handler = async ({ command, state, events, inventory, reject }: Command.HandlerArgs) => {
  if (state.status !== undefined) return reject("AlreadyPlaced");
  if (!(await inventory.available({ skus: command.payload.skus }))) return reject("OutOfStock");
  return [events.orderPlaced({ customerId: command.payload.customerId, skus: command.payload.skus })];
};
```

The handler receives the aggregate's ports next to `command`, `state` and `events`. In a
command they are what the handler reads from outside to decide: stock, prices, a feature flag.
Effects on the world (a charge, an email) belong in the policy or process that reacts to the
event, after it is stored. A handler can run more than once for one command and has a time
limit, so it also receives `idempotencyKey` and `signal` for those calls; see
[calling the outside world](/guides/calling-the-outside-world/#deciding-then-acting).

A command dispatched with `delay`, or dead-lettered, is stored until it runs. When its payload
changes shape, or it is renamed, while some are stored, `commands/<name>.upcast.ts` next to it
brings them up to date as they run, and lists in `formerly` the names it was stored under: see
[scheduled commands](/guides/stored-state/#scheduled-commands).

## Rejections

A command that may say no declares how in `rejections`: each key is a code, named after the reason
(`NotOpen`, never as a fact like `OrderClosed`), and each value its message. The runtime calls it
when the handler rejects, with the `command` and the `state` the handler saw, so the message can
tell why. Only a module that exports `rejections` gets `reject`, and `reject` only takes its codes.

`reject(code)` returns the `DomainError` the caller gets, with the code in `rejected`;
`return reject(code)` and `throw reject(code)` do the same, the second from a helper the handler
calls. Pass a second argument to give that rejection another message. A `DomainError` is never
built with `new`. If `rejections` throws, or has no message for the code, the rejection still
stands, with the code as its message, and the runtime logs a warning.

A rejection stores nothing and is not retried. `app.commands` throws it to the caller; a policy or
a process gets it as a value instead: `commands.<name>()` resolves with `rejected` set to the code,
or `false` when the aggregate decided (see
[reacting to events](/guides/reacting-to-events/#what-a-command-answers)).

Repeating what is already done is not a rejection: return `[]`, so a retry, a webhook that arrives
twice or a reaction that runs again changes nothing. Before an aggregate exists `state.status` is
`undefined`, so a message reads it with a fallback, `state.status ?? "new"`. A "no" the business
remembers, or that someone else listens to, is an event instead: see
[rejection or event](/guides/sagas/#two-ways-to-fail-no-hook-for-either).
