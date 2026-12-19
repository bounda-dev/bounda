---
title: Conventions and generated files
description: Every file the generator reads, what it must export, what it refuses or warns about, and what it writes.
sidebar:
  order: 2
---

`bounda generate` reads `app/domain` and `app/read` by file and directory names, and looks for
`bounda.personal-data.ts` and `bounda.audit.ts` at the project root, beside `bounda.config.ts`; it
imports no module. The text it reads is what a module exports, and three values written as
literals: the `formerly` and `merged` of an upcast module and the `on` of a policy or a projection.
Each stands alone in a top-level `const` statement that declares nothing else, its value a string
literal or an array of them, in parentheses or after a type assertion such as `<const>` too, with
nothing after it but `as` and `satisfies` clauses: `export const on = ["OrderPaid"]`, or
`const triggers = ["OrderPaid"]` that `export { triggers as on }` lists. A declaration of one of
them in any other form, such as a second declarator in the statement, a destructuring, a `let`, a
re-export `from` another module or an expression after `as` or `satisfies`, is refused. What the
module does with the literal after declaring it is not read: `.bounda/registry.ts` records what
the generator read, the app refuses to start while a module exports anything else, because it
changes the literal after declaring it or was edited since the generator ran
([what boot refuses](#what-boot-refuses)), and from then on it runs on what it compared, whatever
the module holds later. This page is the contract in one place.
[Project layout](/guides/project-layout/) and [Read models](/guides/read-models/) explain each kind
of module with an example, and [Names](/guides/project-layout/#names) how a file name becomes the
key and the type your code sees.

## Files and what they export

Names are kebab-case. `<x>` is a name you choose.

| Path | Exports |
| --- | --- |
| `app/domain/<aggregate>/state.ts` | optional: `initialState`, without which the state is inferred; `aggregateId` (the payload field holding the id); `formerly`, the names the aggregate had, oldest first, which needs `aggregateId` (see [renaming an aggregate or a process](/guides/changing-events/#renaming-an-aggregate-or-a-process)) |
| `app/domain/<aggregate>/state.ts`, retired | `retired = true` and `formerly` (optional), alone in the aggregate's folder: an aggregate whose stored events are read as stored, and that nothing folds, projects or reacts to (see [retiring an aggregate or a process](/guides/changing-events/#retiring-an-aggregate-or-a-process)) |
| `app/domain/<aggregate>/<event>.ts` | `payload` (optional), and `begin` for the event that opens the aggregate or `evolve`, or both; nothing else at run time |
| `app/domain/<aggregate>/<event>.ts`, retired | `retired = true` and nothing else: an event type the domain no longer records, whose stored events are read as stored and skipped by every fold (see [retiring an event type](/guides/changing-events/#retiring-an-event-type)) |
| `app/domain/<aggregate>/<event>.upcast.ts` | next to its event, `upcasts`, `formerly`, `merged`, or any of them together. `upcasts`, oldest version first: a tuple, declared with `satisfies Event.Upcasts` or `as const` and no annotation, of upcasters that each take the payload and, optionally, [the event's context](/guides/changing-events/#what-an-upcaster-knows-about-the-event) (see [what the types check](/guides/changing-events/#what-the-types-check)). `formerly`, the names the type itself was stored under before, oldest first: an array of string literals (see [renaming an event type](/guides/changing-events/#renaming-an-event-type)). `merged`, every name the types merged into it were stored under, in any order: an array of string literals (see [merging event types](/guides/changing-events/#merging-event-types)). Next to a retired event, `formerly` and `merged` alone |
| `app/domain/<aggregate>/<port>.ts` | `interface <Port>`, named after the file; it is a port because `infrastructure/<port>/` exists. For a port that sends personal data out, `sendsPersonalData`, `satisfies Port.SendsPersonalData`, and the six handlers that tell whoever received it: `onPersonalDataForgotten`, `onProcessingRestricted`, `onProcessingRestrictionLiftAnnounced`, `onProcessingRestrictionLifted`, `onPersonalDataRedacted` and `onTenantForgotten` (see [Recipients](/guides/personal-data/#recipients)). For a port whose calls answer what can hold text, `returnsPersonalData`, `satisfies Port.ReturnsPersonalData`: whose personal data each call returns, or `false` (see [personal data a port returns](/guides/calling-the-outside-world/#personal-data-a-port-returns)) |
| `app/domain/<aggregate>/infrastructure/<port>/<implementation>.ts` | `export default ... satisfies <Port>`, or `create`, typed as `CreateImplementation<Port>`. For a port that sends personal data out, `recipient`, who receives it, `satisfies Port.Recipient` from the port's `+types`, or `null` when nothing leaves the app through it |
| `app/domain/<aggregate>/commands/<command>.ts` | `payload` (optional), `rejections` (optional), `handler` |
| `app/domain/<aggregate>/commands/<command>.upcast.ts` | next to its command, `upcasts`, `formerly`, or both, and nothing else. `upcasts`, oldest version first: a tuple, declared with `satisfies Command.Upcasts` or `as const` and no annotation, of upcasters that each take the stored payload and, optionally, a `CommandUpcastContext`, the last returning the payload as the command's caller gives it. `formerly`, the names the command was stored under before, oldest first: an array of string literals (see [scheduled commands](/guides/changing-events/#scheduled-commands)) |
| `app/domain/<aggregate>/policies/<action>-on-<event>.ts` | `handler`; `on`, `delay` and `restricted`, the [basis it processes restricted data on](/guides/personal-data/#processing-restricted-data-anyway), optional. `on` is a string literal or an array of them: the event types it reacts to, as they are named now |
| `app/domain/<aggregate>/policies/<other-aggregate>/<action>-on-<event>.ts` | the same, for that aggregate's events; `bounda` for the runtime's own: `PersonalDataForgotten`, `ProcessingRestricted`, `ProcessingRestrictionLiftAnnounced`, `ProcessingRestrictionLifted` |
| `app/domain/<aggregate>/processes/<process>/index.ts` | `config` (`startedBy`, `completedBy`, `timeout`), `state` (optional), `correlate` (optional), `restricted` (optional, the [basis it processes restricted data on](/guides/personal-data/#processing-restricted-data-anyway)), `formerly` (optional, the names the process had, oldest first) |
| `app/domain/<aggregate>/processes/<process>/index.ts`, retired | `retired = true` and `formerly` (optional), alone in the process's folder: a process whose instances stay in the store and that nothing runs |
| `app/domain/<aggregate>/processes/<process>/state.upcast.ts` | `upcasts`: the upcasters of the process's state, oldest version first, a tuple declared with `satisfies Process.StateUpcasts` or `as const`, as an event's (see [a process's state](/guides/changing-events/#a-processs-state)). `deadlines`, optional: each name a `deadline()` field had before to the field it is now, declared with `satisfies Process.RenamedDeadlines` or `as const` (see [renaming a deadline](/guides/changing-events/#renaming-a-deadline)). Nothing else |
| `app/domain/<aggregate>/processes/<process>/on-<event>.ts` | `handler` |
| `app/domain/<aggregate>/processes/<process>/at-<deadline>.ts`, `at-timeout.ts` | `handler` |
| `app/domain/<aggregate>/processes/<process>/<other-aggregate>/on-<event>.ts` | `handler`, for that aggregate's event |
| `bounda.audit.ts`, at the project root | optional: `onPersonalDataAccess`, typed as `Audit.OnPersonalDataAccess`, where the [access log](/guides/personal-data/#who-opened-what) goes, and `onHostRejection`, typed as `Audit.OnHostRejection`, where the [host log](/guides/personal-data/#refused-requests) goes; without it, the host's logger |
| `bounda.personal-data.ts`, at the project root | optional: `laws`, `satisfies PersonalData.Laws`, the [privacy laws the app is under](/guides/personal-data/#the-laws-the-app-is-under), `["gdpr"]`, the only one Bounda admits, `categories`, `satisfies PersonalData.Categories`, the [categories of personal data](/guides/personal-data/#categories) with their basis, retention, purposes, the [kinds of data](/guides/personal-data/#what-a-category-holds) each `holds`, sources, the condition or authority of any special or criminal data, the purposes the GDPR has rules for and an exemption from erasure they claim, `retired: true` on one no field is marked in any more, which keeps its declaration for good (see [retiring a category](/guides/personal-data/#retiring-a-category)), and `automatedDecisions`, `satisfies PersonalData.AutomatedDecisions`, `{}` for none; without the file, the app is under the GDPR and every personal field is in the default category |
| `app/read/<read-model>/view.ts` | `fields`; `.person()` on at most one field, `.personal()` on those that hold that person's data, `.notPersonal()` on those that hold none; `holdsPersonalData = false` (optional) to state it keeps nothing of anyone's data though it projects events with personal fields |
| `app/read/<read-model>/projections/<aggregate>/<event>.ts` | `project`; `on` optional, a string literal or an array of them, as a policy's |
| `app/read/<read-model>/projections/bounda/personal-data-forgotten.ts` | `project`. A projection of `PersonalDataForgotten`, this one or another of `projections/bounda/` whose `on` names it, is required once the view keeps a field in the clear with `.personal({ clear: true })`, or a projection of the read model sees a field marked `personal` and the view marks no field `.personal()`; this file counts only when it is handed `PersonalDataForgotten`, so an `on` that leaves it out does not |
| `app/read/<read-model>/projections/bounda/processing-restricted.ts`, `processing-restriction-lift-announced.ts`, `processing-restriction-lifted.ts` | `project`, optional |
| `app/read/<read-model>/queries/<query>.ts` | `payload` (optional), `repository` (optional), `handler` |
| `app/read/<read-model>/<port>.ts`, `infrastructure/<port>/<implementation>.ts` | as in an aggregate, `sendsPersonalData`, its handlers, `recipient` and `returnsPersonalData` included; only the queries' `handler` receives them |

A policy, a projection or a process handler named after a name an event type had before, one its
`formerly` lists, reacts to the event it became, under its own name: renaming an event type leaves
the files named after it as they are ([renaming an event
type](/guides/changing-events/#renaming-an-event-type)). One named after a type merged into
another, one its `merged` lists, would react to every event of the type it was merged into, so it
is refused unless a policy or a projection exports `on`: fold it into the reaction to that type,
or make it tell the events apart by their payload and name the type, in its `on` or, for a process
handler, in its file's name ([merging event types](/guides/changing-events/#merging-event-types)).

Any other module or directory at the root of an aggregate or a read model is yours: a value
object, a domain service, a helper the handlers import. The generator leaves it alone, and so it
does files that start with `_` or `.`, tests (`*.test.ts`, `*.test-d.ts`), declarations
(`*.d.ts`) and `+types` directories.

## What the generator refuses

`bounda generate` fails, naming the file and saying what to do, for:

- a name that is not kebab-case, or a file that is not a `.ts` module where modules go;
- a command or a policy that is a directory, a process that is a file, a process directory without
  `index.ts`, a read model without `view.ts`, a projection or a query that is a directory;
- a projection outside a folder named after an aggregate of the app, or after `bounda` with a
  name that is no event of the runtime's; an aggregate named `bounda`; an event named
  `ScheduledCommandFailed`, which the runtime appends to a stream itself;
- a module in a process directory other than `index.ts`, `state.upcast.ts` and handlers named
  `on-<event>.ts` or `at-<deadline>.ts`, or a handler for an event its aggregate does not have;
- a `state.upcast.ts` that exports no `upcasts`, that exports anything besides `upcasts` and
  `deadlines`, such as `merged`, or `formerly` and `retired`, which a process exports from its
  `index.ts`, or that re-exports with `export *`;
- a `commands/<command>.upcast.ts` with no command next to it, that exports neither `upcasts` nor
  `formerly`, that exports `merged` or `retired`, which commands do not have, or that re-exports
  with `export *`; a command's `formerly` that is not written as an array of string literals, that
  is empty, or that names something that is not a command type's name, a name twice, a command of
  the app or a name another command's `formerly` lists, which boot refuses in the same words;
- a module at an aggregate's root that exports an event's function (`payload`, `begin`, `evolve`)
  and something else besides, or that exports `retired` and anything else, and an
  `<event>.upcast.ts` with no event next to it, that exports none of `upcasts`, `formerly` and
  `merged`, or that exports `upcasts` next to a retired event; an upcast module, a policy or a
  projection that re-exports with `export *`, which hides the `formerly`, the `merged` or the `on`
  the generator reads, and an aggregate's `state.ts` or a process's `index.ts` that does, which
  hides `formerly` and `retired`;
- a `formerly` or a `merged` that is not written as an array of string literals, that is empty, or
  that names something that is not an event type's name, a name twice, an event or a retired event
  of its aggregate, a name the other of the two lists, a name another event of it lists in either,
  or `ScheduledCommandFailed`, which boot refuses in the same words;
- the `formerly` of an aggregate's `state.ts` or of a process's `index.ts` that is not written as
  an array of string literals, that is empty, or that names something that is not an aggregate's
  or a process's key (`order`, `orderPayment`), a name twice, a current or retired aggregate, or
  process of the same aggregate, a name another one lists, or `bounda`, which boot refuses in the
  same words; a retired aggregate's or process's module that exports anything but `retired` and
  `formerly`, or whose folder holds anything else; and a policy, a projection or a process handler
  in a folder named after a retired aggregate;
- a policy, a projection or a process handler named after a name in `merged`, unless a policy or a
  projection exports `on`: it would react to every event of the type it was merged into, which
  boot refuses in the same words;
- a process handler `on-<event>.ts` of a retired event or of one of its former names, two handlers
  of one process for one event under two of its names, and a policy or a projection that exports no
  `on` and whose name gives a retired event or one of its former names: nothing reacts to one;
- an `on` that is not written as a string literal or an array of them, that names no event or one
  more than once, or that names an event its aggregate, or the runtime for `bounda`, does not have
  or has retired, one it had under that name before, which is refused saying the name it has now,
  or one merged into another, which is refused saying that naming that one would react to its
  every event;
- two projections of one read model that export no `on`, or two policies of one aggregate and one
  source that export no `on` and differ only in the event their names end with, named after two
  names of one event: `order-created.ts` next to `order-placed.ts` once `OrderCreated` is in the
  `formerly` of `OrderPlaced`. Each would react to every event twice, so keep one; an `on` reacts
  twice on purpose. Boot refuses the same;
- a port's module that exports a recipient's handler and no `sendsPersonalData`, or that exports
  `recipient` itself, which its implementations do;
- an implementation of a port that sends personal data that exports no `recipient`, and one of any
  other port that does;
- a port whose module does not export an interface or a type alias named after it, a port
  directory with no implementation or with subdirectories, an implementation with no port, and a
  port named after an event of its aggregate or after a reserved name: `command`, `state`,
  `events`, `event`, `commands`, `idempotencyKey`, `signal`, `aggregateId`, `after`, `reject`,
  `forget` in an aggregate, and `view`, `query`, `repositoryData`, `table`, `queries`, `actor` in
  a read model;
- a policy and a process of one aggregate with the same key (`policies/checkout.ts` next to
  `processes/checkout/`, or `policies/payment-refund-on-payment-failed.ts` next to
  `policies/payment/refund-on-payment-failed.ts`), or with a key a process of the aggregate had
  in `formerly` or a retired one has, which still keep what they handled under it, and a policy of
  a renamed aggregate's events that, under a name that aggregate had, takes another policy's or a
  process's key; a policy named after an aggregate, a policy folder named after the aggregate it
  is in, and a read model named like an aggregate;
- two commands, or two queries, with the same key anywhere in the app: `app.commands` and
  `app.queries` are one namespace each;
- an aggregate or a read model whose generated types would meet others in `.bounda/types.ts`: one
  named `test` (`TestPorts` is Bounda's own), or `order-created` next to `order`.

Some rules are checked by the compiler rather than the generator, at the `<ReadModel>Forgetting`
type of `.bounda/types.ts`, which says what to add: a read model that keeps a field in the clear
with `.personal({ clear: true })`, or projects an event with a field marked `personal` and marks no
field `.personal()`, and has no projection of `PersonalDataForgotten`, by its file's name or by its
`on`; one that marks a
field `.personal()` and none
`.person()`; one that projects an event with a field marked `personal` and marks no field
`.person()` without its view exporting `holdsPersonalData = false`, or one that exports it and marks
a field; one that marks two fields `.person()`. `<Aggregate>Classification` and
`<ReadModel>Classification` fail to compile while a top-level field of an event's or a command's
payload or of a process's state that can hold text is marked neither `personal`, `person` nor
`notPersonal`, while a `string` column, or a `json` one whose value can hold text, is marked
neither `.personal()`, `.person()` nor `.notPersonal()`, while a payload or a state is not an
object or keeps keys it does not declare, and while it holds a mark the runtime never reads, under a
root that is not a `z.object` or inside a field, naming each
([fields that hold no personal data](/guides/personal-data/#fields-that-hold-no-personal-data)).
`<Module>PortReturns` fails to compile while a port answers what can hold text and its module does
not export `returnsPersonalData`, or exports one that does not fit the port
([personal data a port returns](/guides/calling-the-outside-world/#personal-data-a-port-returns)).
The app refuses to start on the same rules, with `ConfigurationError`. The generated registry is checked against
`Registry`, so a `bounda.audit.ts` whose `onPersonalDataAccess` is not an `OnPersonalDataAccess`,
or whose `onHostRejection` is not an `OnHostRejection`, fails to compile there. `PersonalDataDeclaration` fails to compile while `bounda.personal-data.ts`
exports no `laws`, or a list of none, of one twice or of one Bounda does not admit; declares a category named `default`, or one without a basis Bounda knows, a retention, a purpose,
a list of the kinds of data it `holds` that Bounda knows or a source, or that holds special or
criminal data without its condition or authority, or gives one while it holds no such data,
or with a purpose in `processedFor` or an `erasureExemption` Bounda does not know; special data on
`archiving-research-or-statistics` without a purpose of article 89(1) in `processedFor`; an
`erasureExemption` that does not apply, on `consent`, `public-health` without special data on
`health-or-social-care` or `public-health`, or `archiving-research-or-statistics` without a purpose
of article 89(1); or a category an exemption of article 17(3) keeps past a forgetting whose special
data rests on `explicit-consent`, or that is processed for `direct-marketing`; while it exports no
`automatedDecisions`, or one of them lacks what it must say, names a category the file does not
declare, or decides on special data on a condition other than `explicit-consent` or
`substantial-public-interest`, or without its `measures` (article 22(4)), and a
category that `personal({ category })`, `.personal({ category })` or `forget` names and the file
does not declare does not compile where it is written, nor does one it retired in `personal` or
`.personal`. `<Owner>Recipients` fails to compile while a
port's module exports `sendsPersonalData` and lacks one of the six handlers, naming the port and the
event it tells, or while a method of the port answers something other than a promise, or one of its
implementations exports no `recipient`. A category the app does not declare does not compile at
the port's `satisfies Port.SendsPersonalData`, and a `recipient` without the [safeguard its country takes](/guides/personal-data/#a-transfer-by-its-country), or
with one where it takes none, a kind the GDPR does not name, or a country that is no ISO 3166-1 code
does not compile at its `satisfies Port.Recipient`. See
[Personal data in read models](/guides/personal-data/#personal-data-in-read-models).

## What boot refuses

Some rules need the modules themselves, so the app checks them when it is created and throws a
`ConfigurationError`:

- a policy's or a projection's `on`, or an upcast module's `formerly` or `merged`, other than what
  `bounda generate` read of it, which `.bounda/registry.ts` records beside the module: one written
  since the generator ran, or that the module changes after declaring it, is refused as
  `aggregates.order.policies.settle: exports on = ["OrderPaid", "OrderPlaced"] but bounda generate
  read ["OrderPaid"]: run bounda generate again if the module changed since it ran; otherwise
  declare on alone, as a literal of what the module exports, and change it nowhere`, so the types
  the generator wrote never disagree with the app that runs. While `bounda generate --watch` or
  the `bounda()` Vite plugin catches up with an edit, see [the CLI](/reference/cli/#bounda-generate);
- a registry that an older `bounda generate` wrote, without that record on every aggregate and
  read model, is refused by every start, `boot()`, `createApp`, `createTestApp`,
  `rebuildReadModel`, the CLI and the hosts of [React Router](/guides/react-router/) and
  [Cloudflare](/adapters/cloudflare/), as
  `.bounda/ was written by an older bounda generate: run bounda generate`. A registry built by
  hand gives each aggregate and read model `literals: {}`, which the `Registry` type requires
  and which holds no module to a literal;
- a policy or a projection whose trigger is not an event of the aggregate it listens to, the
  runtime's own `bounda` included, or is a retired one, a name an event had before, saying the
  name it has now, or a merged one, an `on` that names no event or one more than once, and a
  process whose `config` or `correlate` name a retired event, a former name or a merged one, whose
  handlers are named after a retired event, or two of whose handlers are named after two names of
  one event;
- a `formerly` or a `merged` that is not a non-empty array of event type names, listed once, none
  of them an event or a retired event of its aggregate, a name the other of the two lists, a name
  another event lists in either or `ScheduledCommandFailed`, and an upcast module that exports
  `upcasts` next to a retired event, or none of `upcasts`, `formerly` and `merged`; a policy, a
  projection or a process handler named after a name in `merged`, unless a policy or a projection
  exports `on`; an event, a command or a process `state` that marks two fields
  with `person`, and a process `state` that starts with a `personal` or `person` field set; a
  field given two of `personal`, `person` and `notPersonal`; a field or a column that can hold
  text and has none of them, and a payload or a state that holds text out of a mark's reach, which
  `rebuildReadModel` refuses too;
- an upcaster that throws once a field marked personal, by its event's `payload` or by marks the
  store recorded for any name of the event, is `null`, alone or with any others that forgetting
  the person or some of their categories, or redacting some fields, leaves `null` with it, where it
  reads any other value of the field: `customer.EmailGiven: its upcaster from version 1 throws when
  "email" is null in an event stored in version 1`; and a state's upcaster so, for a field its
  process's `state` marks personal, or marks the store recorded for the state did, or one it
  carries into a field the `state` marks, under the name the stored state holds it by: `the state
  of the process order.orderPayment: its upcaster from version 1 throws when "email" is null in a
  state stored in version 1`. Make it read `null` there, as
  `consent ? (email?.toLowerCase() ?? null) : null` does. `rebuildReadModel` and the forget
  ledger's prune refuse it too. The start tries each upcaster with every set of those fields
  `null`; past eight in one event or state, with each alone, all of them, and those of every set of
  whole categories, or of each category alone past eight categories, so a redaction of some fields
  can leave a set it never tried. It tries it on values that take any read, and one that throws on
  those, as one that checks it reads a string does, on plain text, then on a plain number. One
  that throws on all of them, as one that checks the form of an email does, is not judged: once
  the person is forgotten every read of its events fails, and a
  [redaction](/guides/personal-data/#correcting-a-persons-data) meets them with a refusal of its
  own;
- a `deadline()` field without its `at-` file, and an `at-` file without its field; the name
  `timeout` is reserved for the process's lifetime;
- a command's upcast module whose `upcasts` is not a non-empty array of functions, that exports
  neither `upcasts` nor `formerly`, or that exports `merged` or `retired`; a command's `formerly`
  that is not a non-empty array of command type names, listed once, none of them a command of the
  app or a name another command's `formerly` lists;
- a `state.upcast.ts` for a process without `state`, one whose `upcasts` is not a non-empty array
  of functions, and one that exports `formerly`, `merged` or `retired`; a `deadlines` that is not
  an object of strings, that renames a deadline to a field that is no `deadline()` of the state
  now, or that renames one the state has now or `timeout`;
- an event of another aggregate that a process listens to and cannot assign to an instance, by an
  id field in its payload or by `correlate`;
- a policy and a process that share a key, a policy with a key a process had or a retired one
  has, and a policy that takes one under a name the aggregate it reacts to had, as `bounda
  generate` refuses, in the same words;
- a read model that marks two fields `.person()`, marks a field `.personal()` and none
  `.person()`, projects an event with a field marked `personal` and marks no field `.person()`
  without exporting `holdsPersonalData = false`, or exports it and marks a field; one that keeps a
  field in the clear with `.personal({ clear: true })`, or marks a field `.person()` and none
  `.personal()` while it projects an event with a field marked `personal`, and does not project
  `PersonalDataForgotten`, all of which `rebuildReadModel` refuses too; one that seals its primary
  key, or names a field like the columns the runtime keeps beside personal ones, ending in `__key`
  or `__index`;
- a `bounda.audit.ts` that does not export `onPersonalDataAccess` and `onHostRejection` as functions;
- a port whose `sendsPersonalData` names no categories the app has, or without one of the six
  handlers; one that has no implementation, or one, chosen or not, that exports no `recipient`, or
  one without a name, a kind the GDPR names, an ISO 3166-1 country, or the safeguard its country
  takes, or with one where it takes none; an implementation that exports
  `recipient` for a port that sends no personal data; a `sendsPersonalData.formerly` key that is not
  `"<aggregate or read model>.<port>"`, that is a port of the app, or that two ports name; a
  `recipient.formerly` that lists anything but file names, one that is an implementation of the port,
  or that two of them name;
- a port whose `returnsPersonalData` is neither `false` nor an object, declares a call without a
  `persons` function, with a `personsOnError` that is no function, or with categories the app does
  not have, or that has no implementation;
- a `bounda.personal-data.ts` that exports no `laws`, or names in them none, one Bounda does not
  admit or one twice, whose `categories` is not an object, declares `default`, names a
  category with anything but letters, digits, `-` and `_` after a first letter, or gives one a
  basis article 6 does not name, a retention that is not a duration longer than none, no purpose
  in words or a source Bounda does not know, a `holds` that is not a list of kinds of data Bounda
  knows, kinds of article 9(1) without a condition of article 9(2) in `special`,
  `criminal-records` without an authority of article 10 in `criminal`, either given without such
  data, a `processedFor`
  without purposes Bounda knows, special data on `archiving-research-or-statistics` without a
  purpose of article 89(1), an `erasureExemption` Bounda does not know or that does not apply, or a
  category an exemption of article 17(3) keeps past a forgetting with special data on
  `explicit-consent` or processed for `direct-marketing`; whose `automatedDecisions` is not an object, or has a
  decision without categories it declares, a `logic`, `significance` or `consequences` in words,
  a `profiling` that is true or false, or a ground article 22(2) names, `measures` that are not in
  words, or one on special data whose condition is neither `explicit-consent` nor
  `substantial-public-interest`, or that gives no `measures`; a `retired` that is not `true`; a
  field marked personal, a decision, or a port's `sendsPersonalData` or `returnsPersonalData` in a category the
  file does not declare, or in one it retired;
- a field marked personal whose `isNot` is not a list of kinds of data Bounda knows;
- a `payload`, `repository`, process `state` or `correlate` export that is not a function;
- a configuration that names a port, an implementation, an aggregate or a read model that does
  not exist, or leaves out a port that has several implementations.

## What the generator warns about

Mistakes that leave the layout valid but would leave a module unregistered are warnings, printed
and not failed on:

- a module at an aggregate's root that imports its own `+types` without exporting `payload`,
  `begin` or `evolve`: an event that lost the export that made it one (a leftover `apply`, a typo
  in `evolve`);
- a directory one letter away from `commands`, `policies`, `processes` or `infrastructure`, or
  named `command`, `policy`, `process` or `infra`;
- in a read model, a directory one letter away from `projections`, `queries` or
  `infrastructure`, or named `projection`, `query` or `infra`, and a module at its root that
  exports `project`, `repository` or `handler`;
- a policy or a projection that exports no `on` and whose name gives no event of its aggregate,
  which boot refuses: most likely a misspelt event.

## Generated files

`bounda generate` writes:

| Path | Holds |
| --- | --- |
| `.bounda/registry.ts` | Every module, grouped as the runtime needs it, with what the generator read of each `on`, `formerly` and `merged` as `literals` on every aggregate and read model, `{}` where there is nothing to record, which the start holds the modules to, and `bounda.audit.ts` as `audit` and `bounda.personal-data.ts` as `personalData` when there are. `boot()` imports it |
| `.bounda/register.d.ts` | Registers the registry type, the type of the `ports` section, the names of the categories of personal data, in use and retired, as `personalCategories` and `retiredPersonalCategories`, and those of the read models that project `PersonalDataForgotten` as `forgettingReadModels`, with `@bounda-dev/core/register`, so `boot()` and `BoundaApp` are typed for the project without a type argument, `defineConfig` checks the implementation names and asks for a forget ledger as the start does, and `personal({ category })` and `forget` check the categories |
| `.bounda/types.ts` | The state, events, ports, commands, rows and queries maps the `+types` build on, how each read model stores its fields (`<ReadModel>FieldTypes`, which decides what its table filters each field by), one `<ReadModel>Forgetting` check per read model, one `<Aggregate>Classification` and one `<ReadModel>Classification` check per aggregate and read model, one `<Owner>Recipients` check per aggregate or read model whose ports send personal data, their implementations included, one `<Owner>PortReturns` check per aggregate or read model with ports, `PersonalCategory`, the names `bounda.personal-data.ts` declares in use, `RetiredPersonalCategory`, those it retired, both `never` without the file, its `PersonalDataDeclaration` check, `ForgettingReadModel`, the read models a projection of which is handed `PersonalDataForgotten` by the values of its `on` the generator read, `never` without one, and the contracts the files at the project root import, which have no `+types`: `PersonalData` (`Laws`, `Categories`, `AutomatedDecisions`) and `Audit` (`OnPersonalDataAccess`, `OnHostRejection`), each when its file exists |
| `app/**/+types/<name>.ts` | The argument types each module under `app/` imports; a port's: `Port.ReturnsPersonalData`, and, when it exports `sendsPersonalData`, `Port.SendsPersonalData`, its handlers' arguments and `Port.Recipient`, for its implementations. An implementation has none of its own: it imports its port, and its port's `Port.Recipient` |

They are derived from your code, so they are not versioned. `tsconfig.json` must include them as
`.bounda/**/*` (TypeScript skips a bare `.bounda` entry because the directory starts with a dot);
`create-bounda` sets this up. Add to `.gitignore`:

```
.bounda/
**/+types/
```

and run the generator before anything type-checks, typically as `prepare` in `package.json`:

```json
{ "scripts": { "prepare": "bounda generate", "dev": "bounda generate --watch" } }
```

If your formatter or linter picks up generated files, exclude the same two patterns; their layout
is fixed by the generator. [`bounda generate`](/reference/cli/) has the command's options.
