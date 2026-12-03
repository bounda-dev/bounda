---
"@bounda-dev/react-router": minor
"create-bounda": minor
"@bounda-dev/core": minor
---

`app/actor.ts` and `app/tenant.ts` are no longer convention files: who makes a request and which tenant it reaches are options of the middleware `app/root.tsx` mounts, `export const middleware = [boundaMiddleware({ actor, tenant })]`. `boundaMiddleware` is now a factory everywhere it is returned, by the `bounda()` Vite plugin, by `createBounda` in Node and by `createBounda` from `@bounda-dev/react-router/cloudflare`; mount `boundaMiddleware()` where `boundaMiddleware` was. `createBounda` no longer takes `actor` or `tenant`. On Cloudflare `tenant` is required, and `boundaMiddleware()` without one throws `ConfigurationError` when `app/root.tsx` loads rather than on the first request; an `actor` or a `tenant` that is no function is refused the same way. Mounting the factory itself, as `[boundaMiddleware]`, does not type-check, and fails the first request with a `ConfigurationError` saying what to mount. The plugin no longer looks for either file. New types: `BoundaMiddlewareFunction` and `BoundaMiddlewareOptions`. Projects from `create-bounda` on Cloudflare with React Router name their tenant in `app/root.tsx`.
