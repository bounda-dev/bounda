<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://docs.bounda.dev/wordmark-dark.svg" />
    <img src="https://docs.bounda.dev/wordmark-light.svg" alt="Bounda" width="160" />
  </picture>
</p>

# @bounda-dev/nextjs

[Bounda](https://docs.bounda.dev) inside a Next.js app: Server Actions call its commands and Server
Components its queries, through one client. For the App Router of Next.js 16 or newer, with Turbopack
or webpack, on a server of your own or on Vercel.

The quickest start is a new project:

```bash
npm create bounda@latest my-app -- --framework nextjs
```

In an app you already have, wrap the configuration:

```ts
// next.config.ts
import { withBounda } from "@bounda-dev/nextjs";

export default withBounda({
  // your configuration
});
```

`next dev` and `next build` then run `bounda generate` first, and `next dev` again after every change
under `domain/` and `read/`, which go beside `app/`. Export the client from a module of your own, and
use it from any server code:

```tsx
// lib/bounda.ts
import { createBounda } from "@bounda-dev/nextjs/server";

export const bounda = createBounda({ actor: async () => (await auth())?.user?.id });

// app/orders/actions.ts
"use server";

export const placeOrder = async (form: FormData) => {
  const user = await requireUser();
  await bounda.commands.placeOrder({
    orderId: crypto.randomUUID(),
    customerId: user.id,
    total: Number(form.get("total")),
  });
  redirect("/orders");
};

// app/orders/page.tsx, inside a <Suspense>
const { orders } = await bounda.queries.listOrders({ customerId: user.id });
```

`commands` and `queries` are typed from your modules. A command resolves once the read models reflect
it, so the page a redirect lands on already shows it. The app starts with the server, so what was
pending when it stopped goes on without a visit, and on Vercel a one-line route wakes it when
something is due.

[The guide](https://docs.bounda.dev/guides/nextjs/) covers forms and their errors, who makes a request,
retries and exports, and [hosting it](https://docs.bounda.dev/guides/nextjs-hosting/) development,
production, Vercel, logs and several tenants.

## Status

0.x. Until 1.0 the API can still change between minor versions, and every change that breaks
something is called out in the changelog.

Docs: [docs.bounda.dev/guides/nextjs](https://docs.bounda.dev/guides/nextjs/). Source and issues:
[github.com/bounda-dev/bounda](https://github.com/bounda-dev/bounda).
