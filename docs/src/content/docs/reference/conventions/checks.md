---
title: What is checked, and when
description: "Which mistakes bounda generate, the compiler and the start each refuse, and how to read what they say."
---

A mistake in a file is found in one of three moments. Each [file's own
entry](/reference/conventions/) lists what is refused in it.

| Moment | What it looks at | How it tells you |
| --- | --- | --- |
| [`bounda generate`](#in-bounda-generate) | Names, folders, which names a module exports, and [three literals](/reference/conventions/#values-written-as-literals) | It fails, naming the file and saying what to do |
| [The compiler](#in-the-types) | The types of what the modules export | An error in `.bounda/types.ts` or where the mistake is |
| [The start](#at-the-start) | What the modules export, and the configuration | A `ConfigurationError` when the app is created |

Some mistakes are found twice. The start repeats what the compiler checks, for a project that skips
the type check, and the generator's on `formerly`, `merged`, `on` and the runtime's own names.

## In `bounda generate`

It fails on a broken layout and writes nothing. Besides what each file's entry lists, it refuses:

- a project without its `app/` directory;
- a name that is not [kebab-case](/reference/conventions/#names);
- a file that is not a `.ts` module where modules go;
- an aggregate or a read model that is a file, and a read model without `view.ts`.

### What the generator warns about

A mistake that leaves the layout valid, but would leave a module out, is a warning. It is printed and
the run goes on:

| Where | What it warns about |
| --- | --- |
| At the root of an aggregate | A module that imports its own `+types` and exports none of `payload`, `begin` and `evolve`, nor what a port declares (`sendsPersonalData`, `returnsPersonalData`): an event that lost the export that made it one, by a leftover `apply` or a typo in `evolve` |
| | A directory one letter away from `commands`, `policies`, `processes` or `infrastructure`, or named `command`, `policy`, `process` or `infra` |
| At the root of a read model | A module that exports `project`, `repository` or `handler` |
| | A directory one letter away from `projections`, `queries` or `infrastructure`, or named `projection`, `query` or `infra` |
| In `policies/` and `projections/` | A policy or a projection that exports no `on` and whose name gives no event, most likely a misspelt one. The start refuses it |

## In the types

`.bounda/types.ts` holds a type per check. One that fails to compile says what to add:

| Type | What it checks |
| --- | --- |
| `<Aggregate>Classification`, `<ReadModel>Classification` | Every field that can hold text is [marked](/personal-data/marking/#fields-that-hold-no-personal-data): in [payloads and states](/reference/conventions/aggregate/#marks-in-a-payload), and in [views](/reference/conventions/read-model/#personal-data-in-a-view) |
| `<ReadModel>Forgetting` | The view says [whose data it keeps and how it forgets it](/reference/conventions/read-model/#personal-data-in-a-view) |
| `<Owner>PortReturns` | A port whose calls answer what can hold text exports a [`returnsPersonalData`](/guides/calling-the-outside-world/#personal-data-a-port-returns) that fits it |
| `<Owner>Recipients` | A [port that sends personal data](/reference/conventions/aggregate/#port) exports its six handlers, its methods answer promises, and its implementations export `recipient` |
| `PersonalDataDeclaration` | [`bounda.personal-data.ts`](/reference/conventions/root/#boundapersonal-datats) is complete and allowed |

`<Owner>` is an aggregate or a read model with ports.

The compiler also checks `.bounda/registry.ts`, where a [`bounda.audit.ts`](/reference/conventions/root/#boundaauditts)
of another shape or an implementation that does not fulfil its port fails, and every `satisfies` and
category you write, where you write it.

## At the start

`boot()` and `createApp` throw a `ConfigurationError` that lists what is wrong with the modules, each
with its place in the registry, such as `aggregates.order.policies.settle`. Besides what each file's
entry lists, they refuse:

- a configuration that names a port, an implementation, an aggregate or a read model that does not
  exist, or that leaves out a port with several implementations;
- an export that should be a function and is not;
- [a literal that changed](#a-literal-that-changed) and [a registry from an older
  version](#a-registry-from-an-older-version);
- [an upcaster that cannot read `null`](#an-upcaster-that-cannot-read-null).

### A literal that changed

The start compares every `on`, `formerly` and `merged` with what the generator read, so the types it
wrote never disagree with the app that runs:

```
aggregates.order.policies.settle: exports on = ["OrderPaid", "OrderPlaced"] but bounda generate read ["OrderPaid"]: run bounda generate again if the module changed since it ran; otherwise declare on alone, as a literal of what the module exports, and change it nowhere
```

Run `bounda generate` again, or stop changing the value after declaring it. From then on the app uses
what it compared, whatever the module holds later. While `bounda generate --watch` catches up with
an edit, see [watch mode](/reference/cli/generate/#watch-mode).

### A registry from an older version

`.bounda/ was written by an older bounda generate: run bounda generate` means the registry has no
record of those values. Every start refuses it: `boot()`, `createApp`, `createTestApp`,
`rebuildReadModel`, the CLI and every [host](/guides/serving-requests/).

A registry built by hand gives each aggregate and read model `literals: {}`. The `Registry` type
requires it, and it holds no module to a literal.

### An upcaster that cannot read `null`

A field marked personal reads as `null` once its person is forgotten, in old events and states too. So
the start refuses an upcaster that throws when such a field is `null` and reads any other value of it:

```
customer.EmailGiven: its upcaster from version 1 throws when "email" is null in an event stored in version 1
the state of the process order.orderPayment: its upcaster from version 1 throws when "email" is null in a state stored in version 1
```

Make it read `null`, as `consent ? (email?.toLowerCase() ?? null) : null` does. `rebuildReadModel` and
the forget ledger's prune refuse it too.

**Which fields it tries as `null`**:

- in an event, those its `payload` marks personal, and those the store recorded a mark for under any
  name of the event;
- in a process's state, those its `state` marks personal, those the store recorded a mark for, and
  those it carries into a field the `state` marks, under the name the stored state holds them by.

**In which sets**: every set that forgetting the person, forgetting some of their categories or
redacting some fields leaves `null` together. Past eight fields in one event or state it tries each
alone, all of them, and those of every set of whole categories, or of each category alone past eight
categories. A redaction of some fields can then leave a set it never tried.

**On what values**: on ones that take any read. An upcaster that throws on those, as one that checks
it reads a string does, is tried on plain text, then on a plain number.

**What it cannot judge**: an upcaster that throws on all of them, as one that checks the form of an
email does. Once the person is forgotten, every read of its events fails, and a
[redaction](/personal-data/correcting/) meets them with a refusal of its own.
