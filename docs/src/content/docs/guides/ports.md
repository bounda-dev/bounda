---
title: Ports and implementations
description: Declare what a module needs from outside as an interface, and pick who fulfils it by name.
---

A port is what the aggregate's handlers call outside the app: an inventory service, a mailer, a
payment provider. A read model has ports too, for its queries
([read models](/guides/project-layout/#read-models-appreadread-model)). It is a module at the root of the aggregate that
exports its interface, named after the file in PascalCase (a type alias of that name works too),
and every handler of the aggregate receives it under that name: its commands, its policies and
every handler of its processes. Its implementations live in `infrastructure/<port>/`, one file
each, with a default export or with a `create` function.

```ts
// app/domain/order/inventory.ts
export interface AvailableArgs {
  readonly skus: readonly string[];
}

export interface Inventory {
  available(args: AvailableArgs): Promise<boolean>;
}
```

```ts
// app/domain/order/infrastructure/inventory/fake.ts
import type { Inventory } from "../../inventory.ts";

export default {
  available: async () => true,
} satisfies Inventory;
```

An implementation is plain TypeScript: it imports the port and fulfils it, and the `satisfies`
gives completion and an error in place. The generated registry checks every implementation against
the interface anyway, so one that does not fulfil it fails `tsc` either way. Each operation takes
one object, `XxxArgs`, as every handler of Bounda does: a field can be added without breaking a
call, and `idempotencyKey` travels as one more. A port with one operation can be callable instead,
`export interface Notifier { (args: NotifierArgs): Promise<void> }`, and the handler then calls
`notifier({ ... })`.

An implementation with state, such as a client, a connection pool or a secret, exports `create`
instead of a default, never both, typed as `CreateImplementation` of its port. The app calls it
once when it is created, and every handler receives what it returns; it may be async.

```ts
// app/domain/order/infrastructure/inventory/http.ts
import type { CreateImplementation } from "@bounda-dev/core";
import type { Inventory } from "../../inventory.ts";

export const create: CreateImplementation<Inventory> = ({ env, logger }) => {
  const url = env.INVENTORY_URL;
  if (url === undefined) throw new Error("INVENTORY_URL is not set");
  return {
    available: async ({ skus }) => {
      const response = await fetch(`${url}/available`, {
        method: "POST",
        body: JSON.stringify(skus),
      });
      logger.debug("inventory checked", { status: response.status });
      return response.ok;
    },
  };
};
```

`create` receives the host's environment as `env` (`process.env` after `.env` is loaded under
`boot()`, the Durable Object's `env` on Cloudflare, what a test passes to `createTestApp`), the
name of the store the app serves as `tenant` (the Durable Object's name on Cloudflare, what a test
passes, `default` under `boot()` unless it names one: see
[an account per tenant](/guides/calling-the-outside-world/#an-account-per-tenant)), the app's
`logger` and its `clock`. It runs once per app: once per process under `boot()`, once per Durable
Object, once per `createTestApp`. When what it returns has `[Symbol.asyncDispose]`,
`app.stop()` calls it after closing the storage, the last one built first; one that fails to
close is logged and the rest still close. A default export is never closed, since every app in
the process shares the module.

Open no connection and read no environment at the top of an implementation module: the registry
imports every implementation, also those the configuration does not choose. Only the chosen one's
`create` runs, until [a notice to a recipient needs
another](/personal-data/recipients/#when-the-configuration-chose-another-since). Keeping SDKs and
clients under `infrastructure/` also keeps the rest of the aggregate free of them, which a lint
rule can hold by path.

`bounda.config.ts` picks one implementation per port, by aggregate or read model and port in camelCase, with
the implementation's file name as the value. The generator emits the type of that section, so a
name that does not exist does not compile, and a port with several implementations must be
named: no implementation is a default. A port with one may be left out.

```ts
export default defineConfig({
  storage: sqlite({ path: "./data/app.db" }),
  ports: {
    order: { inventory: process.env.INVENTORY === "fake" ? "fake" : "http" },
  },
});
```

The value has to be one of the names, so a choice made from the environment says both branches,
as above; a plain `process.env.INVENTORY ?? "http"` is a `string` and does not compile.

A port cannot be named after an event of the aggregate, nor after an argument a handler already
receives ([reserved names](/reference/conventions/aggregate/#port)); the generator says
which. Domain logic the handlers share but
that has no implementations to choose from is not a port: it is a module of the aggregate like any
other, which the handlers import. A provider two aggregates use is two ports, one in each, with the
contract each aggregate needs; the client they share lives outside `app/domain`, in
`app/lib/stripe.ts` for instance, and each implementation imports it.

The runtime chooses once, when the app is created, and a config that names a port, an
implementation, an aggregate or a read model that does not exist fails at boot as well.

Tests do not read this section: `createTestApp` takes its own `ports`, a double or a file
name per port, and gives a port it leaves out no implementation at all
([Testing](/guides/testing/#doubles)).
