# Onboarding

User registration and activation on Bounda inside a React Router app. One `user` aggregate, a
process that expires registrations nobody activates within a week, a policy that sends a welcome
email a minute after registering, a reminder scheduled three days ahead, and two read models
behind the pages. The user's email and name are personal data: "Delete my data" on their page
forgets them, which also cancels the reminder; their keys are wrapped under the tenant's key in
`keys/tenant-keys.db`, itself wrapped under the master key in `.env`, so `data/onboarding.db`
alone opens nothing of theirs. Whom the app forgot is recorded in `ledger/forget-ledger.db`, apart
from the database, so restoring a copy of `data/onboarding.db` forgets them again. Every form
carries an idempotency key, so one sent twice runs once.

```bash
pnpm install
echo "BOUNDA_MASTER_KEY=$(openssl rand -base64 32)" >> .env
pnpm generate        # .bounda/registry.ts, .bounda/types.ts and every +types
pnpm test            # the domain on the in-memory adapter
pnpm dev             # http://localhost:5173 on SQLite (data/onboarding.db)
```

To run on PostgreSQL, point `DATABASE_URL` at a database, and `TENANT_KEYS_URL` and
`FORGET_LEDGER_URL` at one more each (see `.env.example`):

```bash
docker run --rm -d --name onboarding-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=onboarding -p 5432:5432 postgres:17
docker exec onboarding-pg createdb -U postgres onboarding_keys
docker exec onboarding-pg createdb -U postgres onboarding_ledger
DATABASE_URL=postgres://postgres:postgres@localhost:5432/onboarding \
  TENANT_KEYS_URL=postgres://postgres:postgres@localhost:5432/onboarding_keys \
  FORGET_LEDGER_URL=postgres://postgres:postgres@localhost:5432/onboarding_ledger pnpm dev
```

`pnpm build && pnpm start` serves the production build with `react-router-serve`.

## How Bounda gets into the routes

`vite.config.ts` is the whole integration:

```ts
export default defineConfig({ plugins: [bounda(), reactRouter()] });
```

The plugin runs `bounda generate` when the dev server or the build starts and after every change
under `app/domain` and `app/read`, and serves `@bounda-dev/react-router/app`: the `bounda`
context, the `boundaMiddleware` that `root.tsx` mounts, `dispose`, and the `handleError` that
`entry.server.tsx` exports, so what a request throws is logged without its message, which may
quote personal data, except under the dev server. Loaders and actions read
the app with `context.get(bounda)`. The served module imports the generated registry by value, so
editing a domain module re-evaluates it and the next request boots an app from the new code.
`register.d.ts`, also generated, types `bounda` for this project.

## Who acts

The header has a development sign-in: type an id such as `support-1` and press "Act as", and every
request after it acts as that id until you press "Stop". `app/dev-session.server.ts` keeps the id
in a cookie and checks nothing, so it is no authentication: it stands in for one. `root.tsx`
hands it to the middleware as its `actor`:

```ts
export const middleware: Route.MiddlewareFunction[] = [
  boundaMiddleware({ actor: ({ request }) => devActorOf(request) }),
];
```

The client in `context.get(bounda)` acts as the id it returns, so `registerUser`, `activateUser`
and "Delete my data" record it in their events' metadata, as do the welcome email and the reminder
that follow from a registration. The `userDetails` read model keeps who registered and who
activated each user, and the user's page shows it. An app with users reads its real session in
that `actor` instead, and drops `dev-session.server.ts` and the `/session` route.

## Reading what you just wrote

Projections run in the background, so a redirect straight after a command could reach the page
before the read model has the row. The app the middleware puts in the context reads its own
writes: a command resolves once the read models reflect it, and the page that follows sees the
result. Policies, processes and scheduled commands still run in the background. Pass
`consistency: "eventual"` to `createBounda` to leave projections to the background as well.
