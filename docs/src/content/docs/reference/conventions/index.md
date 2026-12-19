---
title: Every file
description: Every file the generator reads, by its path, each linked to what it exports and what is refused.
---

`bounda generate` reads `app/domain` and `app/read` by file and directory names, and looks for two
more files at the project root. Find the path, then its entry. `<x>` is a name you choose, in
kebab-case.

## In an aggregate

Under `app/domain/<aggregate>/`:

| Path | What it is |
| --- | --- |
| [`state.ts`](/reference/conventions/aggregate/#state) | The first state, the id's field and the names the aggregate had. Optional |
| [`<event>.ts`](/reference/conventions/aggregate/#event) | An event |
| [`<event>.upcast.ts`](/reference/conventions/aggregate/#event-upcast) | How its older payloads and names become today's |
| [`commands/<command>.ts`](/reference/conventions/aggregate/#command) | A command |
| [`commands/<command>.upcast.ts`](/reference/conventions/aggregate/#command-upcast) | How older stored commands become today's |
| [`<port>.ts`](/reference/conventions/aggregate/#port) | A port |
| [`infrastructure/<port>/<implementation>.ts`](/reference/conventions/aggregate/#implementation) | An implementation of it |
| [`policies/<action>-on-<event>.ts`](/reference/conventions/reactions/#policy) | A policy |
| [`policies/<other-aggregate>/<action>-on-<event>.ts`](/reference/conventions/reactions/#policy) | A policy that reacts to another aggregate's event, or to the runtime's, in `bounda` |
| [`processes/<process>/index.ts`](/reference/conventions/reactions/#process) | A process |
| [`processes/<process>/on-<event>.ts`](/reference/conventions/reactions/#event-handler) | Its handler for an event |
| [`processes/<process>/<other-aggregate>/on-<event>.ts`](/reference/conventions/reactions/#event-handler) | Its handler for another aggregate's event |
| [`processes/<process>/at-<deadline>.ts`, `at-timeout.ts`](/reference/conventions/reactions/#deadline-handler) | Its handler for a deadline, and for its timeout |
| [`processes/<process>/state.upcast.ts`](/reference/conventions/reactions/#state-upcast) | How its older states become today's |

## In a read model

Under `app/read/<read-model>/`:

| Path | What it is |
| --- | --- |
| [`view.ts`](/reference/conventions/read-model/#view) | The fields of its table |
| [`projections/<aggregate>/<event>.ts`](/reference/conventions/read-model/#projection) | What fills it |
| [`projections/bounda/<event>.ts`](/reference/conventions/read-model/#projection-of-the-runtimes-events) | What it does when a person is forgotten or restricted |
| [`queries/<query>.ts`](/reference/conventions/read-model/#query) | What reads it |
| [`<port>.ts`, `infrastructure/<port>/<implementation>.ts`](/reference/conventions/read-model/#ports) | What its queries call outside |

## At the project root

| Path | What it is |
| --- | --- |
| [`bounda.config.ts`](/reference/configuration/) | The configuration |
| [`bounda.personal-data.ts`](/reference/conventions/root/#boundapersonal-datats) | The privacy laws and the categories of personal data. Optional |
| [`bounda.audit.ts`](/reference/conventions/root/#boundaauditts) | Where the access log and the host log go. Optional |

What the generator writes from them is in [generated
files](/reference/conventions/generated/).

## Names

Names are kebab-case: lower-case letters, digits and dashes. [Names](/guides/project-layout/#names)
says how a file name becomes the key and the type your code sees.

A reaction is named after the event, and the name goes on working when the event changes its own:

| The name in the file is | What happens |
| --- | --- |
| One the event had before, in its `formerly` | It reacts to the event it became, under its own name ([renaming](/guides/renaming-events/#renaming-an-event-type)) |
| One of a type merged into another, in its `merged` | Refused unless a policy or a projection exports `on`: it would react to every event of the type it was merged into ([merging](/guides/renaming-events/#merging-event-types)) |

For a merged name, fold the file into the reaction to the type it went to. Or tell the events apart
by their payload and name that type: in `on`, or, for a process handler, in the file's name.

## What is yours

Any other module or directory at the root of an aggregate or a read model: a value object, a domain
service, a helper the handlers import. The generator leaves it alone.

It also ignores, anywhere:

- files that start with `_` or `.`;
- tests, `*.test.ts` and `*.test-d.ts`;
- declarations, `*.d.ts`;
- `+types` directories.

## Values written as literals

The generator imports no module. It reads which names a module exports, and the value of three of
them, so it can type the code around:

| Export | Where | Its value |
| --- | --- | --- |
| `formerly` | `state.ts`, a process's `index.ts`, `<event>.upcast.ts`, `<command>.upcast.ts` | An array of strings |
| `merged` | `<event>.upcast.ts` | An array of strings |
| `on` | A policy, a projection | A string, or an array of them |

Write each alone, as a literal, in a top-level `const` of its own:

```ts
export const on = ["OrderPaid", "OrderCancelled"];
```

These are read too:

- `const triggers = ["OrderPaid"]` that `export { triggers as on }` lists;
- a literal in parentheses, or after a type assertion such as `<const>`;
- a literal followed by `as` and `satisfies` clauses.

Any other form is refused: a second declarator in the statement, a destructuring, a `let`, a
re-export `from` another module, or an expression after `as` or `satisfies`. A module that holds one
of them cannot re-export with `export *` either, which hides it.

Do not change the value after declaring it. The app [refuses to
start](/reference/conventions/checks/#a-literal-that-changed) on one that is not what the generator
read.
