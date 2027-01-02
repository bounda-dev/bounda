---
"@bounda-dev/core": minor
"@bounda-dev/react-router": minor
"@bounda-dev/cli": minor
"@bounda-dev/sqlite": minor
---

**Two tenants no longer share a database without you knowing.** The database of the events now keeps the name of its tenant in every project, not only in those that declare personal data, and an app of another tenant refuses to start on it. Before, a project that named a `tenant` per request with one configuration for all of them gave every tenant the same database, and each read what the others wrote.

What may ask something of you:

- If you name a tenant in code, with `boot({ tenant })` or the `tenant` of `boundaMiddleware`, `bounda.config.ts` has to be a function of the tenant: `defineConfig(({ tenant }) => ({ storage: sqlite({ path: `./data/${tenant}.db` }) }))`. With one configuration, `boot` fails, and so does each request on Node, saying so. If your app serves one tenant, leave `tenant` out and name it in `BOUNDA_TENANT`.
- If you call `createBounda` from `@bounda-dev/react-router` with a `boot` of your own, pass on what it receives: `boot: (args) => boot({ ...args, registry })`. A `boot` that drops the tenant served everyone from the `default` tenant's app, and the docs showed one.
- A tenant that already has a database keeps its name: under another, its database is refused.
- If several tenants already share a database, the first to start keeps it. Bounda cannot tell their data apart.
- `bounda --tenant` on a project with one configuration and no keys takes only the tenant an app has served, or the one in `BOUNDA_TENANT`.
- A read model with a database of its own is not checked: make that database a function of the tenant too.
- If you wrote your own adapter, `bind` of its `TenancyStore` replaces the row it holds when that one is of the same tenant and its `store` is empty, as an app without keys leaves it. `tenancyContract` checks it.

The log also says why an encrypted SQLite file of another tenant does not open, where it only named the error.
