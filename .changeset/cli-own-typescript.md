---
"@bounda-dev/cli": minor
"create-bounda": patch
---

**Your project keeps the TypeScript it has, from 5.9 on.** `bounda generate` infers the state of an aggregate with TypeScript 7.0, which you had to install, and with 7.1 it said that TypeScript 7 was missing and left the state untyped. `@bounda-dev/cli` now brings its own 7.0, about 30 MB in development, so any version in the project works. From a project on TypeScript 5 it also reads `baseUrl` and the installed `@types` as that version does. If you installed `typescript` only for Bounda, you can remove it, unless you run `tsc` yourself. If you override the version of `typescript` for every package, let `@bounda-dev/cli` keep its own.
