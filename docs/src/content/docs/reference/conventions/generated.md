---
title: Generated files
description: "What bounda generate writes, what each file holds, and the setup it needs: .gitignore and prepare."
---

[`bounda generate`](/reference/cli/generate/) writes the files that tie your modules together. They
are derived from your code: never edit them, and keep them out of git.

| Path | What it is for |
| --- | --- |
| [`.bounda/registry.ts`](#the-registry) | What the app runs: every module, grouped |
| [`.bounda/register.d.ts`](#the-registered-types) | Types `boot()`, `defineConfig` and `personal` for this project |
| [`.bounda/types.ts`](#the-shared-types) | The types the others build on, and the [checks](/reference/conventions/checks/#in-the-types) that fail to compile |
| [`app/**/+types/<name>.ts`](#the-types-of-a-module) | The argument types one module imports |

## Setup

A project from `create-bounda` comes with this done. On Cloudflare its scripts run the generator first,
instead of `prepare`.

1. Add them to `.gitignore`:

   ```
   .bounda/
   **/+types/
   ```

2. Run the generator before anything type-checks, in `package.json`:

   ```json
   { "scripts": { "prepare": "bounda generate", "dev": "bounda generate --watch" } }
   ```

`tsconfig.json` needs nothing of its own as long as it includes `app/`: each `+types` file leads
TypeScript to `.bounda/`. Three kinds of project need a line:

- **`tsc` writes the JavaScript you run**: set `rewriteRelativeImportExtensions`. The registry imports
  your modules by their full name, `.ts` included, and without it the output does too.
- **`composite` is on**: add `.bounda/**/*` to `include`, since such a project has to list every file. A
  bare `.bounda` is skipped, because the directory starts with a dot.
- **It imports modules of another Bounda app**: put its own `.bounda/register.d.ts` in `files`. Both apps
  register their types, and the first one TypeScript reads wins.

The files of a project from `create-next-app` pass its ESLint and its Biome as they are. If another
linter or formatter picks them up, Biome before 2.4 included, exclude the same two patterns: the
generator fixes their layout. A Biome that reads `.gitignore`, as the one `create-next-app` sets up
does, already skips them.

## What each file holds

### The registry

`.bounda/registry.ts`, which `boot()` imports:

- every module, grouped as the runtime needs it;
- `literals`, on every aggregate and read model: what the generator read of each `on`, `formerly` and
  `merged`, or `{}`. The start [holds the modules to
  it](/reference/conventions/checks/#a-literal-that-changed);
- `audit` and `personalData`, for `bounda.audit.ts` and `bounda.personal-data.ts` when there are.

Each import has a `@ts-ignore`, so that it can end in `.ts` whatever your `tsconfig.json` allows. The
`Modules` type names the same files again, where TypeScript does report one that is missing or empty.

### The registered types

`.bounda/register.d.ts` registers with `@bounda-dev/core/register`:

- the registry's type, so `boot()` and `BoundaApp` are typed for the project without a type argument;
- the type of the `ports` section, so `defineConfig` checks the implementation names;
- the categories of personal data, in use and retired, as `personalCategories` and
  `retiredPersonalCategories`, so `personal({ category })` and `forget` check them;
- the read models that project `PersonalDataForgotten`, as `forgettingReadModels`, so `defineConfig`
  asks for a forget ledger as the start does;
- the privacy laws `bounda.personal-data.ts` names, as `laws`, the GDPR alone without that file, so
  `Port.Recipient` takes a `kind` and a `safeguard` as [those laws
  do](/personal-data/recipients/#under-several-laws).

### The shared types

`.bounda/types.ts` holds:

- the maps of state, events, ports, commands, rows and queries the `+types` build on;
- `<ReadModel>FieldTypes`, how each read model stores its fields, which decides what its table filters
  each field by;
- the [checks](/reference/conventions/checks/#in-the-types);
- `PersonalCategory` and `RetiredPersonalCategory`, the categories `bounda.personal-data.ts` declares
  in use and those it retired. Both are `never` without the file;
- `ForgettingReadModel`, the read models with a projection that is handed `PersonalDataForgotten`, by
  its `on` as the generator read it, or by its file's name without one. `never` when there is none;
- `PersonalData` (`Laws`, `Categories`, `AutomatedDecisions`) and `Audit` (`OnPersonalDataAccess`,
  `OnHostRejection`), each when its [file at the root](/reference/conventions/root/) exists.
  `Categories` and `AutomatedDecisions` take what the laws the file exports as `laws` admit: under
  one law `PersonalDataCategories` and `AutomatedDecisions` of `@bounda-dev/core`, each value alone,
  and under two or more also [one per law](/personal-data/categories/#a-value-per-law).

### The types of a module

`app/**/+types/<name>.ts` holds the argument types of the module `<name>.ts` next to it, such as
`Command.HandlerArgs`.

A port's holds `Port.ReturnsPersonalData` and, when it exports `sendsPersonalData`,
`Port.SendsPersonalData`, its handlers' arguments and `Port.Recipient`.

An implementation has none: it imports its port, and its port's `Port.Recipient`.
