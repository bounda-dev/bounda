---
title: bounda generate
description: Reads the layout of the app and writes the registry and the types. Its flags, its warnings, watch mode and how it infers state.
---

Reads the project layout and writes `.bounda/registry.ts`, `.bounda/register.d.ts`,
`.bounda/types.ts` and one `+types/<name>.ts` next to every module.

```bash
bounda generate
bounda generate --watch
bounda generate --root ./apps/shop --app-dir src --no-infer
bounda generate --app-dir .
```

```
  written  .bounda/registry.ts
  written  app/domain/order/+types/order-placed.ts
1 aggregate, 1 read model, 10 files (2 written, 8 unchanged, 0 removed)
```

A file it removes has a line of its own too, as `  removed  <path>`.

| Flag | Default | What it does |
| --- | --- | --- |
| `--root <dir>` | current directory | The project root: where `.bounda/` goes and `tsconfig.json` is looked for |
| `--app-dir <dir>` | `app` | The directory under the root that holds `domain/` and `read/`; `.` when they are at [the root itself](#at-the-project-root) |
| `--tsconfig <file>` | `<root>/tsconfig.json` | The TypeScript project used to infer state |
| `--no-infer` | | Do not start TypeScript; aggregates without `initialState` get `UnknownState` |
| `--watch` | | [Regenerate](#watch-mode) after each burst of changes |

| Exit code | When |
| --- | --- |
| `0` | Generated, possibly with warnings |
| `1` | The layout breaks a [convention](/reference/conventions/checks/#in-bounda-generate). Every problem is listed with its path, and nothing is written. Or the command line is wrong |
| `2` | Something else failed, such as a file where `.bounda/` should be |

It loads no app, so it runs on Cloudflare as anywhere.

## At the project root

A web framework may take `app/` for its routes. With `--app-dir .`, `domain/` and `read/` sit beside it,
at the project root:

```
app/        the framework's routes
domain/     aggregates
read/       read models
```

With everything under `src/`, it is `--app-dir src`. `.bounda/`, `bounda.personal-data.ts` and
`bounda.audit.ts` stay at the project root in every case.

The generator reads and cleans only `domain/` and `read/`, whatever is beside them, so it never enters
`node_modules`. The `bounda()` plugin of [`@bounda-dev/react-router`](/guides/react-router/) runs it on
`app/` alone: with that package, keep `domain/` and `read/` there. `withBounda`, of
[`@bounda-dev/nextjs`](/guides/nextjs/), runs it with `--app-dir .`, or `--app-dir src` when the project has
its routes in `src/app`.

## What it writes

- Files whose content did not change are left alone.
- `+types` files whose module is gone are removed, and so are the folders their removal empties. A
  folder holding nothing but `+types` (and Finder's `.DS_Store`) is not taken for a module.
- For every aggregate, the registry carries a `stateFingerprint` of the modules that shape its state
  and of the type inferred for it. Its
  [snapshots](/concepts/long-streams/#what-a-snapshot-is-valid-for) are valid for that fingerprint.

[Generated files](/reference/conventions/generated/) says what each one holds.

## What it reads of a module

It runs no module. It reads the names each one exports, and three values written as literals, each
alone in a `const` statement of its own:

| Value | Where it is declared | What it is for |
| --- | --- | --- |
| `formerly` | an event's upcast module | [Renaming an event type](/guides/renaming-events/#renaming-an-event-type) |
| | a command's upcast module | [Renaming a command](/guides/stored-state/#scheduled-commands) |
| | an aggregate's `state.ts`, a process's `index.ts` | [Renaming an aggregate or a process](/guides/renaming-aggregates/#renaming-an-aggregate-or-a-process) |
| `merged` | an event's upcast module | [Merging event types](/guides/merging-events/#merging-event-types) |
| `on` | a policy or a projection | Typing its handler; it names events as they are named now |

The registry records what it read of each, beside the module, and the app refuses to start while a
module exports anything else ([what boot refuses](/reference/conventions/checks/#a-literal-that-changed)).

After upgrading Bounda, run `bounda generate` again: every start refuses a registry an older
version wrote without that record, `createApp`, `createTestApp`, the other commands and the hosts
included.

## Warnings

Warnings go to standard error and leave the exit code alone. They come from a layout that is most
likely wrong without breaking a convention
([what the generator warns about](/reference/conventions/checks/#what-the-generator-warns-about)), and from
state inference:

```
warning: order: field "cancellation" (set by orderCancelled) has a type that is not visible
from .bounda/types.ts (Cannot find name 'Cancellation'.); it is typed as unknown. Export the type
or declare initialState in state.ts
```

## Watch mode

`--watch` regenerates 100 ms after the last change to the application directory,
`bounda.personal-data.ts` or `bounda.audit.ts`. It ignores `+types` and `.bounda`. `Ctrl-C` ends it.
With `--app-dir .` it watches `domain/` and `read/` instead of everything at the root, each from the
moment it is created. A module beside them that shapes a state, such as one in `lib/` that an event
imports, starts no regeneration there. Run `bounda generate` after changing it: until then the registry
keeps the state's old fingerprint, and [snapshots](/concepts/long-streams/#what-a-snapshot-is-valid-for)
taken before the change are still used.

- It makes its first run only once it is listening, so a module saved during that run is regenerated
  right after. It then prints `watching app/, bounda.personal-data.ts and bounda.audit.ts for
  changes`, on standard error.
- A run that breaks a convention prints its problems, and watching goes on. A first run that fails
  outright, such as on a file where `.bounda/` should be, ends it.
- To know it is listening, it writes a file named `.bounda-watch-<uuid>` into each directory
  it watches, until it sees the change come back from each, and then removes it.
  The file system can start listening a moment after it is asked to, and miss what changes before.
- When it has not seen the file after 20 tries, a second, it prints a warning that watching may miss
  changes, removes the file and goes on.

**Beside `node --watch`**, an edit to an `on`, a `formerly` or a `merged` may restart the app before
`.bounda/registry.ts` is rewritten. That start refuses the module as one `bounda generate` did not
read. Do nothing: the app imported the registry, so `node --watch` starts it again once it is
rewritten, and that start succeeds. A dev server that regenerates by itself, as the one of
[`@bounda-dev/react-router`](/guides/react-router/) does, never starts the app between the two: it
reads the modules and the registry as the last regeneration read and wrote them.

## How state is inferred

For an aggregate without `state.ts`, the generator reads the return type of every event's `begin`
and `evolve`, and unions the fields it finds:

```ts
export type OrderCreatedState = {
  readonly customerId: string;
  readonly lines: readonly import("../app/domain/order/order-placed.ts").Line[];
  readonly paidWith?: "card" | "transfer";
  readonly status: "cancelled" | "paid" | "placed";
};
export type OrderState = core.NotCreated<OrderCreatedState> | OrderCreatedState;
```

- The fields every `begin` always sets are required once the aggregate exists.
- A command handler gets `OrderState`: that state, or the one of an aggregate that does not exist
  yet, with every field `undefined`.
- `evolve` gets `OrderCreatedState`.
- Without any `begin` there is only `OrderState`, every field optional, since any event could come
  first.

**A field computed from the state**, such as `reminders: state.reminders + 1`, has no type on the
first pass, where the state is still `UnknownState`. The generator reads every `evolve` again,
against the state inferred so far, until nothing changes, so the field takes the type the other
events give it.

When a field ends as `unknown`, a warning names it:

| Why | What to do |
| --- | --- |
| It only ever comes from itself, with no `begin` or other event to give it a type | Set it in a `begin`, or add `state.ts` |
| It is in a chain of fields computed one from another that has not settled after a few passes | The same |
| Its type is not exported, so `.bounda/types.ts` cannot name it through `import(...)`; the warning says which events set it | Export the type, or add `state.ts` |

A field that is `any` on purpose, set from `JSON.parse` or a `z.any()` payload, stays as it is.

**The TypeScript that infers** is a 7.0 that comes with `@bounda-dev/cli`, whichever version your
project has. When it cannot open the project, the whole state stays `UnknownState` and the warning
says so. So does it when the project overrides the version of `typescript` for every package, as
`overrides` does in npm and pnpm: let `@bounda-dev/cli` keep its own there.
