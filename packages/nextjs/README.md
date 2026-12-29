# @bounda-dev/nextjs

The Next.js integration of [Bounda](https://github.com/bounda-dev/bounda), the event sourcing and
CQRS framework for TypeScript. It is not on npm yet.

For the App Router, on Next.js 15.5 or newer, with Turbopack or webpack, in a server that stays up.

## Set it up

Wrap the configuration. `next dev` and `next build` then run `bounda generate` first:

```ts
// next.config.ts
import { withBounda } from "@bounda-dev/nextjs";

export default withBounda({
  // your configuration
});
```

Export the client from a module of your own:

```ts
// lib/bounda.ts
import { createBounda } from "@bounda-dev/nextjs/server";
import { auth } from "./auth";

export const bounda = createBounda({ actor: async () => (await auth())?.user?.id });
```

Bounda's modules go beside your routes, not among them: `domain/` and `read/` next to `app/`, or in
`src/` when `app/` is there. `bounda.config.ts` stays at the root.

## Use it

```ts
// app/orders/actions.ts
"use server";

import { redirect } from "next/navigation";
import { bounda } from "@/lib/bounda";
import { requireUser } from "@/lib/session";

export const placeOrder = async (form: FormData) => {
  await requireUser(); // `actor` says who acts, not whether they may
  const orderId = crypto.randomUUID();
  await bounda.commands.placeOrder({ orderId, product: String(form.get("product")) });
  redirect(`/orders/${orderId}`);
};
```

```tsx
// app/orders/[orderId]/page.tsx
import { bounda } from "@/lib/bounda";

export default async function OrderPage({ params }: PageProps<"/orders/[orderId]">) {
  const order = await bounda.queries.orderDetails({ orderId: (await params).orderId });
  return <h1>{order?.product}</h1>;
}
```

- A command resolves once the read models reflect it, so the page a redirect lands on does too.
- Every call waits for a request, so what it reads is never prerendered, and a call inside
  `"use cache"` fails the build.
- A route with `dynamic = "force-static"` is the exception: Next.js stores the page and serves that
  copy to everyone. If it shows personal data, a forgetting does not reach the copy, which stays
  until the next deploy: give the route a `revalidate`, or call `revalidatePath` after you forget
  someone.
- `bounda.as("stripe")` acts as whoever you name without asking `actor`, for a webhook.
- In a script or a seed, outside a request, use `boot()` from `@bounda-dev/core/node`.

## What runs without a visit

The app starts with the server, so what was pending when it stopped goes on by itself. Next.js 16.5
needs nothing for it. Before 16.5, add a file, or the app starts on the first request that uses it:

```ts
// instrumentation.ts, beside app/
export { register } from "@bounda-dev/nextjs/instrumentation";
```

## What to know

- `next dev` generates once, when it starts: restart it after you add, rename or remove a module.
- Next.js logs the message and the stack of what your code and Bounda throw, and a message can quote
  personal data.
- Next.js ends the process once its requests are done. Background work it cuts short runs again at
  the next start, as [after a crash](https://docs.bounda.dev/concepts/delivery-guarantees/).

## The types, outside Next.js

To check types before a build, as in CI, generate them first: `bounda generate --app-dir .`, or
`--app-dir src`.

## License

Apache-2.0
