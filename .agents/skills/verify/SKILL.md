---
name: verify
description: Check a change to Bounda end to end, on a running app, beyond what `pnpm check` proves. Use before opening a pull request that touches runtime code, an adapter, the CLI, the React Router integration, a create-bounda template or the docs site, and whenever asked whether something works.
---

# Verify

`pnpm check` proves the modules. This proves an app: run the one the change reaches, use it as its user would, and compare what it does with what the change promises. A change with no visible effect in any app below needs its own throwaway script, outside the repository, against the built packages.

Run everything from the repository root. Build first: `pnpm build && pnpm generate`.

| The change touches | Run |
|---|---|
| `core`, `sqlite`, `cli` | the storefront, then onboarding |
| personal data, keys, the forget ledger | onboarding, with the restore |
| `core/adapter/sql` | onboarding on SQLite and on PostgreSQL, and a scaffolded Cloudflare project |
| `core/adapter/sqlite` | onboarding, and a scaffolded Cloudflare project |
| `postgresql` | onboarding on PostgreSQL |
| `react-router`, `core/host` | onboarding, under `dev` and as a production build; for its Cloudflare host, the scaffolded React Router app on Cloudflare |
| `cloudflare`, `create-bounda` | the scaffolded project of each stack it reaches |
| `docs` | the docs site, the changed pages in both colour modes and at phone width |

## Storefront

`pnpm --filter @bounda-dev/example-storefront start`

Each run adds three orders and prints all of them: one `fulfilled` with its payment `settled`, one `cancelled` and `declined`, one `cancelled` and `refunded`. It ends with `open: 0` and `lag: 0`.

## Onboarding

It needs a master key and a free port:

```bash
[ -f examples/onboarding/.env ] || echo "BOUNDA_MASTER_KEY=$(openssl rand -base64 32)" > examples/onboarding/.env
pnpm --filter @bounda-dev/example-onboarding dev --port 5199 --strictPort --host 127.0.0.1
```

Start it in the background, wait until `/` answers, and stop it when you finish. Walk it in a browser if you have one: a change to a page is checked by looking at it. Over HTTP the same walk is:

```bash
APP=http://127.0.0.1:5199; ID=$(node -p 'crypto.randomUUID()')
curl -s -o /dev/null -w '%{http_code}\n' -d "userId=$ID&name=Ada&email=ada@example.com" $APP/register  # 302
curl -s $APP/users/$ID | grep -oE 'data-status="[a-z]+"'                                              # registered
curl -s -o /dev/null -w '%{http_code}\n' -d intent=activate $APP/users/$ID                            # 200, then active
curl -s -o /dev/null -w '%{http_code}\n' -d intent=forget $APP/users/$ID                              # 302
curl -s -o /dev/null -w '%{http_code}\n' $APP/users/$ID                                               # 404
```

- **The CLI** runs on the same app: `pnpm --filter @bounda-dev/example-onboarding exec bounda status`. Every subscriber ends `0 behind`. Give it the same variables as the app: without `DATABASE_URL` it reads the SQLite store, whatever the app runs on.
- **The restore.** Register someone, stop the app, copy `examples/onboarding/data/onboarding.db` together with its `-wal`, start it, forget them, and run `bounda restore` with the copy's absolute path and the app running. Within a few seconds the log says `committed again forgettings the database did not hold`, and their page is still a 404.
- **A production build**: `pnpm --filter @bounda-dev/example-onboarding build`, then `start` with `PORT` set. Some faults show only in one of the two.
- **On PostgreSQL**, give it a throwaway container with three databases, as `examples/onboarding/README.md` says, on a host port of your own. `pg_dump` must show the person's id and never their email.

## Scaffolded projects

`packages/create-bounda/src/run.e2e.test.ts` scaffolds each stack with the workspace packages packed into it, builds it and serves it. Run the stacks the change reaches:

`pnpm exec vitest run --project create-bounda run.e2e -t "scaffolds a Cloudflare app"`

A plain `npm create bounda` installs the published packages, so it says nothing about the change. The PostgreSQL stack skips itself when Docker is not running: a skipped test checked nothing.

## Docs

`pnpm docs:dev --port 4399`. A page with a `<Live>` scene is checked by operating it.

## Report

Say what you ran, what you saw, and what you did not check and why (no Docker, no browser). A walk that fails is a finding even when `pnpm check` is green: add the test that would have caught it.
