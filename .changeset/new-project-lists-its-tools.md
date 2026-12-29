---
"create-bounda": patch
---

**A new project's tests run with yarn 1.** `yarn test` died with `Cannot find package 'vite'` in a project without React Router: Vitest needs `vite` beside it, which yarn 1 does not install unless the project lists it. Now it does.

A new Cloudflare project also lists `@types/node`, so with pnpm `generate` no longer asks you to install it.
