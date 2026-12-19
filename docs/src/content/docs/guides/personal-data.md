---
title: Personal data
description: Mark the fields of an event, a process state or a read model that hold personal data, and those that hold none, say whose they are, print the record of processing activities, sort them in categories with their legal basis and retention, seal what was written before a field was marked, forget a person, export their data or correct it with one call, tell the recipients their data went to, record who opened whose data, forget them after a retention or when a purpose ends, wrap their keys under a master key kept out of the database, handle forgetting in every read model that showed them, and check in a test that nothing of a forgotten person, nor a value corrected, is left readable.
sidebar:
  order: 11
---

Events are never deleted, so personal data in one is forgotten by making it unreadable: each
person has a key for each [category](#categories) of their data, their fields are stored encrypted
with the key of the field's category, and `forget` throws the keys away.
[Forgetting in an immutable log](/concepts/forgetting-in-an-immutable-log/) says when to do this
and when to keep the data behind a port instead. This page is the how; [GDPR rights in
Bounda](/reference/gdpr/) goes through the regulation article by article, with what Bounda covers
of each and what is left to the app.

## Marking a field

An event's `payload` receives `personal` and `person` next to `z`:

```ts
// app/domain/customer/customer-registered.ts
import type { Event } from "./+types/customer-registered";

export const payload = ({ z, personal }: Event.PayloadArgs) =>
  z.object({ email: personal(z.email()), plan: z.enum(["free", "pro"]) });

export const begin = ({ event }: Event.BeginArgs) => ({
  email: event.payload.email,
  plan: event.payload.plan,
});
```

`personal(schema)` takes any schema: a string, a number, a whole object or an array, which is
encrypted as one value. It marks a top-level field of the payload; a mark deeper down is never read
and fails the [check](#fields-that-hold-no-personal-data), so mark the field that holds the nested
object. Here the person is the aggregate itself: the key
is the customer's id. When the event belongs to another aggregate, `person` names the field that
identifies them:

```ts
// app/domain/order/order-placed.ts
import type { Event } from "./+types/order-placed";

export const payload = ({ z, personal, person, notPersonal }: Event.PayloadArgs) =>
  z.object({
    customerId: person(z.string()),
    lines: notPersonal(z.array(z.object({ sku: z.string(), quantity: z.int().positive() }))),
    deliveryNote: personal(z.string()).optional(),
  });
```

An event names at most one person.

### Fields that hold no personal data

A field nobody marks may be personal data nobody looked at, so a field that holds none says so
with `notPersonal`, next to `personal` and `person` in the same arguments:

```ts
export const payload = ({ z, person, personal, notPersonal }: Event.PayloadArgs) =>
  z.object({
    customerId: person(z.string()),
    sku: notPersonal(z.string()),
    quantity: z.int().positive(),
    deliveryNote: personal(z.string()).optional(),
  });
```

`notPersonal` changes nothing at rest: the field is stored as it comes, and validates and reads as
its schema says. It records a decision, which the [record of processing
activities](#the-record-of-processing-activities) lists for whoever reviews it. It works where
`personal` does, on a top-level field of an event's or a command's payload or of a process's state,
a whole object or array included, and a read-model column takes `.notPersonal()`. A field holds one
mark: `personal`, `person` or `notPersonal` on a schema that already carries another throws
`ConfigurationError`, and `.notPersonal()` comes only on a column `.personal()` and `.person()` left
unmarked.

Every field that can hold text needs one of the three: a string that is not one of a set of
literals, a template literal, `unknown` or `any`, or an object, array, record, map, set, tuple or
union that can contain one, keys of a record included. A number, a boolean, a date, a literal or an
enum cannot carry text, so they need none; `instant()` and `deadline()` in a process's state hold a
moment and need none either. In a read model every `f.string()` column needs one, whatever its
projections write, since the column holds any text the database is given, and an `f.json<T>()`
column once `T` can hold text. A query's payload needs none: a query is never stored.

The check is the compiler's: `.bounda/types.ts` fails to compile at `<Aggregate>Classification`
or `<ReadModel>Classification` while one is missing, with a message naming each field, such as
`order.OrderPlaced: field note can hold text; mark it personal(), person() or notPersonal()`. It
fails the same way on text no mark can reach: a payload or a state that is not an object, or an
object that keeps keys it does not declare (`z.looseObject`, `.catchall()`, wrapped or nested
too), since a mark sits on a declared top-level field. And it fails on a mark that would never be
read, leaving its data in the clear or its person unnamed: a mark is read only on a top-level field
of a `z.object` nothing wraps, and only the first one its field's `.optional()`, `.nullable()`,
`.default()`, `.transform()` or `.pipe()` reach; `.describe()`, `.meta()`, `.refine()`, `.min()`
and the other methods that return the schema they refine keep its mark. So a payload or a state
under `.readonly()`, `.default()`, `.optional()`, `z.lazy()`, a union or `.and()` carries no mark,
and no mark sits inside a field, in an object, an array, a union, `z.lazy()` or `z.preprocess()`:
put it around the whole field, as `personal(z.number().nullable())`. A wrapped payload with neither
mark nor text is fine. The app refuses to start on the same with `ConfigurationError`, for a
project that skipped the type check; that check reads the schemas themselves, so it cannot see the
output of a `.transform()` or the `T` of a JSON column, which only the compiler reads.

The rule is there so personal data is never stored because nobody looked: a field added to a
payload is decided when it is written, personal or not, and the [record of processing
activities](#the-record-of-processing-activities) lists every decision.

## Categories

Not all of a person's data goes at the same time. A profile is kept while they are a customer; an
invoice, for the years the law asks, even if they ask to be forgotten; a newsletter address, until
they withdraw their consent. Each kind is a category, declared in `bounda.personal-data.ts`, at the
project root beside `bounda.config.ts`, under the [laws](#the-laws-the-app-is-under) the app is
under, with its legal basis, as article 6 of the GDPR names it, its retention, its purposes, what it
holds and its sources:

```ts
// bounda.personal-data.ts
import type { PersonalData } from "./.bounda/types";

export const laws = ["gdpr"] satisfies PersonalData.Laws;

export const categories = {
  profile: {
    basis: "contract",
    retention: "30d",
    purposes: ["Run the customer's account", "Deliver their orders"],
    holds: ["identifiers"],
    sources: ["data-subject"],
  },
  marketing: {
    basis: "consent",
    retention: "730d",
    purposes: ["Send the newsletter they signed up for"],
    holds: ["identifiers", "online-activity"],
    sources: ["data-subject", "derived"],
  },
  invoices: {
    basis: "legal-obligation",
    retention: "6y",
    purposes: ["Keep the invoices tax law requires"],
    holds: ["identifiers", "purchases"],
    sources: ["data-subject", { kind: "third-party", name: "Stripe" }],
  },
} satisfies PersonalData.Categories;

export const automatedDecisions = {} satisfies PersonalData.AutomatedDecisions;
```

`purposes` say why the category is processed, in words for the person, at least one: the
[export](#exporting-a-persons-data) hands them to them, as article 15(1)(a) asks, and the
[record of processing activities](#the-record-of-processing-activities) lists them, as article
30(1)(b) does. `holds` says [what kinds of data it contains](#what-a-category-holds), which decides
what a law asks of it. `sources` say where its data comes from, at least one, as article 15(1)(g) asks for
data not collected from the person: `"data-subject"`, the person themselves; `"derived"`, what
the app works out from other data of theirs, such as a score or a segment; or
`{ kind: "third-party", name }` and `{ kind: "public", name }`, a source by its name, a provider
or a public register. A category whose data comes from several places names each.

`automatedDecisions` is what the app decides about a person by automated means alone, with legal
or similarly significant effects for them, profiling included (article 22): `{}` for an app that
makes none, which says so, since the export tells the person either way. Each decision, by a name
of the app's, names the categories of data it decides on, the `logic` involved, its
`significance` and its envisaged `consequences` for the person, in words for them, whether it
profiles them, and its `ground`, the exception of article 22(2) that allows it: a `contract`,
`law` or the person's `explicit-consent`:

```ts
export const automatedDecisions = {
  payLater: {
    categories: ["profile"],
    logic: "A score of the orders paid on time and the amount asked for",
    significance: "Whether the customer may pay an order a month after it arrives",
    consequences: "Without it, the order is paid when placed",
    profiling: true,
    ground: "contract",
  },
} satisfies PersonalData.AutomatedDecisions;
```

The basis is one of `consent`, `contract`, `legal-obligation`, `vital-interests`, `public-task` and
`legitimate-interests`. The retention is how long the category is kept after the person's last
activity: a duration as the configuration writes them, `"30d"`, or whole calendar months or
years, `"18mo"`, `"6y"`, which a legal period is given in. A calendar period ends on the same day of
the month and at the same time, leap years and months of unequal length counted as they fall; a day
the end's month lacks, as the 29th of February six years on, ends at the very end of that month's
last day, so a period is never cut short. `runtime.personalData.retention` takes the same. A field takes a category with `personal`'s second argument, and a read
model's field with `.personal`'s:

```ts
export const payload = ({ z, personal, person }: Event.PayloadArgs) =>
  z.object({
    customerId: person(z.string()),
    total: z.number(),
    billingAddress: personal(z.string(), { category: "invoices" }),
    deliveryNote: personal(z.string(), { category: "profile" }).optional(),
  });
```

The generator registers the names, so a category the file does not declare, in `personal`,
`.personal` or `forget`, does not compile, nor does one it [retired](#retiring-a-category) in
`personal` or `.personal`, and `.bounda/types.ts` fails to compile while the file
declares a category `default` or one without a basis Bounda knows, a retention, a purpose, what it
`holds` or a source, or one that holds [special or criminal
data](#special-categories-and-criminal-data) without the condition or authority it needs, or gives
one without holding such data, while it does not export `automatedDecisions`, or while a decision lacks
what it must say, names a category the file does not declare, or decides on special data as article
22(4) does not allow; the app refuses to start on the same, for a project that skipped the type
check. A field marked without a category is in the default category, `default`, whose retention is
[`runtime.personalData.retention`](#inactivity) and which declares no basis: an app without
`bounda.personal-data.ts` has that category alone, and behaves as if categories did not exist.

Each person has a key per category, created when a field of that category is first sealed for
them, so an event or a command that holds fields of several categories seals each under its own
key, and each category is forgotten on its own:

- `forget(person)` forgets every category, as below.
- `forget(person, { categories: ["marketing"] })` forgets those alone, as when a consent is
  withdrawn: their fields read as `null`, the rest stays readable, and the person is not forgotten
  as a whole.
- Each category is forgotten after its own [retention](#each-category-for-its-own-time).

A later edit that keeps a category for less destroys nothing until you [accept
it](#changing-the-declaration).

A category an exemption of article 17(3) applies to outlives a `forget` while its retention,
counted from the person's last activity, has not run out: erasure does not apply to what that
exemption needs. Bounda reads the exemptions from the declaration:

| Exemption | Article | The category |
| --- | --- | --- |
| `legal-obligation` | 17(3)(b) | is on `legal-obligation` |
| `public-task` | 17(3)(b) | is on `public-task` |
| `public-health` | 17(3)(c) | holds special data on `public-health`, or on `health-or-social-care` and [claims it](#purposes-and-exemptions) |
| `archiving-research-or-statistics` | 17(3)(d) | is processed for a purpose of article 89(1) and [claims it](#purposes-and-exemptions) |
| `legal-claims` | 17(3)(e) | holds special data on `legal-claims` |

None applies on `consent`: withdrawing it leaves no basis to keep anything on (article 17(1)(b)).
A category with an exemption keeps its key, [restricted](#restricting-processing), and no longer in
force: what it sealed still opens for the export, for a query that reads on `erasure-exemption` and
for work that names that basis, while a command, a policy or a process that names none reads it as
`null`, as if forgotten; nothing new is sealed under it,
no snapshot holds its data, a [remembered answer](#remembered-answers) sealed under it is erased,
and the scheduled commands and dead letters that held it go with the rest. The key's last activity is fixed at the forgetting, so a person who
comes back extends nothing kept from before: what they write afterwards gets a new key in force,
and the kept one goes on its own once its retention has passed, with a `PersonalDataForgotten`
that names the category in `expired`. Whether a key is kept that way, and since when, is recorded
on its row. A category whose retention had already run out at the forgetting is forgotten with the
rest.

### The laws the app is under

`laws` names the privacy laws the app is under. A file without it does not compile, and the app
refuses to start on one. `"gdpr"`, the General Data Protection Regulation, is the only one Bounda
admits: a list with any other name, with none, or with one twice does not compile either. An app
without `bounda.personal-data.ts` is under the GDPR.

What the app declares is the app's, whatever the law: what a category holds, its purposes, sources
and retention, a decision's logic, a recipient's name and country, where a store keeps its data. What
a law says of it is that law's: a category's basis, the exemption that keeps it past erasure, a
person's rights, the transfer sending data to a country is. So everything Bounda tells, a person's
[export](#exporting-a-persons-data), a [tenant's](#handing-a-tenant-back), the [record of
processing](#the-record-of-processing-activities), [`recipientsOf`](#telling-the-person) and
`app.status()`, keeps the second kind apart, in the `laws` of each thing it tells, by the law's name:

```ts
{ name: "profile", holds: ["identifiers"], purposes: ["Run the customer's account"],
  retention: "30d",
  laws: { gdpr: { basis: "contract", special: null, criminal: null, erasureExemptions: [] } } }
```

The [record of processing](#the-record-of-processing-activities) can be drawn for one of them:
`bounda personal-data inventory --law gdpr`.

### What a category holds

`holds` lists the kinds of personal data a category contains, every one that applies. It says what
the data is, not what a law makes of it: each [law the app is under](#the-laws-the-app-is-under)
deduces from these names what is sensitive for it and what it asks. Every category says it, a
[retired](#retiring-a-category) one too. `[]` says it contains none of them, as a note on where to
leave a parcel.

Two kinds are told apart only where some privacy law treats them differently, the GDPR or another.
These are the ones some law protects more than the rest:

| Kind | What it is |
| --- | --- |
| `ethnicity` | racial or ethnic origin |
| `beliefs` | religious or philosophical |
| `political-views` | opinions, parties, activities |
| `union-membership` | in a trade union |
| `health` | physical or mental, what reveals it included: an allergy, a prescription, a step-free delivery |
| `health-ids` | a health insurance's or a patient's number |
| `genetic` | from a biological sample or a test of one |
| `biometric` | what identifies a person by their body or behaviour: a face or fingerprint template |
| `biometric-not-identifying` | measured from the body by such means and never used to identify: an age estimated from a face |
| `sexuality` | sex life or sexual orientation |
| `criminal-records` | convictions and offences, accusations and proceedings for them included |
| `administrative-sanctions` | sanctions of an authority for what is no offence, and the proceedings for them |
| `social-assistance` | aid from public welfare |
| `intimate-life` | private life no other kind names: a diary, a family conflict |
| `government-ids` | the number of an identity card, a passport, a driving licence, a tax or social security record |
| `credentials` | passwords, security codes and answers, a card's code or PIN |
| `bank-or-card-numbers` | the number of a bank account or a payment card |
| `location` | where a person or their device is, to less than about half a kilometre |
| `approximate-location` | the same no finer than that: the city an IP address is in |
| `citizenship-or-immigration` | nationality, citizenship, visa or residence status |
| `private-messages` | what a person writes to others, not to the app or whoever runs it |
| `neural` | measured from the nervous system |

And these are ordinary, though a privacy notice may have to name them:

| Kind | What it is |
| --- | --- |
| `identifiers` | name, postal and email address, phone, account name, IP address, device id |
| `demographics` | age, gender, marital status, household |
| `finances` | income, debts, credit score |
| `purchases` | what a person bought, asked for or considered |
| `online-activity` | browsing, searches, use of a site or an app |
| `photos-or-recordings` | image, audio, video |
| `employment` | job, employer, work history |
| `education` | studies, grades |
| `inferences` | what the app works out of a person's preferences, traits or behaviour |

A photo is `photos-or-recordings`, and becomes `biometric` once something makes of it a template
that identifies the person. A street address is `identifiers`, and where a courier's phone is now is
`location`. Data that reveals a kind indirectly is of that kind too, as the Court of Justice held of
special categories (C-184/20, *OT*): a subscription to a party's newsletter is `political-views`.

What each law protects is read from its text, and is no legal advice: whether a category holds a
kind is the controller's to judge.

### Special categories and criminal data

Article 9 of the GDPR forbids processing special categories of data unless a condition of 9(2)
lifts the prohibition, and article 10 allows data on criminal convictions and offences only under
official authority or a law. A category whose `holds` names such data says which, besides its basis
of article 6, which it still needs:

```ts
export const categories = {
  allergies: {
    basis: "contract",
    retention: "1y",
    purposes: ["Leave out of each order what the customer cannot eat"],
    holds: ["health"],
    sources: ["data-subject"],
    special: { condition: "explicit-consent" },
  },
  vetting: {
    basis: "legal-obligation",
    retention: "6y",
    purposes: ["Check the drivers the law requires to have no record"],
    holds: ["criminal-records"],
    sources: [{ kind: "public", name: "The criminal records register" }],
    criminal: { authority: "law" },
  },
} satisfies PersonalData.Categories;
```

The special categories of article 9(1) are `ethnicity`, `beliefs`, `political-views`,
`union-membership`, `health`, `health-ids`, `genetic`, `biometric` and `sexuality`. A category that
holds any of them gives in `special` the `condition` of article 9(2) it is processed on:
`explicit-consent` (a), `employment-and-social-protection` (b), `vital-interests` (c),
`not-for-profit-body` (d), `made-public` (e), `legal-claims` (f), `substantial-public-interest`
(g), `health-or-social-care` (h), `public-health` (i) or `archiving-research-or-statistics` (j).
One that holds `criminal-records` gives in `criminal` the `authority` of article 10 it is processed
under: an `official-authority`, or a `law` that provides appropriate safeguards. One that holds both
gives both. A category that leaves out what its data needs does not compile, with an error on its
name that says which is missing, and one that gives `special` or `criminal` while its `holds` names
no such data fails in `.bounda/types.ts`. Data the GDPR names apart is best kept in a category of its own, with its own retention, so it is forgotten and
restricted on its own.

A category an [exemption](#categories) keeps past a forgetting cannot rest its special data on
`explicit-consent`: a forgetting keeps it, while a withdrawn consent leaves no condition to keep it
on. The
[export](#exporting-a-persons-data) tells the person each category's `special` and `criminal`, and
its `rights` follow the condition where the GDPR makes them differ: special data on
`explicit-consent` can be withdrawn and is portable, as consent is, whatever the basis. The
[record of processing activities](#the-record-of-processing-activities) lists them, and flags a
field marked personal whose name says a kind of data its category does not say it holds, such as
`allergies` or `criminalRecord`.

An [automated decision](#categories) on a category that holds special data is allowed only when
that category's condition is `explicit-consent` or `substantial-public-interest`, and must say its
`measures`, the suitable measures that safeguard the person, in words for them (article 22(4)):

```ts
export const automatedDecisions = {
  substitution: {
    categories: ["allergies"],
    logic: "A product the customer cannot eat is swapped for the closest one they can",
    significance: "What the customer receives",
    consequences: "An order with other products than those chosen",
    profiling: false,
    ground: "explicit-consent",
    measures: "The customer sees each swap before the order ships and can refuse it",
  },
} satisfies PersonalData.AutomatedDecisions;
```

Any other decision may say its `measures` too, those of article 22(3), and the export hands them
to the person with the decision.

### Purposes and exemptions

The GDPR has rules of its own for some purposes. A category processed for one says so in
`processedFor`, besides the words of `purposes`:

```ts
export const categories = {
  newsletter: {
    basis: "consent",
    retention: "730d",
    purposes: ["Send the newsletter they signed up for"],
    holds: ["identifiers"],
    sources: ["data-subject"],
    processedFor: ["direct-marketing"],
  },
  study: {
    basis: "legitimate-interests",
    retention: "10y",
    purposes: ["Measure which treatments work"],
    holds: ["health"],
    sources: ["derived"],
    special: { condition: "archiving-research-or-statistics" },
    processedFor: ["scientific-or-historical-research", "statistics"],
    erasureExemption: "archiving-research-or-statistics",
  },
} satisfies PersonalData.Categories;
```

`processedFor` takes `direct-marketing` and the purposes of article 89(1):
`archiving-in-the-public-interest`, `scientific-or-historical-research` and `statistics`. They
decide which [objections](#after-an-objection) the person has, which the export lists:

- `direct-marketing`: an objection at any time, which stops the processing with nothing weighed,
  whatever the basis (article 21(2) and (3)). Objecting forgets the category, so a category for
  direct marketing holds what is processed for it alone; an address also used to deliver orders
  goes in another category too.
- `scientific-or-historical-research` and `statistics`: an objection on grounds of the person's
  particular situation (article 21(6)), on every basis but `public-task`, whose task carried out for
  reasons of public interest is the one exception the article makes. Archiving has none.

Special data on `archiving-research-or-statistics` (9(2)(j)) names at least one purpose of article
89(1), so the export can tell research from archiving.

`erasureExemption` claims an exemption of article 17(3) that holds only as far as its own conditions
do, which the rest of the declaration cannot show: `public-health`, for special data on
`health-or-social-care` processed for reasons of public interest in the area of public health
(17(3)(c)), and `archiving-research-or-statistics`, for a category processed for a purpose of
article 89(1) whose objectives erasure would render impossible or seriously impair (17(3)(d)).
Whether they do is the controller's to judge; the claim is what makes `forget` keep the category.
An exemption that rests on the basis or the condition alone, a `legal-obligation` or a
`public-task`, data on `public-health` or on `legal-claims`, needs no claim.

Each of these does not compile, and the app refuses to start on it: special data on
`archiving-research-or-statistics` without a purpose of article 89(1); `erasureExemption` on
`consent`, `public-health` without special data on `health-or-social-care` or `public-health`, or
`archiving-research-or-statistics` without a purpose of article 89(1); and a category an exemption
keeps past a forgetting that is processed for `direct-marketing`, which an objection must stop.

### Changing the declaration

A category's retention, basis, condition or claim can change at any time, and so can
[`runtime.personalData.retention`](#inactivity), the default category's. What keeps data for longer
applies at once, to everyone. What keeps it for less destroys nothing until you accept it, since a
key destroyed never comes back: a typo in a retention, or a basis edited in a refactor, would take
with it what the law asks you to keep.

Each database keeps the declaration it last accepted, in `bounda_accepted_declaration`. While the
code declares something else, data is destroyed only when both allow it: the retention waits for the
later of the two ends, and a forgetting, one the [forget ledger](#what-the-runtime-does-with-it)
applies again after a restore included, keeps what either exempts. A start compares them, category
by category:

| The change | What happens |
| --- | --- |
| Keeps as long or longer, under as many exemptions | accepted by the start |
| Of a category nobody holds a key in, or of the default one before any event is stored | accepted by the start, and waits once an instance of the previous code, still running, stores some |
| A shorter retention, such as `6y` to `30d` | waits |
| An [exemption](#categories) dropped, such as `legal-obligation` to `contract`, that keeps the category past a forgetting, an [objection](#after-an-objection) or [the tenant's](#forgetting-a-tenant) | waits |
| Keeps longer in one way and for less in another | the longer part is accepted by the start, and the rest waits |

Months against days are compared by their shortest and longest, so `1mo` to `30d` waits too. A start
that leaves something waiting logs a warning that names the categories, and
[`bounda status`](/reference/cli/#bounda-status) lists them. See what waits and whose data it would
destroy, writing nothing, and accept it:

```bash
bounda personal-data changes
bounda personal-data changes --apply --actor ops-ana
```

```
declared to keep less than the database accepted; nothing is destroyed for it until bounda personal-data changes --apply
  invoices  kept 30d instead of 6y, no longer kept past a forgetting on request, an objection or the tenant's (in force since 2026-03-01T00:00:00.000Z)
    once accepted, destroys the data of 12 persons now, telling customer.billing.stripe of 9; that of 2 restricted persons once their restriction is lifted
```

`app.personalDataChanges()`, `app.previewPersonalDataChanges()`, which counts, and
`app.acceptPersonalDataChanges()` do the same from code, on every client, so a Worker can answer
them too:

```ts
const waiting = await app.personalDataChanges();
// [{ category: "invoices", acceptedAt: "2026-03-01T00:00:00.000Z",
//    retention: { accepted: "6y", declared: "30d" },
//    erasedBy: ["requested", "objection", "tenant"], moved: null }]
const { changes, behind } = await app.previewPersonalDataChanges();
// [{ ...waiting[0], persons: 12, restricted: 2,
//    recipients: [{ port: "customer.billing", persons: 9 }] }]
await app.as("ops-ana").acceptPersonalDataChanges();
```

- **The count is of the next passes.** It leaves out whose data goes later, as their retention ends
  or they are forgotten. For a field moved, it counts whoever loses its values once they move: whose
  key of the category they go to was forgotten, or is past its retention. It reads every person the
  database holds, so call it before accepting, not
  on every request; and while `behind` is above `0` the worker has that many events to read before it
  knows when each person was last active, so the numbers may change.
- **Accepting destroys nothing itself.** The worker's next passes do, as they would for any
  retention that ended: each key goes with a `PersonalDataForgotten`, with `reason: "retention"`,
  and the recipients of what it held are told. What a forgetting kept goes named in `expired`. A
  [restricted](#restricting-processing) person is left alone until the restriction is lifted.
- **Accept once the new code runs everywhere.** An instance of the previous code goes on keeping what
  it declares, and one that starts after you accepted makes the database accept its longer
  declaration again, so the change waits once more. Nothing is lost either way.
- **Each database accepts on its own.** `--all-tenants` goes through every tenant that holds
  personal data. A [frozen](#freezing-a-tenant) tenant accepts nothing, and rejects with
  `TENANT_FROZEN`.
- **A restore does not bring an earlier one back.** The forget ledger keeps every declaration
  accepted, by you or by a start, so a copy of the database takes the last one as it starts: what you
  accepted is not asked again, and what earlier code widened since waits again. While that cannot be
  read of the ledger, or the database cannot take it, nothing is destroyed: an app does not start,
  and one that runs rejects a `forget` and leaves the retention for later. What you accept is
  recorded there first: when the ledger does not take it, the call rejects with
  [`FORGET_LEDGER_UNAVAILABLE`](/reference/errors/#codes) and nothing is accepted. Without a ledger,
  [what the copy accepted](/reference/limitations/) is in force.
- **Make an objection again once accepted.** One [upheld](#after-an-objection) while the change waits
  keeps what the accepted declaration exempts, until its retention ends. After accepting, call
  `forget` with `objection: true` again for whoever objected meanwhile.
- **A field's category is part of it.** The database also keeps the category it accepted each
  field in, so a field [moved to a category](#changing-a-category) that keeps less waits as a change
  of its own, listed under the category it moves to with `moved: { from, fields }`, and `moved:
  null` for a change of the category itself.
- **What people are told follows what is kept.** The [export](#exporting-a-persons-data) describes
  each category as the code declares it, and its `keptUntil` and `restrictedUntil` say when the
  runtime forgets what it holds, under both.
- **Forgetting the tenant asks too.** [`forgetTenant`](#forgetting-a-tenant) refuses while a category
  that left `legal-obligation` waits, as it does before the change, unless `despiteLegalObligations`
  says otherwise.

### Changing a category

A category no field is marked in any more is [retired](#retiring-a-category), not removed from the
file.

A field moved to another category, or out of a category into the default one or back, is sealed
anew under the person's key of its new category by the [backfill](#marking-a-field-later), in every
event, process state, scheduled command and dead letter that holds it: the marks changed, so the
worker walks the stream again, opens each value sealed under a category its field is no longer in
and seals it under the right one, as the forgettings since it was written say, a category kept or
forgotten included. From then on forgetting the old category no longer reaches the value, and
forgetting the new one does. A [remembered answer](#remembered-answers) sealed under the earlier
marks, which may quote it, is erased, and a snapshot of its stream is dropped and folded again. A
value no key opens any more, its
person forgotten in its old category, stays as it is: it was forgotten already. Going back to
earlier marks walks the stream again too. An event of a [retired
type](/guides/changing-events/#retiring-an-event-type) has no marks of today to move to: what it
holds sealed stays in the category it was sealed under.

A move to a category that keeps less, `invoices` kept 6 years by law to `contact` kept 30 days on
consent, destroys nothing until you [accept it](#changing-the-declaration), as a shorter retention
does:

```
declared to keep less than the database accepted; nothing is destroyed for it until bounda personal-data changes --apply
  contact  takes customer.InvoiceIssued.address from invoices: kept 30d instead of 6y, no longer kept past a forgetting on request, an objection or the tenant's (in force since 2026-03-01T00:00:00.000Z)
```

- **Until you accept it, the values stay where they were.** The walk leaves the address sealed in
  `invoices`, which lets it go only once `contact` would too: the retention waits for the later end,
  and a forgetting keeps what either exempts. What `contact` holds of its own follows `contact`
  alone, as do the values written since under the new marks.
- **Once you accept it, the values move.** The worker walks back to them and seals them in
  `contact`, as a forgetting or a retention there since says: a person forgotten in `contact`, or
  past its 30 days, loses them.
- **A move to a category that keeps as much needs nothing.** The database takes the field in its
  new category at once.
- **The same holds for any move**: into or out of the default category, out of a [retired
  one](#retiring-a-category), or to a category that replaces one retired with it. An instance of the
  earlier code still running keeps writing the field where its code marks it, and one that starts
  again takes nothing back of what waits.
- **A field renamed in the same deploy waits too.** A field an event, a command or a process state
  gains while it loses one the database accepted is taken to hold what that one held, as an
  [upcast](/guides/changing-events/) may have renamed it: its move waits, and is listed under its new
  name.
- **A read model's column does not move with the field.** It is sealed in the category the read
  model marks it in, which a forgetting goes by while the move waits, and a rebuild projects it again
  from the event.

A category a deploy adds is one the previous code does not know while the deploy rolls across
instances, so it cannot tell whether the new code keeps a key given in it. The store records every
category a key was ever given in, and every category a write it holds names: a restriction and its
lifts, a forgetting of a person or of a tenant, a redaction, a disclosure, a recipient's
declaration, one that waits in the tenant key store's record while the tenant is
[frozen](#freezing-a-tenant) included, and an entry of the forget ledger. An instance reads that
record when it starts: a category recorded then that the app neither declares nor retires refuses the start, as
[below](#retiring-a-category), and one recorded after the start is the new code's. Its keys are never taken by the previous code: a forget of a
person as a whole, and a tenant's forget whatever `despiteLegalObligations` says, fails with
[`SCHEMA_AHEAD`](/reference/errors/#codes) (`CategoryAheadError`, naming the category), forgetting
nothing; a reaction's `forget` tries again every `dispatcher.backoff.baseDelay`; the
[retention](#retention) holds the person to try again later and keeps what a forgetting kept in
that category; the forget ledger's reconciliation waits for the new code to forget again what
it forgot in that category, and a lift of a person's restrictions for it to commit first a change
of them the ledger holds in that category, all spending none of their attempts. A forget of other categories goes
ahead. Once the new code runs on every instance, the forget goes through: roll forward, never back.

### Retiring a category

A category the app no longer collects anything in still holds what it collected: values sealed in
events, kept by a forgetting under an exemption, or told to recipients. Retiring it keeps its whole
declaration, its basis, retention, purposes, contents, sources and exemptions, with `retired: true`:

```ts
// bounda.personal-data.ts
export const categories = {
  loyalty: {
    basis: "consent",
    retention: "730d",
    purposes: ["Run the loyalty programme"],
    holds: ["identifiers", "purchases"],
    sources: ["data-subject"],
    retired: true,
  },
  // …
} satisfies PersonalData.Categories;
```

- **Nothing new goes in it.** A retired category leaves `PersonalCategoryName`: a field marked in
  it with `personal` or `.personal`, an [automated decision](#categories) on it, a
  [recipient](#recipients) declared for it and a port whose
  [`returnsPersonalData`](/guides/calling-the-outside-world/#personal-data-a-port-returns) names it
  do not compile, and
  the app refuses to start on them, recording nothing, for a project that skipped the type check:
  `<field> is marked personal in the category "loyalty", which bounda.personal-data.ts retired: mark
  it in a category in use`. `retired` takes `true` or nothing.
- **What it holds is kept as it says.** Its [retention](#each-category-for-its-own-time) forgets
  each person's key in its time, its exemptions keep it past a forgetting, and `forget`, `restrict`
  and `unrestrict` take its name, as [`expectForgotten`](#in-tests) does: those name a category as
  `PersonalCategoryName | RetiredPersonalCategoryName`, both from `@bounda-dev/core`, and so does
  every runtime event, export and record that names one. The [export](#exporting-a-persons-data)
  and the tenant export describe it with `retired: true`, and `bounda personal-data inventory`
  prints it as `loyalty (retired)`.
- **A port keeps being told to erase it.** A recipient that named it leaves it out of
  `categories` once it is retired, and the store keeps it in the port's declaration all the same: a
  port [declared late](#recipients-declared-late-renamed-or-removed) is still presumed to hold it of
  every person whose data existed then, so a forgetting and the end of its retention keep telling
  the port to erase it. A port recorded as receiving it is told as any recorded one is.
- **What moved out of it.** A field moved from it to a category in use is sealed anew there by the
  [backfill](#marking-a-field-later), as for any move, once [accepted](#changing-a-category) when
  that category keeps less: once the walk catches up, what the retired category holds is what a
  forgetting kept, what a move that waits left there, and what events of [retired
  types](/guides/changing-events/#retiring-an-event-type) sealed in it.

The entry stays in the file for good, as a retired event type's module does. The store records every
category a key was given in and every category a write it holds names, [as
above](#changing-a-category), and an app, a [rebuild](/guides/deployment/#rebuilding-a-read-model),
a `bounda forget-ledger prune` and a `bounda forget-ledger stranded` refuse to start on a database
that recorded one the file neither declares nor retires, with a `ConfigurationError` that names
each, forgetting nothing:

```
bounda.personal-data.ts neither declares nor retires categories the store has recorded: "loyalty". Newer code may declare them, or this code dropped them: deploy that code, or declare each again, its whole declaration with retired: true, which keeps what was marked in it under its retention and exemptions
```

An app refuses the same way a category that an entry of the [forget
ledger](#what-the-runtime-does-with-it) names and the database has yet to read: the ledger is kept
outside the database, so a forgetting or a restriction newer code recorded there before its commit,
or one a restore took back, would record its category only once the reconciliation applies it. The
message names them apart, `categories the forget ledger names in entries the database has yet to
read: "marketing"`. Every start reads those entries, so it reads the ledger twice; when it cannot,
it checks once its reconciliation has read the ledger, or, for a frozen tenant, at the thaw.
`applyAgain` (`bounda forget-ledger apply`) refuses with a `ValidationError`, before it applies
anything, an entry that names a category the app neither declares nor retires.

This code cannot tell a category it dropped, whose keys forgetting at once would destroy before
their retention and past their exemptions, from one that newer code in a rolling deploy declares and
keeps. A category the store never recorded, which no key and no write it holds ever named, may be
deleted from the file. A [retired event type](/guides/changing-events/#what-a-start-refuses)
whose recorded marks seal in a category the file neither declares nor retires is refused the same
way.

## In a command's payload

A command is stored too when it waits: dispatched with `delay`, retried by the scheduler after a
failure, or dead-lettered once it gives up. A command that carries personal data marks its payload
the same way, with `personal` and `person` from its own `PayloadArgs`:

```ts
// app/domain/customer/commands/remind-customer.ts
import type { Command } from "./+types/remind-customer";

export const payload = ({ z, personal, notPersonal }: Command.PayloadArgs) =>
  z.object({ customerId: notPersonal(z.string()), email: personal(z.email()) });
```

Wherever the command is stored, the marked fields are encrypted with the key of the person it
names, the aggregate's id or the field marked `person`, and [`forget`](#forgetting-a-person)
cancels it. A command dispatched at once is never stored, so the marks change nothing for what it
stores; `person` still says whom it touches, which [restricting their
processing](#restricting-processing) goes by, so a command may mark a `person` field alone. So
may an event: it then names its person as one with personal fields does, for the
[export](#exporting-a-persons-data), and is refused with `ValidationError` when that field is
empty. The
handler reads `command.payload.email` as a `string`, never `null`: a command whose person is
forgotten never runs. A query's `PayloadArgs` has no `personal`, since a query is never stored.

A command scheduled before its fields were marked is sealed in place by the
[backfill](#marking-a-field-later), and `forget` finds it from then on.

A command stored under a former name or in an older shape, which its
[upcasters](/guides/changing-events/#scheduled-commands) bring up to date when it runs, is judged
in the shape it takes now wherever its personal data counts: its upcasters run over its payload,
opened, and its person's data is what the command's `payload` marks now, with every field a value
sealed for a person feeds, under the category that value's envelope names, a field the values of
several persons feed counting as each one's. So a
[person's export](#exporting-a-persons-data) and a tenant's hand it out under its current name and
in its current shape, a [redaction](#correcting-a-persons-data) cancels it, or removes its letter,
when a field so judged holds the old value, and the [backfill](#marking-a-field-later) rewrites it
in that shape, sealed. Nothing of the person's is left out for want of an answer: where its
upcasters throw, every field it holds in the clear counts as personal, in the shape it was stored
in, as a redaction counts one newer code stored, which an export refuses with `SCHEMA_AHEAD`; and
where they cannot tell which fields a sealed value feeds, it counts as feeding every one.

## In a process's state

A [process](/guides/reacting-to-events/) keeps its state in the lifecycle events of its own
stream, so a state that holds personal data marks it the same way, with `personal` and `person`
from its `StateArgs`:

```ts
// app/domain/signup/processes/onboarding/index.ts
import type { Process } from "./+types/index";

export const config = ({ events }: Process.ConfigArgs) => ({
  startedBy: [events.signup.SignupStarted],
  completedBy: [events.signup.SignupConfirmed],
});

export const state = ({ z, deadline, personal, person }: Process.StateArgs) =>
  z.object({
    customerId: person(z.string()).nullable().default(null),
    email: personal(z.email()).nullable().default(null),
    reminder: deadline(),
  });
```

Every lifecycle event that carries the state stores its marked fields encrypted with the key of
the person the state names: the field marked `person`, or, when none is marked, the instance's
id while a personal field holds a value, as an event's aggregate id is. A state learns whose it is
in a later step, so it starts naming nobody: its `personal` and `person` fields default to `null`,
and the app does not start otherwise. While its `person` field is `null` it names nobody, and a
step that sets a personal field with nobody named fails with `ValidationError`, as a terminal
error. A personal field holding `null` holds nothing of theirs and is stored as it is.

Once the person is forgotten, those fields read as `null` and the instance carries on: its
handlers and deadlines run on the rest of the state, and the types say so, `string | null` for
`email` whatever its schema. The schema takes `null` for a personal field too, so a handler may
clear one itself. Only the marked fields are encrypted, never the whole state, which would leave
an instance unable to go on once its person is forgotten.

The rest follows from the stream: the [export](#exporting-a-persons-data) lists the lifecycle
events that name the person, with the fields of the state they carry; while their processing is
[restricted](#restricting-processing), a step of the instance is refused before its handler runs;
and a step that fails has its error text encrypted with the keys of the person its event names,
or else of the one the state names, which covers a deadline. When the event names one person and
the state another, the [dead letter](/guides/dead-letters/#what-a-letter-holds) names both, the
state's as `statePerson`, and its text is encrypted under the keys of each, one inside the other:
the step read the state, and a handler's error may quote it. Forgetting either leaves the text
unreadable, and the export, a restriction and a redaction of either reach the letter. So does
everyone else whose data the step read, as the aggregates the commands it dispatched loaded: the
letter names them in `readPersons` (see [someone else's data](#someone-elses-data)). A lifecycle
event written before its state marked its fields is sealed in place by the
[backfill](#marking-a-field-later), and so is a letter filed before: its text is sealed under the
person the state of its instance named when the step failed too. Where the event that instance is
found by cannot be read, its upcasters or its `correlate` throwing, the letter names no state
person, and the worker logs `the instance of a process letter could not be found; its state's
person is not named`.

A state's [upcasters](/guides/changing-events/#a-processs-state) run on it after it is decrypted,
as an event's do, so one that reads a personal field must take `null` there too: the start
[refuses](/reference/conventions/#what-boot-refuses) one it can tell throws on it, under the name
the stored state holds the field by as well, as `email` for an upcaster that makes `contact` of it.
Everything else reads the state in its current shape: the backfill writes it so, the export names
its fields so, and [`redact`](#correcting-a-persons-data) takes them by those names, whether the
backfill has reached the state or not, under a key the process had before a
[rename](/guides/changing-events/#renaming-an-aggregate-or-a-process) too. A
[retired](/guides/changing-events/#retiring-an-aggregate-or-a-process) process has no shape of now:
its state is read in the shape it was stored in, by the [marks the store
recorded](#marking-a-field-later).

## What the types say

Whoever writes the event, the command handler through `events.customerRegistered({ email })`,
passes what the schema takes: a `string`. Whoever reads it, `begin`, `evolve`, a policy, a
projection, a process, sees `string | null`: the value, or `null` once the person is forgotten, or
once the field is [redacted](#correcting-a-persons-data). So does a process handler that
reads a personal field of its own state.
The `null` reaches the state too, so the `begin` above gives the customer an `email` of
`string | null`, and a command handler that reads `state.email` handles the case. A field
marked `.optional()` reads as `string | null | undefined`: absent, or forgotten.

An [upcaster](/guides/changing-events/) runs on the payload after it is decrypted, so one that
reads a personal field of an old shape must take `null` there too: the start
[refuses](/reference/conventions/#what-boot-refuses) one it can tell throws on it.

## Marking a field later

A field marked after events were written finds those events holding it in the clear, and naming
nobody. The runtime fixes that in the background: the worker walks the whole stream from its first
event and seals, in place, each value a field marked now holds in the clear, with the key of the
person the marks name, who becomes the event's person. Then it does the same for the payloads of
scheduled commands and dead letters, and for the error text of a policy's or a process's dead
letter that failed before the marks, whose work names someone now. From then on `forget`, the
[export](#exporting-a-persons-data) and [restricting](#restricting-processing) reach that data as
if it had been marked from the start. Nothing to configure, nothing to run: it starts when an app
whose schemas mark anything starts, and the lifecycle events of a process, whose state marks its
fields the same way, are part of the stream it walks.

It walks once per set of marks. Its position is kept under a fingerprint of every mark of the
registry, so adding, removing or moving one walks the stream again from the start, and a restart
with the same marks walks nothing twice. Once it reaches the head it goes through the scheduled
commands, dead letters and remembered answers, and from then on reads what comes after once a
minute: an instance still running the old marks, as in a rolling deploy, writes in the clear for a
while, and what it writes is sealed that much later, the stores included, which the walk goes
through again on each pass for as long as such an instance renews its lease, and once more after.
One instance walks at a time, under a lease kept in
`bounda_checkpoints`; a batch that fails, because the [key wrapper](#where-the-keys-live) does not
answer, say, holds the walk for every instance, 30 seconds and twice as long after each failure in
a row, up to an hour, and the worker logs it.

A person forgotten before the marks were added has no key to seal with, and creating one would make
what their forgetting should have covered readable again. What an event held of them before their
last forgetting is sealed under a key no store keeps, and reads as `null`, as if it had been marked
then; what came after, once they were registered again, is sealed under the key they hold now. A
scheduled command gets the same by when it was scheduled, which its entry keeps, and a dead letter by
when it failed: one written before a forgetting of its person is sealed under a key no store keeps,
one written after under their key, and one that nothing says the time of, a command scheduled by a
version that did not record it, is taken as written before. The text of an error never gets a new
key, as when a handler fails. The worker logs `personal data of persons forgotten before it was
marked is sealed for good; the read models that project it are rebuilt` with the event types, and
[rebuilds](/guides/deployment/#rebuilding-a-read-model) each read model that projects one of them,
unless its view states it holds no personal data: its rows may keep what it projected before the
forgetting reached those fields, in the clear or derived from them, and the rebuild replays the
events with them forgotten. The event types are recorded in the transaction that seals the values,
so a crash in between leaves no read model out, each with a mark drawn for that seal: a read
model's table keeps the marks of the seals it was filled after, so the seals made again once the
stream went back to a copy, which draw other marks, leave none behind either, however many there
are and whichever code makes them. The same marks find a table that went back to a copy filled
before a seal, which no event tells, since neither sealing nor the rebuild after it appends one: a
read model's [database of its own](/guides/backups/#read-models-in-another-database) restored
alone, or the database restored under the running app to a copy taken while the rebuild ran. Every
pass of the worker, and every query or export once it read, compares each table with the one found
past every seal; a query or export that read one gone back is refused, though it was rebuilt again
by the time the read is checked, and the read model is rebuilt again. Until the rebuild is done, a query or export of the
read model is refused with [`READ_MODEL_RESTORING`](/reference/errors/#codes), serving nothing: on
the instance whose worker sealed them at once, on any other that runs the worker from its next
pass, and on one that runs none from its next read. A read runs a slice of the rebuild, as many
events as the worker's, and the worker rebuilds it a few batches a pass; a rebuild under way that
started before the values were sealed starts again from a fresh table, so a read model is served
again once the backfill has sealed the last such value and the rebuild after it is done. No other
read model needs one: sealing changes how an event is stored, never what it reads as. A snapshot
folded from fields in the clear is dropped with the batch that seals its stream, since it names
nobody a `forget` would remove it for, and the next command folds the stream again.

What it cannot seal stays as it was, and the worker says so: a value in the clear in an event whose
`person` field is empty, `personal data written before its marks names no person and stays in the
clear`, with the event types, and a scheduled or dead-lettered command whose `person` field is
empty, `commands stored before their marks name no person and stay in the clear`. An event whose
`person` field changed since it was sealed keeps the person it was sealed for. A person whose
processing is restricted has their data sealed all the same: sealing protects it, and processes
nothing.

An event of a type that marks fields, stored in an older shape that its
[upcasters](/guides/changing-events/) bring up to date, is rewritten in its current one: what it
holds sealed is opened, `null` where no key opens it any more, as the upcasters read it, the
upcasters run, and the fields its schema marks today are sealed under the person it was sealed for,
or else the one its current shape names, before it is written in place with the current schema
version. A field an upcaster renamed or computed is sealed under its name of today, and one it
dropped is gone from the store. Nothing sealed is written back in the clear under a key the current
schema does not declare: a sealed value the upcasters carry there as it was stays sealed as it was,
and a value they make there from one is sealed in the default category; when the upcasters cannot
read an envelope where they expect a value, every such value the stored payload did not hold as it
is counts as made from one. A process's lifecycle event whose [state](#in-a-processs-state) is
stored in an older version is rewritten the same way: the state in its current shape, the event at
the state's schema version. So is a scheduled command or a dead letter of a command that marks
fields, stored in an older version and holding in the clear a value its current shape marks: its
payload in the command's current shape, sealed, each value under the person it was sealed for, or
else the one its current shape names, at the command's schema version, under the name it was stored
under. One whose upcasters throw stays as it was stored, and the worker logs `a scheduled command
stored in an older shape stays as stored, its upcasts throwing; it fails when it runs`: in the
scheduler, it ends in a dead letter when it comes due. One with a field of its current shape that
the values of several persons feed stays as it was stored too, since no one person's key may seal
that field, and the worker logs `a scheduled command stored in an older shape stays as stored, the
values of several persons feeding a field of its current shape; it runs as stored`: its upcasters
bring it up to date when it runs, as before. An event whose upcasters throw stays as it was
stored too, sealed as its marks say there, and the worker logs `an event stored in an older shape
stays as stored, its upcasts throwing; what only its current shape marks stays in the clear until
code that reads it runs` once for it on each instance: the walk seals the rest of the store and
goes back to it once code that may read it runs, on another instance or this one restarted, which
rewrites it as above, its person forgotten meanwhile or not; `caughtUp` waits for it. An upcaster
that throws on what newer code wrote stops the walk before the event instead, as an event newer code
wrote does. While an instance on other marks renews its lease, as one still running the previous
code in a rolling deploy, which may not know the current version, events are left in their stored
shape and sealed as their marks say, scheduled commands and dead letters in an older version are
left as they are, and the walk goes back to the first it left once that instance has stopped;
`caughtUp` waits for it. From then on an instance of the previous code refuses those events, as it
refuses the events a newer deploy writes: roll forward. An event another instance wrote again while
a walk read it, in its current shape or sealed, is never written over: the walk stops before it and
reads it again on its next pass.

An answer remembered under an [`idempotencyKey`](/guides/idempotent-commands/) is sealed under the
marks of its day, which said whom it quotes and in which categories: one sealed under other marks
is [erased](#remembered-answers) by the walk, its key kept taken until it expires.

An event of a [retired type](/guides/changing-events/#retiring-an-event-type), or of a
[retired aggregate](/guides/changing-events/#retiring-an-aggregate-or-a-process), and the state a
lifecycle event of a retired process carries, have no schema left to say what they mark, so the
walk seals what they hold in the clear by the marks the store recorded: every start records, once
per set, what each type it has a module for marks personal, and what the state of each process it
runs marks, in `bounda_event_marks`, and a type or a process keeps those sets once its modules are
gone. A field takes the category
every recorded set that marks it gives it; where sets disagree, the one of the set under which a
walk last sealed the whole store with no instance on other marks running, which the store keeps as
that set's `sealed_through`; where none settles it and a deploy may have left the field in the
clear, the app refuses to start, as [a retired type](/guides/changing-events/#what-a-start-refuses)
says. The value is sealed for the person the
event names, or else the one that set's person field names, or else the one the newest set that
names somebody does; what is sealed already keeps its envelope. An app whose schemas mark nothing
any more, but whose store holds events of types an earlier deploy marked, still holds personal data:
it needs the [key wrapper](#where-the-keys-live) and the [forget ledger](#the-forget-ledger) as one
that marks fields does, and refuses to start without them, saying `The store holds events of types
an earlier deploy marked personal() or person(), so runtime.personalData.forgetLedger is required`
of the ledger and `The registry marks personal fields, or an earlier deploy did for events the store
holds, so runtime.personalData.keyWrapper must wrap their keys` of the key wrapper.

`app.getLag()` reports where the walk stands, `personalDataBackfill: { position, caughtUp }`, `null`
for an app that marks nothing: `caughtUp` once the walk has sealed the stream up to its head and
every scheduled command and dead letter as the marks of now say, which is when an export or a
`forget` reaches everything; what is written after is sealed as it is written, and an instance
still on older marks makes it `false` again until the walk has sealed what that instance wrote. The worker logs `personal data written before its marks is sealed` with what it
sealed once the walk catches up, and each batch it seals is a [`bounda.backfill`
span](/reference/observability/). When retention is configured, a person an event names only once
it is resealed has that event recorded as their last activity, so the [retention](#retention) forgets
them in their time.

### Renamed event types

An event type [renamed](/guides/changing-events/#renaming-an-event-type), or one that
[took others in](/guides/changing-events/#merging-event-types), is one type for its personal data,
under every name in its `formerly` and its `merged`. Its events stored under any of them are read,
sealed by the backfill, forgotten, exported, restricted and redacted as its events of today. The
sets of marks a start recorded under any of its names are its own: the walk seals what a
[retired](/guides/changing-events/#retiring-a-renamed-type) renamed type holds in the clear by
every set of its names, and a renamed type keeps its upcast module, with only `formerly` and
`merged`, when it is retired, or the sets recorded under its other names would belong to no type.

The marks name an event by the identity the store recorded for its names at the first start that
knew them: the first name of its `formerly` then, or its own name without one. Every later start
keeps it, so no rename changes what is sealed under them, not the first or a later one, not
reordering `formerly`, not renaming the event back to a name it had: an answer
[remembered](#remembered-answers) before the rename replays after it, even from an instance of the
code before it, and the rename does not walk the store again, since that instance takes the same
walk. A [merge](/guides/changing-events/#merging-event-types) walks the store once more, and while
code from before it runs, neither the walk nor a redaction writes an event in its current shape:
that code reads the events stored under each merged name as a type of its own, in its own
versions. A merged name never names the marks. Merging into it a type that marked personal data
names the marks otherwise, once: the answers remembered before are erased, as after any change of
marks. Merging into a new name with `merged` alone names them after that name,
so to keep the answers of one of the types, list it in `formerly` instead. A new upcaster walks
again, as it always does.

A target of `redact`, and an entry of the [forget ledger](#the-forget-ledger), may name an event by
any name it was stored under, and its aggregate or process by any name it had: an export taken
before a rename or a merge names them so, and `redact` reaches the event by them. What a
redaction records names each event by the type it was stored under, and its stream by the name the
store keeps it under, so code from before the rename or the merge, an instance of a rolling deploy
or one started on a backup, finds it: the `events` of its `PersonalDataRedacted`, the read models
whose scrub it schedules and its entry in the ledger. What the app hands out names the current
type, aggregate and process: a
`PersonalDataRedacted` as policies, projections and [recipients](#recipients) receive it, a
tenant's export and
[`bounda forget-ledger stranded`](/reference/cli/#bounda-forget-ledger-stranded-and-bounda-forget-ledger-apply).

## Forgetting a person

```ts
const forgotten = await app.forget("c-42");
await app.catchUpReadModels({ through: forgotten });
```

`forget` is on every `BoundaClient`: the app, the Durable Object through `connect`, the `bounda`
context of React Router. A client bound with `as` records who asked on `PersonalDataForgotten`, in
`metadata.actor`, and so on `ProcessingRestricted` and `ProcessingRestrictionLifted`. In one transaction it deletes the person's keys, but those an
[exemption of article 17(3) keeps](#categories), cancels the scheduled commands that hold their data, removes
the dead letters of those that gave up, and appends `PersonalDataForgotten` to the stream
`bounda:<personId>`: the runtime's own aggregate, `bounda`, has one stream per person it forgot.
Its payload is `{ personId, reason, whole, categories, retained, expired, fingerprints,
cancelledCommands, removedDeadLetters }`:

- `reason` is `"requested"` for `forget`, `"objection"` for `forget` with
  [`objection`](#after-an-objection), and `"retention"` when the [retention](#retention) forgot
  them. A forgetting a [forget ledger](#backups) commits again keeps its id, its time and its
  reason.
- `whole` is `true` when the person was forgotten as a whole, and `false` for
  `forget(person, { categories })` or a category's retention, and for a forgetting committed again
  from the [ledger](#backups) that kept a key given to the person after it: that key's category is
  then not among `categories` either.
- `categories` are the categories forgotten, every one but those `retained` when `whole`;
  `retained`, those an exemption kept; `expired`, those kept at an earlier forgetting whose
  retention ended now.
- `fingerprints` names the keys it covered, destroyed or retained, by their check value, which
  opens nothing; none for a person who held none.
- The rest are the ids and types of what went, the only record of commands that never became
  events.

`forget(person, { categories })` forgets those categories alone: their keys go, and so do the
scheduled commands, dead letters and snapshots that hold data sealed under them, while the
[remembered answers](#remembered-answers) sealed under them are erased; the rest of the person's
data, and what holds it, stays. Naming a category the app does not
have, or none, is refused with `ValidationError`. It resolves like a command, with the event's
position, so `catchUpReadModels({ through })` waits for the read models that handle it, and the Durable Object's `forget` and the one in React
Router's `bounda` context wait for them themselves unless `consistency` is `"eventual"`. A person
without a key is forgotten all the same, since a read model may hold what their events carried in
the clear, and forgetting twice appends twice. An empty id is refused with `ValidationError`.

From then on every personal field of theirs reads as `null`, in every event, however old, but
those of a category an exemption kept. A person registered again gets fresh keys;
their old events stay unreadable. A command running
when `forget` commits stores nothing it decided on their data, nor anything sealed under the key
`forget` removed: the state it loaded remembers the key each person's data was read under, its
events name the key they seal each person's fields under, and the store appends them only while
every one of those people still holds that key, checked in the append's own transaction. A
`forget` that commits first makes the append fail with
[`ConcurrencyError`](/reference/errors/), as on a stream that moved, even when another command
gave the person a fresh key meanwhile; the retry decides on the state without their data, and
seals what it writes of them under their fresh key, as for someone registered again.

A scheduled command already running when `forget` comes writes nothing: its claim is gone, so
neither its events nor a dead letter are stored, though its handler may have run. One that a
`forget` misses, stored in the instant between reading the key and the key going, is sealed under
a key no one holds: it is dropped when it comes due, unrun, and the worker logs `scheduled command
dropped: its person was forgotten`. The [dead letters](/guides/dead-letters/) list shows a
scheduled command's payload with its fields opened.

A [snapshot](/concepts/long-streams/#snapshots) holds the state with the person's fields opened,
sealed under the [database's key](#three-keys-deep) alone, so the same transaction removes every
snapshot whose state carried a field of theirs under a key that goes or is kept; each one names the
people it holds and the key it read each one under, and none is written for a person who no longer
holds that key in force. The next command on such an aggregate folds it from its first event, with
the fields forgotten, and the snapshot after it holds them as `null`.

The message of an error a handler throws may quote a personal field it read, of any category, so a
[dead letter](/guides/dead-letters/#what-a-letter-holds) keeps the message and the stack encrypted
under every key the person its work names holds, one inside the other, and forgetting any category
of theirs leaves the letter in place with them reading as `null`. The keys are those the work read their data under: a person forgotten while the handler
was failing, and given a fresh key before it gave up, has the text encrypted under a key nobody
keeps, so it reads as `null` too instead of opening under the fresh key; the stream's `ScheduledCommandFailed` and `ProcessFailed` name the error's class and code
and never its text, and so does the last error the inbox and the scheduler keep of a claim.

The runtime's own log lines and spans carry no error's text: an error is logged and traced by its
class, its code and the ids of what failed, and the line that files a dead letter names the letter,
whose text `app.deadLetters` opens for as long as the person is not forgotten. Only
[`runtime.telemetry.errorText: "include"`](/reference/observability/#error-text), or
`BOUNDA_ERROR_TEXT=include`, puts the message and the stack there, in the clear, out of `forget`'s
reach: keep it to development. A React Router app logs what its requests throw by the same rule
once `app/entry.server.tsx` exports Bounda's `handleError`
([logging errors](/guides/react-router/#logging-errors)); without it, React Router logs every
message and stack.

What `forget` does not reach is text your code writes elsewhere and data left unmarked: your logs
keep whatever you wrote to them, an event's payload written in the clear, with the data in a field
you did not mark, stays readable, a command's payload left unmarked is stored as it came, and the
error of work that names nobody, such as a deadline of a process whose state names nobody or a
scheduled command whose payload marks nothing, stays in its dead letter in the clear. Log and throw with ids, not the data itself,
and mark every field that holds it. A letter retried or discarded keeps its text, sealed or not,
until it was resolved longer ago than
[`runtime.deadLetters.retention`](/guides/dead-letters/#keeping-resolved-letters), 30 days by
default. A subscriber's last failure, kept in the clear when its
event names nobody, goes once the subscriber got past it, or the app stopped running it, longer ago
than [`runtime.subscriberFailures.retention`](/reference/configuration/#subscriber-failures), 30
days by default.

Nor does it reach the `actor` in the metadata of events, who acted on them (see
[Who acts](/concepts/ids-causation-and-correlation/#who-acts)): it is an id, as a person's id is,
so bind clients with the id of a user or a service, never their name or email.

### After an objection

Article 21 gives the person three objections, which the [export](#exporting-a-persons-data) lists
from each category's basis and [purposes](#purposes-and-exemptions):

| Right | Article | Categories | What the app does |
| --- | --- | --- | --- |
| `objection` | 21(1) | on `public-task` or `legitimate-interests` | weighs it, the processing held with `restrict(person, { ground: "objection-pending", categories })`, then forgets the categories if it upholds it, or lifts the restriction |
| `objection-to-direct-marketing` | 21(2) | for `direct-marketing` | forgets the categories at once: nothing is weighed |
| `objection-to-research-or-statistics` | 21(6) | for `scientific-or-historical-research` or `statistics`, but on `public-task` | forgets the categories it reaches |

Only an objection under 21(1) is weighed, so only it is held pending: `restrict` with
`objection-pending` is refused with `ValidationError`, and does not compile, for a category on
another basis or for `direct-marketing`, since article 21(3) stops that processing with nothing to
weigh and 21(6) leaves nothing but a task in the public interest, which is `public-task`. No
exemption keeps a category for direct marketing past a forgetting, so
`forget(person, { categories })` erases it at once.

Once the app upholds an objection, it forgets with `objection`:

```ts
await app.forget("c-42", { categories: ["census"], objection: true });
```

An exemption of article 17(3) spares data from erasure, but does not let the controller go on
processing what the person objected to: article 21(1) has it stop, but for legal claims. So of a
category an objection reaches, `objection` keeps only what a `legal-obligation` or `legal-claims`
exemption keeps, which the processing objected to does not need, and ends too what an earlier
forgetting kept of it under `public-task`, `public-health` or `archiving-research-or-statistics`.
A category no objection reaches is forgotten as without it. `PersonalDataForgotten` records it with
`reason: "objection"`, which a [forget ledger](#backups) keeps, so a restore forgets again the same.
`bounda forget <person> --objection` does it from a terminal. Whether an objection under 21(1) or
21(6) holds is the app's to decide, and so is telling the person of these rights at the latest in
the first communication, as 21(4) asks.

### Remembered answers

A command dispatched with an [`idempotencyKey`](/guides/idempotent-commands/) remembers what it
answered, so a retry answers the same. That answer is the personal data of the person the command
touches, the one its payload names with `person` or whose aggregate is the person: a rejection's
message may quote anything the handler saw, the state and the payload, of any category. So the
whole of it, the result or the rejection and the fingerprint of the command's payload, is
encrypted under every key that person holds in force, one inside the other, and under one of each
category the payload holds a value of, created when they hold none; a rejection is also encrypted
under the keys of everyone whose data the state it was decided on held, as they were read. An
answer that concerns nobody is encrypted under the [database's key](#three-keys-deep). The key a
caller chose, which may quote someone too, is sealed with the answer, and the answer is filed under
an HMAC of it, under a key derived from the database's. The answer also names the
[marks](#marking-a-field-later) it was sealed under: one sealed under other marks may quote, in the
clear of any key of today, what the marks of today make personal, so a replay of it rejects with
`IdempotentAnswerErasedError`, and the walk of the backfill erases it. An answer kept by an earlier
version, filed under the key itself and in the clear, is erased and filed under the key's HMAC
before the first lookup that misses, so a retry of what it recorded is refused instead of run
again, and by the walk too.

Forgetting any category of anyone an answer names destroys a key it needs: the answer no longer
opens anywhere, in the database or in any copy of it, without being found. `forget` also erases it
in the live store, leaving the key alone, and so does a [redaction](#correcting-a-persons-data) of
the person's data, which may have changed what it quotes. A dispatch under that key then rejects
with `IdempotentAnswerErasedError` (`IDEMPOTENT_ANSWER_ERASED`) and runs nothing until the key
expires: a late retry neither repeats what the command did nor brings back data the person had
erased. Its payload is not compared any more, since its fingerprint went with the answer. Replaying
an answer is processing the person's data, so a [restriction](#restricting-processing) of anyone
it names refuses it, as it would refuse the command, unless the dispatch names a basis with
`processRestricted`. The export hands out the answers remembered of the person in `answers`, and
holds back one that names someone else too, which it may quote (see [someone else's
data](#someone-elses-data)).

## Exporting a person's data

```ts
const exported = await app.exportPersonalData("c-42");
```

`exportPersonalData` is on every `BoundaClient` too: the app, the Durable Object through
`connect`, the `bounda` context of React Router. It answers what the store holds that names the
person, for them to take away, as the right of access and the right to portability ask. It holds
the whole export in memory: for a person with a long history, [stream it](#a-long-history).

```ts
{
  version: 4,
  personId: "c-42",
  exportedAt: "2026-03-01T10:00:00.000Z",
  position: 812,
  laws: {
    gdpr: {
      rights: [
        { right: "access", article: "15", categories: null },
        { right: "rectification", article: "16", categories: null },
        { right: "erasure", article: "17", categories: ["default", "profile", "newsletter"] },
        { right: "restriction", article: "18", categories: null },
        { right: "portability", article: "20", categories: ["profile", "newsletter"] },
        { right: "objection", article: "21(1)", categories: [] },
        { right: "objection-to-direct-marketing", article: "21(2)", categories: ["newsletter"] },
        { right: "withdraw-consent", article: "7(3)", categories: ["newsletter"] },
        { right: "human-intervention", article: "22(3)", categories: ["profile"] },
        { right: "complaint", article: "77", categories: null },
      ],
      withheld: [{ reason: "rights-of-others", article: "15(4)" }],
    },
  },
  categories: {
    default: { retired: false, holds: null, purposes: [], processedFor: [], sources: [],
      retention: "730d", held: true, keptUntil: "2028-02-28T10:00:00.000Z", restrictedUntil: null,
      laws: { gdpr: { basis: null, special: null, criminal: null, erasureExemptions: [] } } },
    profile: { retired: false, holds: ["identifiers"], purposes: ["Run the customer's account"],
      processedFor: [], sources: ["data-subject"], retention: "30d", held: true,
      keptUntil: "2026-03-30T10:00:00.000Z", restrictedUntil: null,
      laws: { gdpr: { basis: "contract", special: null, criminal: null, erasureExemptions: [] } } },
    newsletter: { retired: false, holds: ["identifiers"],
      purposes: ["Send the newsletter they signed up for"], processedFor: ["direct-marketing"],
      sources: ["data-subject"], retention: "730d", held: false, keptUntil: null, restrictedUntil: null,
      laws: { gdpr: { basis: "consent", special: null, criminal: null, erasureExemptions: [] } } },
    invoices: { retired: false, holds: ["identifiers", "purchases"],
      purposes: ["Keep the invoices tax law requires"], processedFor: [],
      sources: ["data-subject", { kind: "third-party", name: "Stripe" }], retention: "6y", held: true, keptUntil: "2032-02-28T10:00:00.000Z", restrictedUntil: null,
      laws: { gdpr: { basis: "legal-obligation", special: null, criminal: null,
        erasureExemptions: [{ exemption: "legal-obligation", article: "17(3)(b)" }] } } },
  },
  automatedDecisions: [
    { name: "payLater", categories: ["profile"],
      logic: "A score of the orders paid on time and the amount asked for",
      significance: "Whether the customer may pay an order a month after it arrives",
      consequences: "Without it, the order is paid when placed", profiling: true,
      laws: { gdpr: { ground: "contract" } } },
  ],
  restrictions: [
    { ground: "accuracy-contested", categories: ["invoices"], since: "2026-02-20T09:00:00.000Z" },
  ],
  recipients: [
    { port: "customer.mailer", implementation: "mailchimp", name: "Mailchimp", country: "US",
      laws: { gdpr: { kind: "processor",
        transfer: { safeguard: "data-privacy-framework", article: "45", regime: "US",
          partialAdequacy: {
            decision: "Commission Implementing Decision (EU) 2023/1795", celex: "32023D1795",
            covers: "organisations in the United States included in the Data Privacy Framework List of the US Department of Commerce",
            condition: "on the Data Privacy Framework List, with an active certification that covers the data transferred, human resources data or other, none of it journalistic material" } } } },
      status: "disclosed",
      categories: [{ name: "profile", laws: { gdpr: { basis: "contract" } } }],
      firstDisclosedAt: "2026-02-01T09:00:00.000Z", lastDisclosedAt: "2026-02-20T09:00:00.000Z",
      declared: true },
  ],
  stores: [
    { store: "tenant-keys", readModel: null, location: "ch",
      laws: { gdpr: { transfer: { safeguard: "adequacy", article: "45", regime: "CH",
        partialAdequacy: null } } } },
  ],
  redactions: [
    { eventId, at: "2026-02-21T09:00:00.000Z", events: [{ id, fields: ["phone"] }] },
  ],
  events: [
    { id, type: "CustomerRegistered", aggregateType: "customer", aggregateId: "c-42",
      version: 1, position: 17, timestamp, data: { email: "ana@example.com", phone: null },
      categories: { email: "default", phone: "default" }, restricted: [],
      redacted: ["phone"] },
    { id, type: "OrderPlaced", aggregateType: "order", aggregateId: "o-9",
      version: 1, position: 40, timestamp,
      data: { billingAddress: "1 Main St", deliveryNote: "ring twice" },
      categories: { billingAddress: "invoices", deliveryNote: "profile" },
      restricted: ["billingAddress"], redacted: [] },
  ],
  scheduledCommands: [
    { commandId, type: "RemindCustomer", executeAt, data: { email },
      categories: { email: "default" }, restricted: [] },
  ],
  deadLetters: [
    { id, kind: "policy", handler: "customer.welcomeOnCustomerRegistered",
      errorMessage: "no mailbox for ana@example.com", errorStack, data: {}, categories: {},
      restricted: ["errorMessage", "errorStack"] },
  ],
  subscriberFailures: [
    { subscriber: "projection:customerDirectory", eventId, eventType: "CustomerRegistered",
      errorMessage: "cannot index ana@example.com", errorStack,
      restricted: ["errorMessage", "errorStack"] },
  ],
  answers: [
    { idempotencyKey: "confirm-7", expiresAt,
      outcome: { rejected: "NotYet", message: "ana@example.com cannot be confirmed yet",
        aggregateType: "customer", aggregateId: "c-42" },
      restricted: ["outcome"] },
  ],
  readModels: {
    customerDirectory: [
      { key: "c-42", data: { email: "ana@example.com" }, categories: { email: "default" },
        restricted: [] },
    ],
    orderSummary: [{ key: "o-9", data: {}, categories: {}, restricted: [] }],
  },
}
```

`version` comes first, the version of the export's format, `PERSONAL_DATA_EXPORT_VERSION` from
`@bounda-dev/core`, so a program that reads exports learns which format it holds before anything
else: a release that changes what a section holds, or adds one, numbers a new version. An export
without it was written before Bounda numbered the format. Version 2 lists each recipient disclosed
data with the transfer [kept with the disclosure](#what-a-disclosure-keeps), once under each
transfer, where version 1 derived it as the export was written. Version 3 says of each category
whether it is [`retired`](#retiring-a-category). Version 4 names the `implementation` of the port
each recipient receives the data through, says what each category [`holds`](#what-a-category-holds),
and keeps apart, in `laws`, what each [law the app is
under](#the-laws-the-app-is-under) says: of the export as a whole right after its `position`, and
of a category, a decision, a recipient or a store in its own.

The export says everything article 15(1) of the GDPR asks besides the data, from what the app
declares, so nothing has to be written by hand next to it:

| Article 15(1) | In the export |
| --- | --- |
| (a) the purposes | each category's `purposes` and `processedFor`, with its `laws.gdpr.basis` and, for special or criminal data, its `special` condition or `criminal` authority beside it |
| (b) the categories of data | `categories`, with what each `holds`, and the category of each field of every record |
| (c) the recipients, and (15(2)) the safeguards of a transfer out of the EEA | `recipients` and `stores`, each with its `laws.gdpr.transfer` |
| (d) how long it is kept, or the criteria | each category's `retention`, `keptUntil` and `restrictedUntil`, and the `laws.gdpr.erasureExemptions` that keep it past erasure |
| (e) the rights to rectification, erasure, restriction and objection | `laws.gdpr.rights` |
| (f) the right to complain to a supervisory authority | `laws.gdpr.rights`, `complaint` |
| (g) the source of data not collected from the person | each category's `sources` |
| (h) automated decisions, profiling included | `automatedDecisions`, with their `measures` on special categories of data |

`categories` describes every category of the app: the kinds of data it
[`holds`](#what-a-category-holds), `null` for the default category, which does not say; its `purposes`, those among them the GDPR has
[rules for](#purposes-and-exemptions), `processedFor`, and its `sources`, none for the default
category; whether the app [`retired`](#retiring-a-category) it, collecting nothing in it any more;
in `laws.gdpr`, its `basis`, `null` for the default category, which declares none, its
[`special`](#special-categories-and-criminal-data) categories of data, the `kinds` among those it
holds that article 9(1) lists, with their condition of article 9(2), and the authority it processes `criminal` data under, each `null` when it holds none,
and the `erasureExemptions` that keep it past their erasure, each with its point of article 17(3),
none when erasure reaches it; how long it is kept after their last activity, its `retention`, `null` when
nothing forgets it for inactivity; whether
the runtime `held` data of theirs in it when the export began, a key of theirs in force or kept; for
them, `keptUntil`, when the retention forgets what they hold of it unless they are active again
before, the earlier of the category's own retention and the default one's, which forgets them as a
whole, and the category's own for one an exemption keeps past it, `null` when nothing forgets it or
they hold none; and, for a category an exemption kept past a forgetting, when what was kept goes,
`restrictedUntil`. While they are [restricted](#restricting-processing), the retention waits
for the restriction to be lifted, as `restrictions` shows, so either date is when it goes at the
soonest. Every record lists the category of each field of its `data` in `categories`. An event's
record holds the fields its type marks now and every other field the store holds sealed for the
person, a field held sealed under the category its envelope names and one in the clear under the
one its marks give: an event of a [retired
type](/guides/changing-events/#retiring-an-event-type) or aggregate, the state of a retired
process, or a field its type no longer marks, still holds their data, and what the marks the store
recorded for it mark is listed as a field its type marks. A scheduled command's record and a scheduled dead letter's hold their payload the
same way: the fields its command marks now, and every other field it holds sealed for the person,
of a command the app no longer has too, each under the category its envelope names.

`laws.gdpr.rights` lists their rights, each with its article and the categories it reaches, `null` for all of
their data, from the basis each category declares: access, rectification, restriction and the
complaint to a supervisory authority always; erasure for every category but those an
[exemption](#categories) of article 17(3) keeps; objection for those processed on `public-task` or
`legitimate-interests` (article 21(1)), an empty list when none is; the objection to direct
marketing for those processed for it (21(2)), and the objection to research or statistics for those
processed for `scientific-or-historical-research` or `statistics` on any basis but `public-task`
(21(6)), each only when it reaches one; portability for those on
`consent` or `contract`, or whose special data rests on `explicit-consent` (article 20(1)(a)), the
withdrawal of consent for those on `consent` or whose special data rests on `explicit-consent`
(article 7(3)), and human intervention for the categories of an automated decision on a `contract`
or `explicit-consent` (article 22(3)), each only when it reaches one. `automatedDecisions` are the
decisions [`bounda.personal-data.ts` declares](#categories) on a category they hold data of, with their
`measures` when they declare them and their `ground` in `laws.gdpr`.

`restrictions` are the [restrictions](#restricting-processing) the person asked for and has not had
lifted, one per ground, with the categories each covers, `null` for the person as a whole, and
since when; a lift announced is among `events`, as `ProcessingRestrictionLiftAnnounced` with
`liftsAt`. Restricted data is still in the export, since the right of access holds: every record
says in `restricted` what of it a restriction covers, the fields of `data` of a restricted
category, or kept under an erasure exemption, or every one for a person restricted as a whole, and
`errorMessage` and `errorStack`, or an answer's `outcome`, while any restriction holds, since an
error's text or a rejection's message may quote any of their data.

`recipients` are the [recipients](#recipients) of their data, as `recipientsOf` lists them: each
one disclosed data of theirs, presumed to hold it, or declared for a category of theirs, with the
categories concerned and their basis, its country and, in `laws.gdpr`, its `kind` and the
`transfer` sending it data is, `null` inside the European Economic Area: its safeguard, or
`adequacy` for a country an adequacy decision covers whole, the article it rests on, the legal
regime the data goes to and, when the safeguard names a [partial adequacy
decision](/reference/configuration/#partial-adequacy-decisions), that decision as
`partialAdequacy`, as article 15(1)(c) asks.

`stores` are the stores the app keeps out of the jurisdiction `storage` declares and of the
European Economic Area, as article 15(2) asks: a read model that holds personal data
(`read-model`, with its name), the master key, the tenant's key, or the forget ledger, with its
`location` and, in `laws.gdpr`, the `transfer` keeping it there is: the `safeguard` that allows it,
or `adequacy` for a country an adequacy decision covers whole, the `article` it rests on, the
`regime`, the legal regime the store is under as
[`regimeOf`](/reference/configuration/#data-location) names its location: a store in `"fedramp"` is
under `"US"`, and `partialAdequacy`, the partial adequacy decision it rests on or `null`. It is
empty while every store is kept where `storage` is. See [stores in another jurisdiction](#stores-in-another-jurisdiction).

`redactions` are the [redactions](#correcting-a-persons-data) of their data, in the order they
were made, each with the id of its `PersonalDataRedacted`, when, and the events and fields it
sealed, named as the code that exports reads them
([across releases](#redactions-across-releases)), never a value: every event says in `redacted` which fields of its `data` a redaction
sealed, and those read `null`.

`position` is the head of the stream when the export began. `events` are every event up to it that
names the person, by its field marked `person` or its aggregate's id, in position order, the events
of their own stream `bounda:<personId>` included; `data` holds
the fields marked `personal` of that event, opened, and nothing else of its payload, so an event
without such fields has an empty `data`. A process's lifecycle event names the person [its state
names](#in-a-processs-state), and its `data` holds the personal fields of that state. `scheduledCommands` are the commands waiting to run
whose payload holds personal fields of theirs, with `commandId` the id the dispatch answered or,
for one the runtime scheduled itself, the scheduler's key, each with the same `data`, under its
command's current name and in its [current shape](#in-a-commands-payload).
`deadLetters` are the handler runs that gave up and name the person: work about them or that read
their data, whose `errorMessage` and `errorStack` are encrypted with their keys and come out
opened, and the scheduled commands whose payload holds their fields, with its `data`.
`subscriberFailures` are the last failures of the subscribers on an event that names them, or
whose delivery read their data, kept with their error text encrypted with their keys (see
[observability](/reference/observability/#error-text)), opened. Text encrypted under someone else
too is held back, as [someone else's data](#someone-elses-data) says.
`answers` are what the commands dispatched with an idempotency key that concern them answered, as
long as each is [remembered](#remembered-answers) and opens, opened, in the order the store files
them. Scheduled commands come in the order of the scheduler's keys, and dead letters in the order
of their ids. After `forget`, the person's events and letters are still theirs, and every field and error text
reads as `null`, as a handler reads it. `readModels` has an entry for every read model with a field marked
[`.person()`](#personal-data-in-read-models): the rows whose person field holds the id, each
with its primary key as `key`, so the person can tell them apart, and its fields marked
`.personal()` as `data`, read through the read model's own storage, which may be another
adapter's, in pages by primary key, so a projection that writes a row meanwhile cannot make
another skip or repeat. An empty id is refused with `ValidationError`.

What the export says of the person holds for all of it: their restrictions, their redactions and
what a forgetting left. The events stop at `position`, and every other store is read page by page
as it stands when its turn comes, each page by a key no write changes, so nothing is skipped or
handed out twice. When the export has read everything, it reads the person's own stream
`bounda:<personId>` again: had they been forgotten, restricted, lifted or redacted since it began,
the marks it read could be wrong. `exportPersonalData`, which has handed nothing out yet, reads
them again, up to `runtime.commands.concurrencyRetries` more times, as a command does, each
reading recorded in the access log; after those it rejects with `ConcurrencyError`
(`CONCURRENCY_CONFLICT`), as a [streamed export](#a-long-history) does at once, and an export
started again reads the person as they are then.

Only what is marked comes out, and that is the limit to know: a field left unmarked is not
personal data to Bounda, so the rest of `OrderPlaced` is the order's and stays out; a read model
without a person field is a view Bounda cannot tell is about anyone, and whatever a port sent out
is at the mailing provider or the search index, which `recipients` names. An app that owes a person
more than their marked fields takes this export and adds what it knows from its ports. An event stored before its
type marked its fields is found once the [backfill](#marking-a-field-later) has sealed it.

### Someone else's data

Article 15(4) asks that the copy not adversely affect the rights and freedoms of others. A field
marked `personal` is the data of the person its event, state, command or row names: the app
declared it so, and the export hands it to them. A field that holds someone else's data, a note
that names a friend, is the app's to model, with an event of that other person's own.

Text the app's code wrote is another matter: an error a handler threw, or a rejection a command
remembered, may quote whatever the work read, and Bounda knows whose data that was. A dead letter's
error text, and a subscriber's last failure's, is encrypted under the keys of everyone whose data
the work read: the person its event names, the one its process state names, those whose aggregates
the commands it dispatched loaded, those whose rows a projection read through its `table`,
sealed or in the clear, and those a [port's answer](/guides/calling-the-outside-world/#personal-data-a-port-returns)
or a raw read named, as below. The
letter names them in `person`, `statePerson` and `readPersons`, the failure in `person` and
`readPersons`. A remembered rejection is encrypted under everyone whose data the state it was
decided on held, those its ports' answers named, and the person the command touches. Each of them finds the record in their
export and in a [restriction](#restricting-processing) or a [redaction](#correcting-a-persons-data)
of theirs, and the text opens only while every one of them holds their keys, so forgetting any of
them makes it unreadable.

A value encrypted under the person alone comes out as theirs. One encrypted under someone else too
may quote them, so the export holds it back: it reads `null`, and its record says which fields, and
why, in `withheld`. A dead letter or a failure holds back its `errorMessage` and `errorStack`, an
answer its `idempotencyKey` and `outcome`:

```ts
withheld: [
  { field: "errorMessage", reason: "rights-of-others" },
  { field: "errorStack", reason: "rights-of-others" },
]
```

The article that asks for each reason is in the export's `laws.gdpr.withheld`, once for the whole
document.

A value that no longer opens, because someone it is encrypted under was forgotten, reads `null`
with nothing held back: there is nothing left to hand over. Whether handing a value over would
adversely affect the other person is the controller's to weigh, and it must never end in refusing
the person everything. To weigh it, `includeWithheld` opens those values, still named in
`withheld`:

```ts
const review = await app.as("dpo").exportPersonalData("c-42", { includeWithheld: true });
```

`streamPersonalData` takes the same option, as do
[`personalDataExportResponse`](/guides/react-router/#exporting-a-persons-data) and
[`bounda personal-data export --include-withheld`](/reference/cli/#bounda-personal-data-export-and-bounda-forget-person).
The [access log](#who-opened-what) records `includeWithheld`, and names, after the person,
everyone else whose data the values it opened may quote; a value opened of someone whose processing
is [restricted](#restricting-processing) is named in its record's `restricted` too. Never hand such an export to the person as
it is: hand them the one without it, and what the controller decided to release.

What a port answers, or a projection reads through `client.raw`, Bounda cannot read, so the code
that has it says whose it is. A port says it in its module's `returnsPersonalData`, required of
every port whose calls answer what can hold text (see [personal data a port
returns](/guides/calling-the-outside-world/#personal-data-a-port-returns)); a projection or a query
says it after a raw read with `client.rawReadOf`:

```ts
export const project = async ({ event, client }: Projection.Args) => {
  const rows = await client.raw.execute({
    sql: "SELECT member_id, name FROM members WHERE referred_by = ?",
    args: [event.aggregateId],
  });
  await client.rawReadOf(rows.rows.map((row) => String(row.member_id)));
  // ...
};
```

`rawReadOf` takes the person ids, and `{ categories }`, those of the fields the read model marks
`.personal()` when left out; one that marks none names them, or it throws `ConfigurationError`, as
it does for a category the app does not have. In
a projection, what it throws is then encrypted under those persons too, under the key a value of
theirs of each category is written under, so one forgotten in it reads as forgotten. In a query,
the access log names them, and a restricted person throws `ProcessingRestrictedError` unless the
query asks with `includeRestricted`; a raw statement over the query's own read model with
`client.unrestricted()` in its `WHERE` reads none of their rows to begin with. What the code does
not declare, Bounda cannot see: text built
from it comes out as the person's, and is the controller's to read before handing an export over.

### A long history

`streamPersonalData` hands out the same export a part at a time, as it reads it, a page of records
at most held at once, whatever the person's history: years of events, many streams, large read
models, on a request handler or a Durable Object alike. It is on every `BoundaClient`.

```ts
for await (const part of await app.streamPersonalData("c-42")) {
  if (part.kind === "header") console.log(part.header.position);
  if (part.kind === "event") console.log(part.event.type);
}
```

The first part is the `header`, everything of the export but its records, and `readModels`, the
read models whose rows follow. Then come the records, a part each, in the order and the sections
of the export: `redaction`, `event`, `scheduledCommand`, `deadLetter`, `subscriberFailure`,
`answer`, and `row`, with its `readModel`, the read models in the header's order. The promise resolves once the header
is read, so a refusal, an empty id or a [forgotten tenant](#forgetting-a-tenant), rejects before
anything is handed out; a later one, the `ConcurrencyError` of a person changed meanwhile, rejects
the reading. A page is read only when the reader asks for the parts that follow, so a slow reader
holds nothing more.

`personalDataExportJson(parts)` writes the parts as the JSON document `exportPersonalData`
answers, the text `JSON.stringify(exported, null, 2)` writes of it, as a `ReadableStream` of
bytes: a body for a response or a file. It reads a part only when the stream is read, and
cancelling the stream closes the parts. When a part rejects, the stream errors where the document
was cut, so whoever reads it finds it is not valid JSON, never a shorter export that looks whole.

```ts
import { personalDataExportJson } from "@bounda-dev/core";

const body = personalDataExportJson(await app.as("dpo").streamPersonalData("c-42"));
await pipeline(Readable.fromWeb(body), createWriteStream("c-42.json", { mode: 0o600 }));
```

The [access log](#who-opened-what) records a streamed export twice, both records with the same
`exportId`: `started` before its header is handed out, and once its reading ends, with how many
records of each kind it handed out by then: `ok` at the end, `failed` when a part rejected, and
`cancelled` when the reader stopped first, as `for await` does on `break` and a response body does
when the client goes away. An export whose reader neither reads to the end nor stops it, a `for
await` left hanging or an iterator dropped, or whose process dies on the way, still has its
`started` record: alone, it says the export may have handed out anything up to the whole.

Every host streams it: the Durable Object through `connect`, as a stream of the parts over RPC;
React Router with [`personalDataExportResponse`](/guides/react-router/#exporting-a-persons-data),
a response a loader returns; and the command line with
[`bounda personal-data export`](/reference/cli/#bounda-personal-data-export-and-bounda-forget-person).

Each store keeps the person an event names in a `person` column, indexed with the position, and
the adapters read by it with `readByPerson`; a scheduled command is found by the `persons` it
carries, and a dead letter by its `person`, its `statePerson`, its `readPersons` or its `persons`,
every one read a page at a time with `listByPerson`. A redaction marks every value it seals for good as such in its
envelope, so each event of a page says itself which of its fields were redacted, and the
redactions are read from the person's own stream a window of versions at a time. `forget` and the
export find those
rows, and the snapshots and remembered answers `forget` removes or erases, through an index, never by
reading every row: PostgreSQL indexes the `persons` column itself, and SQLite, the Durable Object
included, keeps a table of which row names which person, written and removed by the same statement
as the row.

## Correcting a person's data

A person may ask that data of theirs that is wrong be corrected: the right to rectification,
article 16. Events are facts, so the corrected value is a new event of the app's own, and the wrong
one, kept in events that are never deleted, is sealed for good with `redact`, which is on every
`BoundaClient`, next to `forget`:

```ts
const exported = await app.exportPersonalData("c-42");
const wrong = exported.events.flatMap((event) =>
  event.data.email === "ana@old.example"
    ? [{ ...event, fields: ["email"] }]
    : [],
);
await app.redact("c-42", { events: wrong });
await app.commands.correctEmail({ customerId: "c-42", email: "ana@new.example" });
```

`redact` takes the events whose fields hold the wrong value, each as the person's
[export](#exporting-a-persons-data) lists it, its `aggregateType`, `aggregateId`, `type` and `id`,
with the `fields` to seal, so an export record spread with `fields` is a target. Every event type of
the app is one, a [retired](/guides/changing-events/#retiring-an-event-type) type, any of a
[retired aggregate](/guides/changing-events/#retiring-an-aggregate-or-a-process) and one that marks
nothing now included, and so are a process's lifecycle events that carry its state, a retired
process's too,
`ProcessStarted`, `ProcessHandled`, `ProcessDeadlineReached` and `ProcessTimedOut` of the stream
`process:<aggregate>.<process>`, whose fields are its [state](#in-a-processs-state)'s. The types
offer by name the fields each marks `personal` and take any other name too, since a field no longer
marked may still hold the person's data sealed under earlier marks. What `redact` does with each
field depends on what the stored event holds in it:

| The event holds the field | `redact` |
| --- | --- |
| sealed for the person | seals it for good |
| in the clear, where its type marks it now, or, for a retired type or process, where a set of marks the store recorded marks it | seals it for good, as the [backfill](#marking-a-field-later) would have sealed it |
| `null`, where it is marked so | leaves it: there is nothing to seal |
| in the clear otherwise | refuses: `it holds "plan" in the clear` |
| sealed for another person | refuses: `it holds "email" sealed for another person` |
| not at all | refuses: `it holds no "note"` |

A field is named as the export gives it, in the event's current shape, or, for a lifecycle event,
in its state's, and an event the [backfill](#marking-a-field-later) has not yet written in that
shape, stored in an older one its [upcasters](/guides/changing-events/) bring up to date, is reached
all the same: in the same transaction `redact` first writes it in its current shape as the backfill
would, then seals the field there, so it reads, and is listed in the export, as redacted under the
name the export gave.
While an instance on other marks runs, as one still running the previous code in a rolling deploy,
which may not read the current shape, the backfill leaves such an event as it is, and so does
`redact`: it seals for good, in the shape the event is stored in, the stored fields the value comes
from, which the upcasters tell by what each reads as `null`, as after a forgetting. It takes the
fewest: those sealed or marked first, one alone and then together, and only when the field still
holds a value, a field held in the clear that nothing marks, as a whole value the field falls back
to, `value ?? previous`, never as a part of one, as the title of `` `${title} ${name}` ``, nor one
the current shape keeps as a field of its own. It seals the value, as it is stored or as the
upcasters make it over, trimmed or lowercased, rather than a field that guards it, as `consent` in
`consent ? email : null` or in `` consent ? `${first} ${last}` : "anonymous" ``, even where the
value is held in the clear and the guard sealed or marked, every part of a value made of several, a
`true` or `false` among them, and never a field held in the clear that only selects the value or
holds an equal one, which keeps its category. A field that does not hold the value as such, as the
score of `score > 5 ? "high" : "low"` or the code of `CITIES[code]`, is sealed only where nothing
else the event holds moves the field; beside another that does, either may only guard what the
other gives, as in `consent ? CITIES[code] : null`, so `redact` seals neither and refuses, `it
cannot tell which of the fields "address" comes from holds its value`. Once it has the
value, it never takes the guard of what is left, though that still reads as a value: of
`` consent ? `${first} ${last}` : null `` it seals `first` and `last`, of
`consent ? { home: { street, city } } : null` `street` and `city`, and of
`` optIn ? `Hi ${name}` : null `` `name` alone, the guard kept as it was; a redaction that
needs such a field is refused, naming it: `it holds "kind", which "address" comes from, in the
clear`. Then it reads the whole current shape with those fields gone: when another field of it
changes too, as when one stored field gives two, `redact` refuses, `redacting "address" would also
change "phone"`; ask for both, or redact once the deploy has finished and the event is written in
its current shape. A field the current shape marks is reached even where the value it comes from is
still in the clear, and refused where the upcasters make it of nothing the event holds, `its
upcasts make "address" of nothing it holds for the person`, since no seal would make it
unreadable. A field named as an earlier shape held it, as a ledger's entry recorded then names it,
is reached the same way, in that shape, as the [schema version](#redactions-across-releases) the
entry records names it. An upcaster that cannot read as `null` a value sealed for the person
cannot have that value sealed for good beside such an instance without leaving the event
unreadable, so `redact` refuses there, though a guard beside it would empty the field, as
`consent` in `consent ? dob.slice(0, 4) : null`, since sealing the guard would leave the value
readable where it is stored: `its upcasts cannot read "address" once what it comes from is gone`;
once that instance has stopped, the same call reaches it.

A field sealed so stays redacted once its event is read or written in its current shape: the fields
that shape marks that the sealed ones give read as `null` and are listed in `redacted` by the
export, as a whole, `address` of `[street, city].join(" ")` with `street` sealed, and the same
before the [backfill](#marking-a-field-later) writes the event in that shape as after, since the
backfill seals them for good again, under a key made for it and let go at once. A field the shape
does not mark reads as the upcasters make it, as `hasEmail` of `email !== null` reads `false`.
Where the upcasters do not tell which fields those are, as when they read a sealed field only to
decide on another, every field the type marks that they leave `null` counts, and the backfill logs
it as a warning, `the upcasts of an event a redaction reached in an older shape do not tell which
fields of its current shape what it sealed gives ...`, with the event's id and those fields.

A redaction applied again, by a reconciliation or `applyAgain`, never applies some of its fields
and not the others, which would count it applied and leave the rest readable. One that would
change another field so, meets an upcaster that cannot read as `null` what a field comes from, or
cannot tell a field's value from its guard, applies none of them: `applyAgain` answers `reconciled`, and the reconciliation reads its entry
again on every pass, so `bounda forget-ledger stranded` does not list it,
[freezing the tenant](#freezing-a-tenant) is refused while it waits, `status().forgetLedger.waiting`
counts it, and the prune, the app's and `bounda forget-ledger prune`, keeps it past `keepFor`, with
every entry after it; for a [keeper](#keeping-the-ledger-short)'s alarm and a ledger that expires
its entries on its own, the reconciliation copies it under a later time once half of `keepFor` old,
or `keepFor` less `reconcileEvery` when that comes sooner.
This holds while an instance of the previous code
reconciles beside it too: that code leaves the entry where it stands, applying none of it, as
[below](#redactions-across-releases).
Once that instance has stopped, the reconciliation writes the event in its current shape and seals
it in that same write: the fields the entry names, when every one is of that shape, or, named in an
earlier shape, as an entry the previous code recorded names them, the fields of the current shape
they give, those another field gives too included, which it logs as a warning, `a redaction sealed
fields beside those it names, which this code cannot tell from them ...`: an erasure seals what may
hold the person's data rather than leave it readable. The backfill never writes such an event in
its current shape first: it writes nothing until a reconciliation that ran since the instance
started, and since no instance of the previous code runs, leaves no redaction younger than a
minute, `FORGET_LEDGER_GRACE_MS`, which an instance of the previous code may have recorded just
before it stopped, and runs another a minute later until one has. Nor does a redaction found
refused when it was asked, or with nothing of the person's left, hold the backfill back. One whose
fields give fields of the current shape this code cannot tell, it can never apply, as below.

The backfill writes in its current shape only an event of a type that marks a field now. Of a type
that marks none, an event stored in an older shape stays there for good, so a redaction applied
again that would change another field of it, or meets an upcaster that cannot read as `null` what
a field comes from, can never apply whole with this code. It applies the entry's other targets, and the
reconciliation reads it again on every pass, so the prune keeps it as it keeps one that waits,
until code that can settle it runs: code whose upcasters read that value as `null` and make no
other field of it applies it, and code that marks a field of the type waits, as above, for its
backfill to write the event in its current shape. Since nothing it waits for ends by itself, every
reconciliation logs it as a warning, `a redaction the forget ledger holds names a target this code
can never apply ...`, with the person, the entry's id and why, `redact cannot reach the event
<id>: <why>`; `status().forgetLedger.blocked` counts it, and `bounda status` says it; and it does
not hold a [freeze](#freezing-a-tenant).

This code can never apply a target that names its fields in a schema version older than the one
its event is stored in, as one recorded by older code before the backfill wrote its event and kept
by a copy restored after: no upcaster reads the event back into the shape that names them, `it
names its fields as schema version 1 held them, and is stored in version 2 since, which no upcaster
reads back`. Nor one whose fields, named as an earlier shape held them, give fields of the current
shape it cannot tell, `... and which fields of its current shape that gives cannot be told`. Nor one
of a type this code has no module for, as one it retired, named in another schema version than its
event is stored in, where no marks the store recorded tie a field of the event to the person: such
a target is sealed wherever the marks tie the person's data, never by name, and where no marks speak
of any field the event holds, nothing tells which of its values are the person's, so every one
counts, held in the clear too. The reconciliation applies the entry's other targets and logs it as
a warning, `a redaction the forget ledger holds names a target this code can never apply ...`;
`status().forgetLedger.blocked` counts it, and both prunes, the app's and `bounda forget-ledger
prune`, keep it, with every entry after it, while that target's event holds a value of the person's
that a key they hold opens, or one counted so; it holds no freeze, and `applyAgain` answers
`reconciled`. While another target of the entry waits, none of it applies, and it counts in
`waiting` and holds the freeze until that wait ends. Redact those fields again by the names the
export gives them now.

`waiting` and `blocked` count what the last reconciliation of the instance asked left: `null`
before its first, as on a [frozen](#freezing-a-tenant) tenant, where none runs. Each instance
counts its own, and after its start only the one that takes the periodic round, one of the
deployment at a time, reconciles again, so another's may be stale; the warnings come from whichever
ran.

A refusal is a `ValidationError`, `redact cannot reach the event <id>: <why>`, and so is an event
the store does not hold, of another type or that does not name the person; a stream and type the app
knows nothing of is refused as `redact cannot reach <aggregateType>.<type>: the app has no such event
type`, `the app runs no such process` or `it carries no state of the process`; and so are no events,
no fields and an empty id. Anything refused is refused before anything is redacted, and before
anything is recorded but when its transaction refuses it: the transaction checks every target again,
so an event gone or a field moved between the check and the commit is refused there, once the
[forget ledger](#what-the-runtime-does-with-it) holds its intention. That transaction commits the
refusal in place of the redaction, and transactions run one at a time, so no reconciliation applies
the intention after it while the database stands, on any instance; one that applied it first makes
`redact` answer with what it applied, as if it had applied it itself. The refusal is kept until no
ledger the database reads holds the intention any more, pruned or expired: the periodic round
after the prune removes it then. The refusal then withdraws
the intention in the ledger before it is told, so no reconciliation applies it after a restore
either, nor `applyAgain`: an entry that redacts no event, a millisecond after the intention's time,
under its id followed by `:refused`, which neither the prune nor a ledger that expires its entries
on its own lets go before the intention, and which the [tenant export](#handing-a-tenant-back)
shows among the ledger's entries. No id the app gives ends that way: one an `ids` given to
`createApp` ends so with is refused with `ConfigurationError`. When the ledger does not take the
withdrawal, offered a few times a short and growing wait apart, `redact` fails with
[`FORGET_LEDGER_UNAVAILABLE`](/reference/errors/#codes) instead, with `refusal` set to why it was
refused: the redaction stays refused while the database stands, but a reconciliation after a
restore from a backup taken before the refusal may apply it, and calling `redact` again does not
withdraw it, since each call is a redaction of its own, under an id of its own.
Redact before you append the correction, so a copy of the old value a read model quotes in a field
is never confused with the new one.

In one transaction it opens each field under the person's key and seals the value anew under a key
made for the redaction and let go at once, in place, so from then on the field reads as `null`, as
a forgotten one does, in every event, under every key and in every copy of the database restored
from then on; it appends `PersonalDataRedacted` to the stream `bounda:<personId>`, with the events
and fields it reached, each with the [schema version](#redactions-across-releases) that names its
fields, the categories of the values, and the scheduled commands and dead letters it
removed, never a value. In the same transaction the
[snapshots](/concepts/long-streams/#snapshots) of those streams go, as do the person's remembered
rejections, which may quote the old value; a scheduled command whose payload holds an old value,
equal to it or quoting it, in a field its command marks or one it holds sealed for the person,
judged in the shape its command takes [now](#in-a-commands-payload), of a command the app no longer
has too, is cancelled, and a scheduled command's dead letter that holds
one so is removed, as `forget` cancels and removes them; and the error text of a dead letter that quotes one
is sealed for good, the letter left in place. It resolves like a command, so `catchUpReadModels({
through })` waits for the read models, and the Durable Object's `redact` and the one in React
Router's `bounda` context wait for them themselves unless `consistency` is `"eventual"`. A field
that no key of the person opens any more, redacted or forgotten already, is left as it is, and
nothing left to redact appends nothing and resolves without events, so redacting the same field
twice appends once. A field moved to [another category](#changing-a-category) is opened under the
key it was sealed anew under, and a field a forgetting [kept under a legal
obligation](#categories) is redacted all the same.

Everything that reads the field reads `null` from then on: `begin` and `evolve`, so the
aggregate's state has the field `null` until the correction sets it; a policy or process that
handles the event afterwards; an [upcaster](/guides/changing-events/), which runs on the payload
opened; a [rebuild](/guides/deployment/#rebuilding-a-read-model), which replays the event as it
reads now; and the export, which marks the field `redacted` on the event and lists the person's
`redactions`. The types say so already, `string | null`, as for a forgotten field. The access log
records nothing of a redaction, which hands nothing out.

A read model holding the person's personal fields writes over its copies when it projects
`PersonalDataRedacted`, before its own projection of the event, if it has one, runs. One that
projects an event type the redaction reached may keep what it derived from the old value without
quoting it, a hash or a value reformatted, so every field marked `.personal()`,
[sealed](#sealed-at-rest) or [in the clear](#in-the-clear), of the rows whose field marked
`.person()` names them reads `null` from then on, the values it did not derive from the old one
too, its blind indexes emptied; the worker then [rebuilds](/guides/deployment/#rebuilding-a-read-model)
it in the background, a few batches of `dispatcher.batchSize` events a pass, into a shadow table while
queries read the live one, and once the shadow takes its place the rows read as the events now do:
the correction's value where a projection wrote it, the rest as before. A rebuild of it under way
goes on from where it stood, after a restart too: one that started before the redaction, and may
have copied the old value, hides the person's values in its table as well, and another follows it. Any other read model with personal fields
writes `null` over each personal field of the person's rows that holds an old value, equal to it or
quoting it as [`expectRedacted`](#in-tests) finds a value, so a note that quotes the old email reads
`null` and the rest stays. A field kept in the clear that cannot hold `null`, because it is not
`.optional()` or it is the primary key, would keep the old value for as long as the row is there,
so the row is deleted instead, for the rebuild or a projection of the correction to write again. A
read model that projects such an event says whose its rows are or that it holds no personal data
([see above](#personal-data-in-read-models)), so none serves what it derived from an old value
without the app having said so: a field it does not mark `.personal()` is one the app states holds
nothing of the person's.

The old values wait for this, sealed under the person's keys as the events held them, in an entry of
the scheduler that names nobody, until every read model with personal fields, and every rebuild of
one under way, has projected the redaction and every read model to rebuild has been rebuilt from
after it, each on its own database included; the worker then removes it, and makes unreadable what
work that read the old value just before the redaction committed wrote of it after: an event of the
person holding it sealed, whatever its type marks, one of a retired type, aggregate or process
included, gets a redaction of its own, by the names its current
shape gives the fields where it was written in an older one, a scheduled command or a dead letter goes as above,
and a subscriber's last failure on an event of theirs, or kept in the clear, that quotes it has its
text sealed for good. An instance whose code has no module for a type the redaction reached, as
one still running the previous code while a deploy adds that type, leaves the entry to code that
reads it, which rebuilds the read models that derive from it, as its reconciliation waits for what
newer code wrote; a type of an aggregate this code retired, which the store held when it started,
waits only while an instance on other marks runs. Every release whose worker runs counts, its read
models with personal fields and what they project: the entry waits until those of each such release
have passed the redaction, each release's worker rebuilding its own, so a read model only newer code
has, which derives from a type both read, is rebuilt before the old values go. An instance that runs
the worker tells that its release still serves them as its worker polls, for as long as a lease,
since only the worker passes a redaction; a release no instance told so for that long, as one a
deploy replaced or one whose instances all run with `role: "web"`, is not waited for. An instance
of such a release, started again as after a rollback or serving only requests, or one that told
nothing for that long, rebuilds each of its read models that may hold what a redaction settled
meanwhile took away before it serves it: a read that needs one runs a slice of its rebuild, as many
events as the worker's, and until the rebuild is done is refused with
[`READ_MODEL_RESTORING`](/reference/errors/#codes), serving nothing, or fails with the rebuild's
error, and with `TENANT_FROZEN` on a frozen tenant, which takes no writes; the worker rebuilds them
a few batches a pass, and a read of the other read models is served meanwhile. The entry is part of
the database, so a crash or a restart only pauses it. A rebuild under way that has not projected the
redaction is left to whoever runs it while it writes a batch at least once a lease, by hand or as
another release's slices; one that wrote nothing for that long, paused with `maxEvents` or left by a
process that died, is taken over by the worker: one its code can go on with, a slice a pass from
[where it stood](/guides/deployment/#rebuilding-a-read-model) until it has; any other, left by other
code or before it projected anything, is dropped, and the next rebuild starts afresh. A read model
that fails keeps the entry, and with it the old values, until it projects the redaction, and a
rebuild that fails is tried again a poll later: the lag in `getLag` and `bounda status`, and the
worker's log, show both.

A person who [contested the accuracy](#restricting-processing) of their data is usually restricted
while it is checked: `redact` is allowed then, as `forget` and the export are, and the command that
appends the correction names the person's consent, `app.commands.correctEmail(payload, {
processRestricted: "consent" })`, before the restriction is lifted with `unrestrict`. A redaction
is in the [forget ledger](#backups) before it commits, with the events and fields it was asked
for and the [schema version](#redactions-across-releases) that names them, and a restore of a copy taken before it, or a commit that never happened, redacts them again
at the next reconciliation, under its own id and time and naming in `metadata.actor` who asked for it, reaching each field sealed for the person by
its envelope, one its type no longer marks included, and an event the copy holds in an older shape
than the one the redaction named its fields in, as before the backfill rewrote it, as above. A redaction racing a
forgetting is settled by whichever commits first, the other finding nothing left to open. Every
[recipient](#recipients) that received data of the person in a category redacted is told, and a
read model may project the event from `projections/bounda/personal-data-redacted.ts`, typed
`PersonalDataRedactedEvent`.

From the command line, `bounda redact <person> --from <file>` reads the events, one a line as JSON
(see [the CLI reference](/reference/cli/#bounda-redact)).

### Redactions across releases

A redaction's entry in the forget ledger, and each event its `PersonalDataRedacted` names, record
with every event the `schemaVersion` of the event's type whose shape names its fields, or of the
state a lifecycle event carries: the current one when `redact` names them as the export gives them,
the stored one when the redaction sealed the fields of an event in the shape it is stored in. Code
that reads the type only up to an earlier version, as the previous release while a deploy rolls
out, or after a restore and a rollback, cannot tell what those names are in its own shape, so it
applies none of the redaction: its reconciliation leaves the entry where it stands and counts it in
`waiting`, reads no entry past it, its prune keeps it, and `freezeTenant` on it rejects with
[`SchemaAheadError`](/reference/errors/#codes), whose `redaction` is the entry's id. Code that reads
the type up to that version or further reads each field in the shape that version names, through the
upcasters from there, so a field renamed since, or a name given to another field since, is the one
the redaction meant: it seals the stored fields that field comes from, or, written in the current
shape, the fields of it that field gives. A field sealed in the shape its event is stored in is
named in the current shape too, where the code that sealed it can tell it, as `current`: that
shape's `schemaVersion` and its fields, which code that reads the type that far reads once the
event is stored at that version or past it, as once the backfill wrote it so. Roll forward: once
every instance runs the code that recorded it, the next reconciliation applies every target of it
that code can apply, and keeps one it can never apply, as above. An entry or a `PersonalDataRedacted`
written before Bounda recorded the version names none, and its fields are read as before, in
whichever shape of the event holds them, by any code.

What the app hands out of a redaction names each event as its code reads it: a
`PersonalDataRedacted` as policies, projections and [recipients](#recipients) receive it, the
`redactions` of a person's export and a tenant's export. Each names the
[current type](#renamed-event-types), and, where that code reads a shape the redaction named the
fields in, `fields` and `schemaVersion` in the shape it reads: as `current` names them when that is
its shape, or as the upcasters carry them there, each to a field of that shape, with every field
the type marks that they make of them otherwise, as `fullName` of `` `${firstName} ${lastName}` ``,
reading nothing else of the event but the type it was stored under, or else in the newest shape the
redaction named them in that it reads; `current` is left out then. The store and the ledger keep
them as recorded, so code from before reads them in its own shape, and
[`bounda forget-ledger stranded`](/reference/cli/#bounda-forget-ledger-stranded-and-bounda-forget-ledger-apply)
prints each entry as the ledger keeps it, only its types under their current names.

## Personal data in read models

A read model that projects an event with personal fields has copies of them in its rows. Its
view marks them, as an event's payload does, with two methods of the field builder:

```ts
// app/read/customer-directory/view.ts
import type { View } from "./+types/view";

export const fields = ({ f }: View.FieldsArgs) => ({
  customerId: f.string().primaryKey().person(),
  email: f.string().personal().unique(),
  plan: f.string().notPersonal(),
});
```

`.person()` marks the column that holds the id of the person the row is about, a `string`
column, at most one per read model. A person who appears in many rows, such as a customer in an
order summary, is marked on that foreign column (`customerId: f.string().index().person()`), with
its own index if the export of a person with many rows must be fast. `.personal()` marks a column
that holds their personal data, in the default [category](#categories) or the one it names
(`.personal({ category: "invoices" })`). The person's [export](#exporting-a-persons-data) includes
the rows that name them, and a [query](#who-opened-what) of a read model with personal fields is
recorded in the access log.

A value derived from a person's data is their data too, a hash of their email as much as the email,
so a read model that projects an event with personal fields says whose each row is with `.person()`,
which lets a [redaction](#correcting-a-persons-data) hide the person's values at once, or states in
its view that it keeps nothing of anyone's data, nor anything derived from it:

```ts
// app/read/orders-per-day/view.ts
import type { View } from "./+types/view";

export const fields = ({ f }: View.FieldsArgs) => ({
  day: f.string().primaryKey().notPersonal(),
  orders: f.number(),
  total: f.number(),
});

// Counts and totals: nothing of the address or the note on an order.
export const holdsPersonalData = false;
```

A read model that does neither does not compile in `.bounda/types.ts`, and the app refuses to start
with `ConfigurationError`, naming the events. One that states it marks no field `.personal()` or
`.person()`, a redaction neither hides nor rebuilds it and a forgetting leaves it as it is: the
statement is the app's, and so is anything it keeps that the statement leaves out.

### Sealed at rest

A column marked `.personal()` is sealed: the runtime encrypts each value under the key of the
row's person in the column's category, as it does an event's field, and the table holds only the
envelope. Projections write the value and read it back as it was; queries read it opened. Whatever
goes around them sees ciphertext: a statement run on the database, a copy or a backup of it,
`client.raw`. Beside it the table keeps `<column>__key`, the fingerprint of the key the value went
in under, which says nothing of the value.

Once the person's category is forgotten its key is gone, so the column reads as `null` from then
on, in every copy of the table ever made: forgetting does not depend on what the read model's
projections do, and a read model needs no projection of `PersonalDataForgotten` for a sealed
column. The row type says so: a sealed column reads `T | null`. A read model that would rather drop
the rows of a forgotten person still projects the event and deletes them.

Which key a value goes in under is the runtime's to say: the one the event being projected was
opened under for that person and category, so a rebuild puts every row under the key it was first
written under; else the one the person holds; else the last a forgetting kept. A forgetting
recorded after the event comes before the last two: once one has forgotten the column's category
the value is written under a key no one keeps, and once one has kept it, under the key it kept,
whatever key the person has been given since. So a column in another category than the field it
copies stays forgotten, or restricted, through a rebuild after the person is back, though the
event still opens. A row with a personal value and no person in its `person` column is refused
with `ConfigurationError`. A value of a person who holds no key in its category, because the event
carried no personal data of theirs in it, is written under a key no one keeps and reads as `null`:
mark the event's field too, in the same category.

A sealed column is never sorted (`orderBy` refuses it) nor filtered by range. `.index()` or
`.unique()` gives it a blind index instead, `<column>__index`: an HMAC-SHA256 of the value under
the database's index key, apart for each read model and column, so `where` matches it by equality,
`ne` or `in`, and `.unique()` holds on it. A value written under a key no one keeps has none:
nothing finds it by a value it no longer reads, and it holds no place among unique ones.

```ts
// app/read/customer-directory/queries/by-email.ts
export const repository = ({ table, email }: Query.RepositoryArgs) => table.findOne({ email });
```

Hand-written SQL compares the index column to what `client.blindIndex(field, value)` computes:

```ts
export const repository = async ({ client, email }: Query.RepositoryArgs) =>
  client.get(
    `SELECT * FROM "bounda_rm_customer_directory" WHERE ${client.unrestricted()} AND "email__index" = ?`,
    [await client.blindIndex("email", email)],
  );
```

While a [reseal](#recovering-from-a-full-compromise) moves the table under the database's new key,
a value has two indexes, one under each key, and the table holds one of them. `where` matches both;
a statement of your own stays right through it by comparing with `client.blindIndexes(field,
value)`, every index the value may have, with `IN`.

The index key is one random key per database, created when the first read model with a blind
index starts and kept wrapped under the [key wrapper](#where-the-keys-live) as the persons' keys are,
rewrapped with them when the master key rotates: a copy of the database computes no index without
it. Forgetting empties the index of each value whose key it destroyed, so a forgotten email no
longer matches anything, nor tells two forgotten rows apart, and its key field then reads
`forgotten`.

### In the clear

A column that SQL must sort or filter by range is kept in the clear with
`.personal({ clear: true })`. It is stored as it is, so the read model must project
`PersonalDataForgotten`, from `projections/bounda/personal-data-forgotten.ts` or from another
projection of `projections/bounda/` whose `on` names it, or `.bounda/types.ts` does not compile and
the app does not start:

```ts
// app/read/customer-directory/projections/bounda/personal-data-forgotten.ts
import type { Projection } from "./+types/personal-data-forgotten";

export const project = async ({ event, table }: Projection.Args) => {
  await table.delete({ customerId: event.payload.personId });
};
```

A read model that marks a column `.person()` and none `.personal()` while it projects an event
with personal fields projects `PersonalDataForgotten` too, on the same terms: what it derives from
them, the length of a note or a hash of an email, is kept in the clear.

What it does is the read model's business: delete the row, as here, keep it without the personal
columns by upserting it again without them, or keep a count. Its payload says which
[categories](#categories) went: `categories`, every one but those an exemption kept when the
person was forgotten as a whole, and only those named when a consent was withdrawn (`whole:
false`). A read model clears what it holds of those categories alone, so a newsletter's subscribers,
all of them `marketing`, go when that category does, and stay when only an invoice is at stake:

```ts
// app/read/newsletter/projections/bounda/personal-data-forgotten.ts
import type { Projection } from "./+types/personal-data-forgotten";

export const project = async ({ event, table }: Projection.Args) => {
  const { personId, categories } = event.payload;
  if (categories.includes("marketing")) await table.delete({ subscriberId: personId });
};
```

A column in the clear is read as it is by a direct read of the table, a copy and `client.raw`, and
the access log records a query that takes `client.raw` on such a read model as unattributed. A
projection of a personal event handles `null` as well, since a rebuild replays every event, the
forgotten ones included: a column in the clear that is `NOT NULL` takes a `null` email badly, so
make it optional and leave it out. A sealed one takes it: `null` is sealed like any value.

A copy keeps a column in the clear as it was, a forgotten person's included: that is what `clear`
costs. Once the tenant is forgotten, how long a copy keeps it depends on the engine. SQLite through
libSQL [encrypts the file](#encrypted-database-files) under the tenant's key, so no copy opens.
PostgreSQL has no encryption of its own under a key per tenant ([PostgreSQL
wiki](https://wiki.postgresql.org/wiki/Transparent_Data_Encryption)), so a copy keeps the column
for as long as you keep the copy. A Durable Object empties its storage, but Cloudflare keeps its
[point-in-time history](https://developers.cloudflare.com/durable-objects/api/storage-api/) for 30
days, encrypted under [keys of its
own](https://developers.cloudflare.com/durable-objects/reference/data-security/), not the
tenant's. Wherever a copy is restored under the app, the tenant is forgotten in it again before it
serves anything, and an app names, once as it starts, the fields kept in the clear in a database not
encrypted under the tenant's key. To keep a column readable in no copy, seal it: `.personal()`
without `clear`, found by equality through its blind index, never sorted or filtered by range.

### What a forgetting kept

A category an exemption of article 17(3) keeps past `forget(person)` is restricted until its
retention ends (see [Categories](#categories)). The runtime marks the key field of each value written
under the key it kept, so a query leaves those rows out but on the `erasure-exemption` basis or one
of article 18(2), and the export marks those fields restricted. A person who comes back gets a new key: what
is written of them from then on goes under it and reads as any other row, while the rows from before
stay out of sight. When the kept key's retention ends the key goes, and the old values read as
`null`, while the new ones still read: the key, not the text, tells them apart.

### Written around the runtime

A projection that takes `client.raw` writes through the driver, around the runtime. Whatever it
leaves in a sealed column in the clear, or in a personal column without its key field, is sealed
before the batch commits, so nothing it wrote in the clear is ever stored. A projection that writes
a value of another person through the driver still names the row's person in the `person` column.

### Changing a column's mark

A read model whose personal columns change, a column newly sealed, kept in the clear, or given a
blind index, goes through its rows once when the app starts, before anything reads them, a page per
transaction: a value in the clear in a column now sealed is sealed, an envelope in a column now kept
in the clear is opened, a missing key field or blind index is filled. A column whose stored type
changes needs a rebuild, as any such change does: on SQLite a `number` or `boolean` column newly
sealed, which becomes text, and on PostgreSQL any but a `string` one. A primary key is never
sealed, and a field whose name ends in `__key` or `__index` is refused, since the runtime keeps
those columns.

## Who opened what

Accountability asks to know who opened whose personal data. Every operation that hands out a
person's data in the clear records it, once per call, and an export once more as it starts; every
operation that [erases, restricts or redacts](#erasures-restrictions-and-redactions) it records
itself too:

| Operation | `persons` | `detail` |
| --- | --- | --- |
| `exportPersonalData` and `streamPersonalData`, as each starts and as it ends | the person, and with `includeWithheld`, after them, everyone else whose data the values it opened in spite of [article 15(4)](#someone-elses-data) may quote | `{ exportId, redactions, events, scheduledCommands, deadLetters, subscriberFailures, answers, readModelRows, recipients, withheld, includeWithheld }`: the export's id, the same in both records, how many of each it handed out by then, before it failed or was cancelled for one that did, how many of those held a value back under article 15(4), or opened it with `includeWithheld`, and whether it was asked for with it |
| `exportTenant`, as it starts and as it ends | the first persons it handed out, `MAX_ACCESS_PERSONS` at most, none at its start, and `personCount` all of them so far | `{ exportId, persons, recipients, forgottenRecipients, events, scheduledCommands, deadLetters, subscriberFailures, answers, readModelRows, forgetLedgerEntries }`: the export's id, the same in both records and in its header, and how many parts of each kind it handed out by then |
| `recipientsOf` | the person | `{ recipients }`, how many; `null` when it failed |
| `disclosure`, a call to a [recipient's](#recipients) port | those whose data of the recipient's categories the work read | `{ recipient, handler, categories }`: the port with the implementation the data went through, such as `customer.mailer.mailchimp`, the command, policy, process or query, and the categories recorded as disclosed |
| `recipientNotice` | no one: `personCount` is 1, the person `eventId` is about, 0 for a forgotten tenant | `{ recipient, event, eventId, categories, superseded }`: the port with the implementation whose recipient was told, of what, ids and categories alone |
| `deadLetters.list` | those the letters name | `{ letters }`, how many |
| `deadLetters.get`, `retry`, `discard` | those the letter names | `{ letter }`, its id |
| `subscriberFailures.list` | those the failures' events name | `{ failures }`, how many |
| `subscriberFailures.get` | the one the failure's event names | `{ subscriber }`, its name |
| a query of a read model with fields marked `.personal()`, or of one with a field marked `.person()` that names `includeRestricted` | those the `person` field names in the rows the query read | `{ query, readModel }` |
| `command`, `policy`, `process` | the restricted persons whose data it read on its [basis](#processing-restricted-data-anyway) | `{ handler }`, the command's type or the policy's or process's key |

Each record is
`{ operation, actor, persons, personCount, at, outcome, errorName, errorCode, restricted, detail }`,
and a query's adds `unattributed`. `restricted` is `{ basis, persons, personCount }` for a call that read
restricted data on a basis it named, `includeRestricted` or `processRestricted` or a module's
`restricted`, the persons whose restricted data it opened, and `null` for every other: `actor` is the client's, from
[`as`](/concepts/ids-causation-and-correlation/#who-acts), and `null` for a client that names
nobody; `persons` names each person once, in the order read, and at most `MAX_ACCESS_PERSONS` of
them, with `personCount` saying how many there were in all, so a query that lists every customer
gives a bounded record; `at` is the app's clock; `outcome` is `ok` when the call handed its result
out, `failed` when it rejected after reading, since its error may quote what it read, as a
handler's `cannot reach ana@example.com` does, and `refused` when it rejected before it opened
anything: an argument that does not validate, an `includeRestricted` that is no basis, a read
model whose database is [not served](/guides/backups/#read-models-in-another-database), a
dead letter already settled or not there, a read of stored letters or failures, still sealed, that
failed. A refused call names no one, since it opened nothing,
but the person an export or `recipientsOf` was asked for, and keeps in `restricted` the basis it
named, when it is one. A `get` of a dead letter or a subscriber's failure that finds none is
recorded `ok`, naming no one, as a query that matches no row is. So every call of an operation in
the table leaves a record however it ends, as every call that [changes personal
data](#erasures-restrictions-and-redactions) does, whose record names no one. An export's is `started` in the record written
before it hands anything out, then `ok`, `failed`, or `cancelled` when the reader of a [streamed
export](#a-long-history) stopped before its end, having been handed part of it: a `started` with no
end of the same `exportId` is one whose reader left it, or whose process died, part way; one
refused before it read has a single record, `refused`. A `failed` or `refused` record names what
the call rejected with as a log line does, `errorName` its class and `errorCode` the `code` of an
error of Bounda's, such as `READ_MODEL_RESTORING`, `RESTORE_UNRECONCILED` or `VALIDATION_FAILED`,
`null` for any other; both are `null` on every other record. Never its message: it may quote what
was read, and the log outlives the traces that carry it.

A query is matched to its read model by the module's place, and to its persons by the rows it
read through its `table` or `client`, in `repository` and `handler` alike, not by its result: a
handler that reshapes the rows into another object still handed their data out. So a query that
reads rows and answers only a count is recorded too, with those persons, and one that only calls
`table.count()` is recorded with none. A query whose `repository` or `handler` throws is
recorded as `failed`, with the persons of the rows it read until then. A query that takes
`client.raw`, the driver itself, reads its fields [sealed at rest](#sealed-at-rest) as ciphertext,
which opens for no one, but those [kept in the clear](#in-the-clear) as they are: on a read model
with such a field it is recorded with `unattributed: true`, which says that `persons` names only
those of the rows read through `table` and `client`, and whose rows it read through the driver is
unknown. A query that composes another
records nothing of its own unless its read model has personal fields; the one it calls records
itself, as the same actor. A query receives that actor too, in its `repository` and its `handler`,
so it can read only what whoever asks may see: see [Queries](/guides/read-models/#queries). What
the log does not see is in [Limitations](/reference/limitations/#the-access-log).

Without anything more, each record goes to the app's logger at `info`, with the message
`personal data accessed` and the record as its fields. Where it should go instead, a log pipeline
kept apart, a SIEM, a table in another database, is `bounda.audit.ts`, at the project root beside
`bounda.config.ts`:

```ts
// bounda.audit.ts
import type { Audit } from "./.bounda/types";

export const onPersonalDataAccess: Audit.OnPersonalDataAccess = async ({ access, env }) => {
  await fetch(env.AUDIT_URL, { method: "POST", body: JSON.stringify(access) });
};

// Where the host log goes: see Refused requests.
export const onHostRejection: Audit.OnHostRejection = ({ rejection, logger }) => {
  logger.info("request refused", { ...rejection });
};
```

The generator puts it in the registry, which checks it against `AuditModule`, and the app refuses
to start when it does not export both functions, so every host gets it: `boot()`, `createApp`, the
Durable Object, React Router. It receives the record with the host's `env`, the `tenant` and the
app's logger, as a port's `create` does. A test app never calls it: `createTestApp` sends the
records to its `logger`, or to the `onPersonalDataAccess` the test passes. It runs once the call
has read and before it settles, whether it then hands its result out or rejects, or as it is
refused before it reads, and for an export also before its header goes out, and the call waits for
it. When it throws, the call rejects with
that error, handing out neither its result nor its own error, and an export whose start it fails
to record hands out nothing: data handed out without its record is what an access log exists to rule out,
so a sink that is down stops the reads it would have recorded. A retry or a discard of a dead
letter acts first, so that its record can say how it went: with the sink down, the retry or the
discard is done, and the call still rejects without the letter. A hook that would rather let the
reads through catches its own failure and keeps the record somewhere else.

The records are never sampled, unlike a trace, and nothing is written to the store by default:
it would be a write on every read, and a record that names a person is personal data that
`forget` would then have to reach. A logger that drops `info` drops them too.

### Erasures, restrictions and redactions

A right honoured is accountable too: the controller must be able to show that a person was
forgotten, restricted or corrected when they asked, and that the retention forgot whom it was due
to. Each operation that does it is recorded, once per call however it ends, and once per change
the runtime makes on its own:

| Operation | `personCount` | `detail` |
| --- | --- | --- |
| `forget`, a call on a client or by a policy's or process's run, and each forgetting the [retention](#retention) commits, `actor` `null` | 1 once it forgot | `{ eventId, reason, whole, categories, retained, expired, cancelledCommands, removedDeadLetters, recipients, handler }`: the `PersonalDataForgotten` it appended, or the one a reconciliation committed for it meanwhile, what it forgot and kept, how many scheduled commands it cancelled, dead letters it removed and recipients it is to tell, and the policy's or process's key, `null` for a client and the retention |
| `restrict` | 1 when it appended | `{ eventId, ground, categories }`: the `ProcessingRestricted` it appended, `null` when it added nothing, `categories` `null` for the person as a whole |
| `unrestrict`, and the lift the runtime makes once an announced notice runs out, as the actor who announced it | 1 when it appended | `{ event, eventId, ground, categories }`: the `ProcessingRestrictionLifted` or `ProcessingRestrictionLiftAnnounced` it appended, `null` both when there was nothing to lift, `ground` `null` for every ground |
| `redact` | 1 when it appended | `{ eventId, events, fields, categories, cancelledCommands, removedDeadLetters, recipients }`: the `PersonalDataRedacted` it appended, `null` when nothing was left to redact, and how many events and fields it sealed |
| `forgetTenant`, on a live app and on one started on a forgotten tenant, and the forgetting a call made and [recorded nothing of](#a-forgetting-recorded-once), as that call's actor | 0 | `{ eventId, takenOver, keyCopies }`: the `TenantForgotten`, the same on every call, `takenOver` `true` in the record an instance took over from the call, and how many copies of the tenant's key it `removed`, left `refused` and tenants it left `unreached` looking for them |
| `forgetAgain`, as [`bounda forget --from`](/reference/cli/#bounda-forgotten-and-bounda-forget---from) runs it | how many it forgot | `{ entries, forgotten }`: how many it was given, and forgot by the time it settled |
| `applyAgain`, as [`bounda forget-ledger apply`](/reference/cli/#bounda-forget-ledger-stranded-and-bounda-forget-ledger-apply) runs it | how many persons it applied an entry of | `{ entries, forgettings, restrictions, redactions, disclosures, held, reconciled, inapplicable }`: how many it was given, and what it did of them by the time it settled, as `AppliedAgain` tells each |
| `reconciliation`, each one that [applied entries of the forget ledger again](#what-the-runtime-does-with-it), `actor` `null` | how many persons it applied an entry of | `{ forgettings, restrictions, redactions, disclosures, intended }`: what it applied of each kind, `intended` of them intentions whose commit had never happened; one that applied nothing is not recorded |
| `retireTenantKeys` | 0 | `{ versions, files }`: how many versions of the tenant's key it destroyed, and keys of its database files, with what was wrapped or encrypted under them |
| `reseal`, `actor` `null`: the keys a [reseal](#rotating-the-tenants-key) destroys, once nothing sealed under them is left | 0 | `{ personKeys, databaseKeys }`: the persons' keys it replaced, destroyed in its last transaction, and, in a record of its own, the database's previous key, once the last answer filed under it expired |
| `pruneForgetLedger`: [`pruneTenantForgetLedger`](#keeping-the-ledger-short), as `bounda forget-ledger prune` runs it, the prune of the app's periodic reconciliation past `keepFor`, and the prune of the keeper of `@bounda-dev/cloudflare` on its alarm, `actor` `null` for both | 0 | `{ before, entries, named, former }`: no entry older than `before` is left, `entries` is how many it removed, `named` whether the store is the one the configuration names, and `former` whether it names it among `formerForgetLedgers`, as the app's periodic reconciliation prunes each it reads; the runtime's prunes are recorded only when they removed an entry, one record a store |
| `expireForgetLedger`: the entries of a ledger of your own that erases them on its own, [without `prune`](#keeping-the-ledger-short), each recorded as it is written, since no code runs when the store erases it, `actor` `null`, an intention and its committed copy each | 0 | `{ entries, expiresFrom, expiresUntil }`: how many it gave an expiration, and when the first and the last of them go, as `keepFor` sets them; `failed` when a write rejected once it may have landed, with what it was writing |
| `clearForgetLedger`, `actor` `null`: the runtime's clear of a [forgotten tenant](#forgetting-a-tenant)'s entries and marks from a forget ledger's store once every recipient is told, one record a store, the ledger in force included | 0 | `{ namedBy, former }`: the tenant whose configuration names the store, the forgotten one for the ledger in force, and whether it names it among `formerForgetLedgers`; `ok` once the store holds nothing of the tenant, `failed`, with `detail` `null`, when the clear failed, tried again 30 seconds later |
| `acceptPersonalDataChanges`, as [`bounda personal-data changes --apply`](#changing-the-declaration) runs it | 0 | `{ categories }`: those whose change of declaration it accepted |
| `purgeDeadLetters`, `actor` `null`: a pass of the [retention of dead letters](/guides/dead-letters/#keeping-resolved-letters) that removed any | 0 | `{ letters }`, how many it removed, resolved ones past the retention and held ones no restriction keeps any longer |
| `purgeSubscriberFailures`, `actor` `null`: a pass of the [retention of subscriber failures](/reference/configuration/#subscriber-failures) that removed any | 0 | `{ failures }`, how many it removed |
| `removeStaleTenantKeys`, and the app's own `removeKeyCopies`, `actor` `null`, as a start and `createWorker`'s `scheduled` run it: one record a copy of a tenant's key it judged, given to the hook with the copy's tenant | 0 | `{ namedBy, former, despiteLostKeys, despiteForgetting, moved, named, lost, retired }`: the tenant whose configuration names the store that held the copy, among its `formerTenantKeys` when `former`, whether the copy, the tenant's only record, was `moved` into the store its configuration names first, `failed` when it was and then left, and, once removed, what the store the tenant's configuration names held, `forgotten`, `anew` (a live record, the copy holding the tenant's forgetting), `holds` or `differs`, and how many versions of its key and keys of its files went with the copy that it neither holds nor retired, `lost`, and that it retired, `retired`, each `{ versions, files }` |

The outcome follows the reads': `ok` once it changed what it changed, or found nothing to change;
`refused` when it rejected before it changed anything, an argument that does not validate, a ground
article 18(1) does not name, a tenant that is not the app's, an `actor` that `as` would refuse,
which the record then leaves out; `failed` when it rejected once it may have changed something,
such as a forgetting whose intention went to the forget ledger first, which the reconciliation then
commits, recorded again as it does. The record of a single change has `detail` `null` unless `ok`;
that of a call or a pass that counts says how many by the time it settled. The runtime's own work,
the retention, a lift, a reconciliation, a policy's `forget`, is recorded once it commits: one that
fails changed nothing, and is tried again. A policy that calls `forget` twice for the same person
forgets once, and is recorded once.

None of these records names the person: `persons` is empty, and `personCount` says how many it
changed, 0 in the record of a prune, a purge or keys destroyed, whose `detail` counts what went. Its `eventId` is the event the store keeps of the change, which names the person for as
long as the store keeps it, and ties the record to the notices its recipients were told by:
whoever holds the store can find whose it was, and whoever holds the log alone cannot. A log that
named whom it forgot would keep, out of `forget`'s reach, the very id the forgetting was asked to
end; the [GDPR reference](/reference/gdpr/#erasure-article-17) says why the event's id is enough.
A notice to a recipient names no one either, whatever it told of.

A change is done once it commits, so a hook that throws cannot undo it: the record it failed to
take goes to the app's logger at `error`, under `personal data access unrecorded`, as `{ access,
errorName, errorCode }`, with the hook's error named as every log line names one, quoted only
under [`runtime.telemetry.errorText`](/reference/observability/#error-text) or `BOUNDA_ERROR_TEXT`,
and counted in [`bounda.access_log.unrecorded`](/reference/observability/#who-opened-personal-data)
for an alert to catch. A call then
rejects with the hook's error, the change made, as a dead letter's `retry` does; work of the runtime goes on, since an erasure that waited on an audit sink would keep data
past its time. A refused call changed nothing: its record failing only rejects it.
`removeStaleTenantKeys` and `pruneTenantForgetLedger`, which run outside an app, take the
`registry` whose `bounda.audit.ts` receives their records, `logger` and `actor`, and the `errorText`
their host resolves; `bounda tenant-key remove-stale` and `bounda forget-ledger prune` pass them,
`--actor` among them. So does `createBoundaKeeper`, whose alarm prunes a ledger kept in a keeper:
it takes the `registry`, and the `logger` the records go to without `bounda.audit.ts`. A host of its
own whose store prunes itself records each prune through `forgetLedgerPruneLogOf`. What a process
that dies between a change and its record leaves is in
[Limitations](/reference/limitations/#the-access-log).

#### A forgetting recorded once

A tenant's forgetting is the one change no call can make again: its key is gone. So its record
cannot depend on the process that asked for it living long enough to write it. The tenant key
store keeps, with the forgetting, its record until the access log took it: who asked for it, and
which instance takes the record until when, the one that asked first. That call records it, as
every call is recorded, and has the tenant key store drop it. When the call never does, because
its process died once the key was destroyed, any instance of the tenant's app that settles the
forgetting, one that runs into it or one that starts on it, takes the record over once the call's
claim ran out, as long as a lease: as it settles it, or, while the claim holds, on a later pass of
its background work, which an instance with `role: "web"` does not run, removes the copies of the tenant's key the call never reached,
and records it as the call's actor, `takenOver: true`. Whichever process dies and however many
instances settle it, the forgetting is recorded once: an instance takes the record only while it
holds it, and the others leave it. A hook that fails to take the call's record leaves it for
another instance to take again. Only a process that dies after the hook took the record and
before the tenant key store dropped it, or a tenant key store that does not answer then, leaves
one more, with the same `eventId`, which a sink that
keeps one record per `eventId` folds into one. The actor is kept in the tenant key store until
then, and goes with it.

### Refused requests

The access log sees the calls that reach an operation reading personal data. A request refused
before that, because of its route, its body, its tenant or who makes it, goes to a log of its own,
the host log, one record per refusal:

| `reason` | Refused by | When |
| --- | --- | --- |
| `no-route` | the Worker of `createWorker` | the path names no route it serves |
| `method-not-allowed` | the Worker | the route takes `POST` |
| `payload-too-large` | the Worker | the body is over `maxPayloadBytes` |
| `invalid-json` | the Worker | the body is not JSON |
| `tenant-unresolved` | React Router's host, the Worker | the tenant function threw, or named no store |
| `actor-unresolved` | React Router's host, the Worker | the actor function threw, as one does that refuses a request without a session or redirects it to sign in |
| `actor-invalid` | React Router's host, the Worker, the Durable Object | [`as`](/concepts/ids-causation-and-correlation/#who-acts) refused what the actor function named |
| `unknown-command`, `unknown-query` | the Durable Object | no command or query of that name |
| `tenant-forgotten` | the app, on every host | the tenant was [forgotten](#forgetting-a-tenant) |
| `tenant-frozen` | the app, on every host | the tenant is [frozen](#freezing-a-tenant), and the call writes |

Each record is `{ at, tenant, reason, target, actor }`: `at` on the clock of whoever refused it;
`tenant` the store the request was for, `null` when it was refused before its tenant was known;
`target` what it asked for, the route's pattern in React Router (`/orders/:orderId`, never the
path), `commands/<name>` or `queries/<name>` for the Worker, `null` for a path that names no route,
`commands.<name>` or `queries.<name>` for a command or query, or the client's operation, such as
`exportPersonalData`; `actor` who made it, as the access log names them, `null` for nobody, for a
request refused before its actor was known, and for one whose actor was refused, since what `as`
refuses may be what must not be kept, such as an email. Ids and names alone: never the path, the
body, a header or the error's message.

Without anything more, each record goes to the host's logger at `info`, with the message
`request refused` and the record as its fields. With `bounda.audit.ts`, it goes to `onHostRejection`,
which the module exports beside `onPersonalDataAccess`: the app refuses to start without both.

```ts
// bounda.audit.ts
import type { Audit } from "./.bounda/types";

export const onPersonalDataAccess: Audit.OnPersonalDataAccess = async ({ access, env }) => {
  await fetch(env.AUDIT_URL, { method: "POST", body: JSON.stringify(access) });
};

export const onHostRejection: Audit.OnHostRejection = async ({ rejection, env }) => {
  await fetch(env.AUDIT_URL, { method: "POST", body: JSON.stringify(rejection) });
};
```

It receives the record with the host's `env` and logger. Every host reaches it: the app itself,
under `boot()`, `createApp` and the Durable Object, for a forgotten or frozen tenant; React
Router's, with the registry the [`bounda()` Vite plugin](/guides/react-router/) hands it, or the
`registry` its `createBounda` takes; the Durable Object, with its own; the Worker, with the
`registry` [`createWorker`](/adapters/cloudflare/#the-http-api) takes, which a project from
`create-bounda` passes. A host of your own records what it refuses with `hostLogOf({ registry,
env, logger })`. A test app sends the records to its `logger`, or to the `onHostRejection` the
test passes to `createTestApp`. The refusal waits for the record, and when `onHostRejection`
throws, the request fails with that error instead, as a call does whose access record fails: a
sink that is down shows as failed requests, never as a refusal that left no trace. Like the access
log, it is never sampled, and the runtime keeps nothing of it: how long the records are kept, and
when they go, is the sink's to say. They name tenants and actors by id: [handing a
tenant back](#handing-a-tenant-back) and [forgetting it](#forgetting-a-tenant) leave them where
they went, as the access log's.

## Recipients

What a port sends out stays out: the mailing provider has the contact, the CRM has the address.
The GDPR calls whoever receives a person's data a recipient, and asks three things of the
controller about them: to tell each one of a rectification, an erasure or a restriction of the data
it received (article 19), to tell the person who they are when asked (article 19 and article
15(1)(c)), and to say where a transfer out of the European Economic Area goes and on what it rests
(articles 44 to 49).

Two modules say it. The **port** says what leaves: `sendsPersonalData`, the categories of personal
data its calls send, next to its interface, with the handlers that tell whoever received it. Each
**implementation** says who receives it: `recipient`, since the same port may reach one provider in
production, another after a change and nobody in memory.

```ts
// app/domain/customer/mailer.ts
import type { Port } from "./+types/mailer";

export interface Mailer {
  welcome(args: { email: string; idempotencyKey: string }): Promise<void>;
  erase(args: { personId: string; idempotencyKey: string }): Promise<void>;
  suppress(args: { personId: string; idempotencyKey: string }): Promise<void>;
  resume(args: { personId: string; idempotencyKey: string }): Promise<void>;
}

export const sendsPersonalData = { categories: ["contact"] } satisfies Port.SendsPersonalData;

export const onPersonalDataForgotten = ({
  event,
  mailer,
  idempotencyKey,
}: Port.OnPersonalDataForgottenArgs) =>
  mailer.erase({ personId: event.payload.personId, idempotencyKey });

export const onProcessingRestricted = ({
  event,
  mailer,
  idempotencyKey,
}: Port.OnProcessingRestrictedArgs) =>
  mailer.suppress({ personId: event.payload.personId, idempotencyKey });

// The person is told by the app; the provider has nothing to do until the lift.
export const onProcessingRestrictionLiftAnnounced = async (
  _args: Port.OnProcessingRestrictionLiftAnnouncedArgs,
) => {};

export const onProcessingRestrictionLifted = ({
  event,
  mailer,
  idempotencyKey,
}: Port.OnProcessingRestrictionLiftedArgs) =>
  mailer.resume({ personId: event.payload.personId, idempotencyKey });

// The corrected value reaches it as the app's own event does; the old one goes.
export const onPersonalDataRedacted = ({
  event,
  mailer,
  idempotencyKey,
}: Port.OnPersonalDataRedactedArgs) =>
  mailer.erase({ personId: event.payload.personId, idempotencyKey });

// The tenant was forgotten: every person whose data the port sent goes.
export const onTenantForgotten = async ({ persons, mailer }: Port.OnTenantForgottenArgs) => {
  for await (const personId of persons()) await mailer.erase({ personId });
};
```

```ts
// app/domain/customer/infrastructure/mailer/mailchimp.ts
import type { CreateImplementation } from "@bounda-dev/core";
import type { Port } from "../../+types/mailer";
import type { Mailer } from "../../mailer.ts";

export const recipient = {
  name: "Mailchimp",
  kind: "processor",
  country: "US",
  safeguard: "standard-contractual-clauses",
} satisfies Port.Recipient;

export const create: CreateImplementation<Mailer> = ({ env }) => mailchimpWith(env.MAILCHIMP_KEY);
```

```ts
// app/domain/customer/infrastructure/mailer/memory.ts
import type { Mailer } from "../../mailer.ts";

// Nothing leaves the app through it.
export const recipient = null;

export default {
  welcome: async () => {},
  erase: async () => {},
  suppress: async () => {},
  resume: async () => {},
} satisfies Mailer;
```

`sendsPersonalData` names the [categories](#categories) the port sends, whichever implementation
sends them. `recipient` names who receives them, as the person is told; its `kind`, a `processor` that
processes the data on the app's behalf (article 28), a `joint-controller` (article 26) or a
`third-party` with purposes of its own (article 4(10)); and its `country`, as an ISO 3166-1 alpha-2
code. The country says whether it takes a `safeguard` too, as [below](#a-transfer-by-its-country). A port of a read model may send personal data too, what its queries hand it.

Every implementation of a port that sends personal data exports `recipient`, and none of any other
port does: `bounda generate` refuses the file that does not, naming it. `null` says that nothing
leaves the app through it, as through one that keeps what it is sent in memory or writes it to the
app's own log, and makes nobody a recipient: its calls record no disclosure. It is your word, as the
rest is; the calls themselves are still held to [what a call is refused for](#what-was-disclosed).
A change of the implementation the [configuration](/reference/configuration/) chooses is so a change
of recipient, with no other edit: the new one is told of what it receives from then on, and the
earlier one [keeps being told](#who-is-told-and-how) of what it received, so keep its file while it
holds someone's data.

The six handlers are the port's, the same for every implementation, and are handed the
implementation the data went through. Five of them tell its recipient of one event of the person's
stream `bounda:<personId>`:
a [forgetting](#forgetting-a-person), a [restriction](#restricting-processing), the announcement of
its lift, which article 18(3) asks be made before it, the lift, and a
[redaction](#correcting-a-persons-data). The sixth, `onTenantForgotten`, tells it the whole tenant
was [forgotten](#forgetting-a-tenant), with `persons()` in place of a person. It receives the event, typed; `categories`, of those the
recipient received, the ones the event touches; for a forgetting, `retained`, those a [legal
obligation keeps](#categories) instead, which the recipient restricts rather than erases;
`presumed`, `true` when it is not known to hold the data but cannot be ruled out (see below);
`idempotencyKey` and `signal`, as a policy's; and the port, under its name. A handler that has
nothing to do with an event, as one whose provider has no notion of an announced lift, says so by
doing nothing: the generator types every handler, `.bounda/types.ts` fails to compile while the
module exports `sendsPersonalData` and lacks one of them, or while a method of the port answers
something other than a promise, naming the port and the event, and the app refuses to start on the
same, on `sendsPersonalData` without categories the app has, and on an implementation, chosen or not,
without a `recipient`, or with one that lacks a name, a kind, an ISO country or the safeguard its
country takes, or that has one where it takes none or any other field, such as
the `categories` of the port's `sendsPersonalData`.

### A transfer, by its country

The `country` of a `recipient` says what its transfer needs, under articles 44 to 49:

| `country` | `safeguard` |
| --- | --- |
| in the European Economic Area, the Åland Islands (`AX`) and the outermost regions of France (`GF`, `GP`, `MF`, `MQ`, `RE`, `YT`) included | none |
| one an adequacy decision covers whole (`ADEQUATE_COUNTRIES`), such as `CH`, `GB` or `BR` | none: the decision allows it (article 45) |
| `CA`, `JP`, `KR` and `US`, whose decisions cover some recipients alone (`PARTIAL_ADEQUACY`) | `"pipeda"`, `"appi"`, `"pipa"` or `"data-privacy-framework"`, in that order, once you verified the recipient is one of them; one of the next row otherwise |
| any other | `"standard-contractual-clauses"` (article 46(2)(c)), `"binding-corporate-rules"` (article 47), `"code-of-conduct"`, `"certification"` (article 46(2)(e) and (f)) or `"derogation"` (article 49) |

So Mailchimp in the United States rests on standard contractual clauses above, and here on the
decision for the organisations on the Data Privacy Framework List:

```ts
export const recipient = {
  name: "Mailchimp",
  kind: "processor",
  country: "US",
  safeguard: "data-privacy-framework",
} satisfies Port.Recipient;
```

Writing it says you verified that Mailchimp is on the list, with a certification that covers the
data sent: Bounda cannot. What each of the four decisions leaves out, article by article, is in
[partial adequacy decisions](/reference/configuration/#partial-adequacy-decisions), and what those
for the Faroe Islands, Brazil and Israel do, in [what a decision for a whole country leaves
out](/reference/configuration/#what-a-decision-for-a-whole-country-leaves-out).

The types refuse any other combination, and so do the app when it starts and the record of
processing, saying what to write. The [record of
processing](#the-record-of-processing-activities), `recipientsOf` and the exports name what each
transfer rests on, `adequacy` where the declaration has nothing to say, and beside a partial
decision its condition, which stays yours to keep true.

### What was disclosed

A recipient is told only of what it received. Each call a command, a policy, a process step or a
query makes to a port that sends personal data first records, in its own transaction, as disclosed
to the recipient of the implementation chosen the data of the port's categories the run had read:
the person, the port, the implementation, by its file name, the recipient as it declares it then,
with its country and safeguard, and the category, ids and names alone, never a value. What the run
read of other categories is not recorded: `sendsPersonalData` is the app's word for what the port
sends. A run that read nothing of anyone's, or only the ids, discloses nothing, nor does any call
through an implementation whose `recipient` is `null`, which the checks below hold all the same.

The same transaction refuses the call, before the port is reached, when the person's stream moved
past what the run read: a forgetting, a restriction, a lift or a redaction committed after the read
throws a `ConcurrencyError`, and the run is tried again on the data as it is now, as a command is
after a race. A query's data is the read model's, so its read is fenced by where the read model
stands: its checkpoint, or past the events after it that it does not project. One that lags behind
a forgetting or a redaction refuses the call until it projects it; a change it does not project,
such as a restriction, holds nothing up. The
transaction also refuses, with [`ProcessingRestrictedError`](/reference/errors/), data a
restriction covers that the run names no [basis](#processing-restricted-data-anyway) for. So a
disclosure is either recorded before the event that tells its recipient commits, and the event
names it, or refused, never handed over unseen.

### Who is told, and how

Each of the six events names, in `recipients`, the recipients to tell, read in its own transaction
from what was disclosed: every `port` and `implementation` that data of the person in a category the
event touches went through, with those categories, `retained` and `presumed`. The event is the
outbox. A subscriber of its own, `recipients`, hands each one to the port's handler, with the
implementation the data went through, once at least and in the order of the
person's events, with the timeout, retries and back-off of the policies of the port's aggregate,
[`policies.timeout` and `policies.retry`](/reference/configuration/#policies); a handler that keeps failing is filed as a
[dead letter](/guides/dead-letters/) of kind `recipient`, its handler the port and the
implementation, `customer.mailer.mailchimp`, which
`app.deadLetters.retry` tells again and `discard` closes once the recipient was told by hand. A
recipient whose notice waits for a retry is handed none of its later ones meanwhile; the others are.

So a person whose data went to Mailchimp, and to Brevo once the configuration chose it, has both
told, each through its own implementation. The one the configuration no longer chooses is built, as
at start, the first time a notice needs it, within the handler's time, and closed when the app
stops: it keeps needing what its `create` reads, such as `MAILCHIMP_KEY`, and one that cannot be
built is retried, then filed, as a handler that fails. `bounda status` says how many persons' data
went through each and how many of its notices failed, so an implementation's file, and its
credentials, can go once both are none; but for one [presumed](#recipients-declared-late-renamed-or-removed)
to hold what no disclosure recorded, which counts no one. Each notice
handed out is recorded in the [access log](#who-opened-what), as `recipientNotice`. A forgetting
removes the disclosures it forgot: its event keeps whom it told, and, in the same transaction, a
count by recipient keeps how many persons it took off each and of what, with no one named, which
the [tenant's export](#handing-a-tenant-back) hands back.

A notice of a restriction, a lift or a redaction that a later forgetting of the person as a whole
told the same recipient is superseded: it is not handed over, since it would only bring back what
the recipient had to erase, and the access log records it with `superseded: true`. So a dead letter
of a restriction outlives the person's forgetting, and retrying it afterwards changes nothing.

### Recipients declared late, renamed or removed

A port declared after the store already held events may have sent data no one recorded. The
recipient of the implementation the configuration chose then is presumed to hold every category the
port's declarations ever named, one the code names no
more or retired included, of every person whose data existed then: each event of theirs names it
with `presumed: true`, until a forgetting told it to erase them since, which one told before a
restore presumed it again does not do; and
the worker tells it, presumed, in order, of every forgetting, restriction, lift and redaction the
store recorded before it was declared, a batch of events per pass, while its later notices wait.
`bounda status` says so for as long as it lasts. What a presumed recipient holds is read from the
person's stream: while that stream holds an event a newer Bounda wrote, a forgetting, restriction,
lift or redaction of the person that would tell one fails with
[`SCHEMA_AHEAD`](/reference/errors/#codes), writing nothing, and what the worker would tell it
waits, giving up nothing, until that code runs. An implementation chosen later is presumed to hold
nothing, since all it is sent is recorded, and the first one stays presumed, but for [a restore
that loses its declaration](#disclosures-and-restores). When the first one's
`recipient` is `null`, no one is. If another implementation sent personal data before the port was
declared, deploy the declaration with that one chosen first.

A port renamed keeps what its recipients hold when the new one lists the old key, `"<aggregate or
read model>.<port>"`, in `sendsPersonalData.formerly`, and an implementation whose file is renamed
when its `recipient` lists the old file name in `formerly`:

```ts
// app/domain/customer/infrastructure/mailer/mandrill.ts, mailchimp.ts until now
export const recipient = {
  name: "Mailchimp",
  kind: "processor",
  country: "US",
  safeguard: "standard-contractual-clauses",
  formerly: ["mailchimp"],
} satisfies Port.Recipient;
```

The app moves the disclosures to the new name when it
starts, an event that named the old one tells the new one, and a forgetting that told the old one
counts for the new one. Renamed to one the app declared already, the two are one recipient,
presumed to hold what either was: each event recorded after the rename, a forgetting of the tenant
included, tells it once, under the name it goes by now, of the categories the event touches that
were disclosed to it under either name, or that either declaration presumes it holds. A declaration
presumes only what the store held of a person when it was made, so one made before any event
presumes nothing. What the old one was still to be told of what
came before it was declared is told first, under the old name, of what its own declaration presumes
among the categories each event touches, with an `idempotencyKey` of that name's, and the store
joins the two declarations once neither has anything left to be told. Keep the old key in
`sendsPersonalData.formerly` until then: a start refuses, with a `ConfigurationError`, a port still to be
told of what came before it was declared that no port of the app declares or names in
`sendsPersonalData.formerly`, as its catch-up would never run. `bounda status` says which are still
catching up.

A port the app no longer declares, or an implementation whose file it no longer has, whose recipient
holds data is logged at start; whatever it should be told of is filed at once
as a dead letter with `ConfigurationError`, for an operator to add it again, or name it in the
`formerly` of what took it over, and retry the letter, or to tell the
recipient by hand and discard it. In a rolling deploy that adds an implementation or renames its
file, an instance of the previous code files such letters too, of what it is told meanwhile: retry
them once it has stopped.

### What a disclosure keeps

Each disclosure of a category of a person to a recipient is recorded with the implementation it went
through, by its file name, the recipient's identity then, its name, kind and country, and the
transfer it rested on then: out of the European Economic
Area, its safeguard, the article of the GDPR it rests on, the regime the data went to and any
partial adequacy decision. A later disclosure under the same identity and transfer moves only the
last time of the one recorded; one under another, through another implementation, the recipient moved
to another country, its
declaration resting on another safeguard, or a decision adopted for its country since, is recorded
beside it, from its own first time, so every transfer the person's data went through stays on the
record. Each is kept as it was: a change of the lists, a country that leaves or joins the area, an
article renumbered, a decision amended or struck down, leaves what each past disclosure rested on.
The kind and the transfer are what the GDPR says of it, so they are kept under its name, in the
disclosure's `laws`, with what any other law the app was under then said. A law the app declares
later says nothing of what was disclosed before: the disclosure is told without it.

So `recipientsOf`, the export and the tenant's export list a recipient once under each
implementation, identity and transfer, each under what allowed it when it was made, with its first and last time (articles 15(2)
and 30(1)(e)), and a forgetting counts the person under each of them for the [tenant's
export](#handing-a-tenant-back).

The storage's twenty-first version on SQLite, its twenty-second on PostgreSQL, keeps the
implementation with each disclosure and each count of [forgotten persons](#handing-a-tenant-back).
What a database recorded before it cannot say which one that was, so the migration starts both
tables again empty. A forget ledger's entries of disclosures written before go the same way: the
nineteenth version of its tables removes them. No other entry is touched, and one whose disclosure
the ledger cannot read for any other reason still fails the read.

The next version, the twenty-second on SQLite and the twenty-third on PostgreSQL, keeps each port's
declaration under the implementation chosen then. The migration starts that table again empty too, so
the first start after it presumes the implementation it chooses to hold what the store held, and
tells its recipient, presumed, of every forgetting, restriction, lift and redaction the store
recorded, those it was told of before included, each under a new `idempotencyKey`. Make that start
with the implementation that received the data chosen.

### Disclosures and restores

The first disclosure of each category of a person to a recipient under each implementation, identity
and transfer goes to the [forget ledger](#backups) before the port is called, with all three as they
are then, so a restore that loses it records it again at the next
reconciliation, with the transfer the ledger kept, unless a forgetting of that category came after
it. One the ledger does not take fails the call to the port with
[`FORGET_LEDGER_UNAVAILABLE`](/reference/errors/#codes) before the port is reached.

The ledger does not keep which implementation a port was first declared with. So a copy taken before
that declaration loses who is [presumed](#recipients-declared-late-renamed-or-removed) to hold what
no disclosure recorded: the first start on it presumes the implementation chosen now, and one
presumed before is told only of what the ledger says it was disclosed. If the configuration chose
another since, start the restored app once with the first one chosen.

### Telling the person

`recipientsOf(personId)` on every `BoundaClient` lists the recipients of the person's data, as the
person may ask (article 19): those disclosed data of theirs, with the identity the port declared
then and when it was first and last recorded; those presumed to hold it; and, of each port, the one
its chosen implementation declares now, for a category the person has data of that it received none
of yet and may (article 15(1)(c) asks for those too). Each one with its `port`, its
`implementation`, `name`, `country` and, in `laws.gdpr`, its `kind` and its `transfer`, the
`safeguard` of one out of the European Economic Area, the `article` it rests on, the `regime` the
data goes to and the `partialAdequacy` it rests on, if any, or `null`: for one disclosed data, what
was [kept with the disclosure](#what-a-disclosure-keeps), so a recipient comes once under each
identity and transfer its disclosures of the person were recorded with; for one presumed or
declared, what its declaration says now. Then its `status`, `disclosed`, `presumed` or `declared`,
the `categories` concerned with their basis, in each one's `laws.gdpr`, and `declared`, `false` for a port or an implementation
the app no longer has. The [export](#exporting-a-persons-data) lists the same as `recipients`. Each call is
recorded in the access log, as `recipientsOf`. From the command line:

```sh
bounda recipients c-42
bounda recipients
```

The first prints the person's as JSON; the second, every implementation of the ports that send
personal data, who receives what goes through it, how many persons were disclosed through it, whether
its recipient is still being told what came before it, and its failed notices (see
[the CLI reference](/reference/cli/#bounda-recipients)).

## Restricting processing

A person may ask that their data be kept but not processed for a while: the GDPR's restriction of
processing, article 18. `restrict` is on every `BoundaClient`, next to `forget`, and takes the
ground of article 18(1) the restriction rests on:

```ts
const restricted = await app.restrict("c-42", { ground: "accuracy-contested" });
await app.catchUpReadModels({ through: restricted });
```

| Ground | Article 18(1) | When |
| --- | --- | --- |
| `accuracy-contested` | (a) | the person contests the accuracy of their data, while it is verified |
| `unlawful-processing` | (b) | the processing was unlawful and the person asked to keep the data rather than erase it |
| `legal-claims` | (c) | the app no longer needs the data and the person needs it for a legal claim |
| `objection-pending` | (d) | the person objected under article 21(1), while the objection is weighed: only of a category on `public-task` or `legitimate-interests`, not for [direct marketing](#after-an-objection), or `default` |

Without `categories` the person is restricted as a whole; `restrict("c-42", { ground:
"accuracy-contested", categories: ["contact"] })` restricts those [categories](#categories) alone,
as when the person contests one kind of data. A person may hold several restrictions at once, one
per ground, each with the categories it covers; restricting as a whole on a ground takes the place
of the categories restricted on it. In one transaction `restrict` records the restriction and
appends `ProcessingRestricted` to the stream `bounda:<personId>`, with the ground, the categories,
the [announced lifts](#lifting-a-restriction) it calls off and every restriction the person has
after it, ids and names alone, and it resolves like a command, so `catchUpReadModels({ through })` waits for the read models, and the Durable Object and
React Router wait for them themselves unless `consistency` is `"eventual"`. A restriction that adds
nothing appends nothing and resolves without events. An empty id, a ground the article does not
name, or categories that are empty or that the app does not have are refused with
`ValidationError`, and so is `objection-pending` of a category an objection under 21(1) is not
weighed for: one on another basis than `public-task` or `legitimate-interests`, or for
`direct-marketing`, whose objection weighs nothing. The person as a whole is held on it only while
every category of the app is weighed; otherwise it names the categories the objection reaches, and
the types refuse the call without them. `default`, which declares no basis, may be held. Since
the categories `objection-pending` takes depend on the ground, code that passes a ground held in a
variable narrows it first, `ground === "objection-pending" ? … : …`, as the types ask.

What a [forgetting kept under an exemption of article 17(3)](#categories) is restricted too,
without anyone asking: kept for what the exemption serves alone, and for nothing else, until its
retention ends.

### What restricted means

Restricted data is kept and nothing else, as article 18(2) asks. From the moment the restriction
commits:

- **Commands.** A command that touches a person restricted as a whole is refused with
  [`ProcessingRestrictedError`](/reference/errors/) (`PROCESSING_RESTRICTED`, with the id in
  `personId`) before it runs, and before it is scheduled when it has a `delay`: one whose payload
  names them with `person`, or whose aggregate is the person. So is one whose aggregate's events
  hold data the restriction covers, a field of a restricted category or anything of a person
  restricted as a whole, whoever the command is for, before its handler runs, since the handler
  could hand what it read to a port: an order of a restricted customer is not shipped to the
  address they contest. The store checks again, in the transaction that would write the events,
  that nobody they touch is restricted as a whole and that no field they seal is of a restricted
  category, so a command running when `restrict` commits stores nothing it decided after. `app.commands`
  throws the refusal; nothing is recorded under an `idempotencyKey`, so the same request sent once
  the restriction is lifted runs. An answer already [remembered](#remembered-answers) under a key
  is not replayed either while a restriction covers anyone it names, any category of theirs
  included, since it may quote any of their data.
- **Reactions.** A policy whose event is about a person restricted as a whole, by its `person`
  field or because its aggregate is the person, though it carries none of their data, or whose
  event holds data a restriction covers, a step of a process whose event or [state](#in-a-processs-state) does, and a
  scheduled command whose payload does, wait as a dead letter with `errorCode:
  "PROCESSING_RESTRICTED"` and the person in `person`, before the handler runs. So does a reaction
  whose command is refused, even when the event it handled names nobody: a policy on `Invited`,
  an event of the newsletter, dispatching `registerCustomer` for the restricted customer. A policy
  on the runtime's own events, `PersonalDataForgotten` and the restriction events, runs: they carry
  ids alone, and telling the person is what such a policy is for. So are the notices to
  [recipients](#recipients), and a disclosure to one of data a restriction covers is refused as a
  command would be.
- **Queries.** A query leaves out every row of a read model whose field marked
  [`.person()`](#personal-data-in-read-models) names a person restricted as a whole, or restricted
  in a category a field of the read model marked `.personal()` holds, and every row holding a value
  under a key a forgetting kept ([What a forgetting kept](#what-a-forgetting-kept)). `table` leaves
  them out in the statement itself, so a page and a count are cut after. So does hand-written SQL,
  through `client.unrestricted()` in its `WHERE`: the condition on who is restricted, rendered for
  the basis the query names, so `LIMIT`, `OFFSET` and aggregates count only the rows the query may
  read. `client.get` and `client.all` refuse with `ConfigurationError`, before they run, a
  statement without it, and still drop from what it answers a row of a restricted person it let
  through. A sealed value names its person, so a statement need not select the `.person()` field;
  one that selects a field kept in the clear without it is refused with `ConfigurationError`, as is
  one that selects such a field of a person a forgetting kept a key of without the primary key,
  which tells which key the row's value is under. Nothing else opens a value of a restricted
  person: a direct read of the table and `client.raw` see ciphertext, and a statement through
  `client.raw` leaves restricted rows out only with `client.unrestricted()` in it. Queries read who
  is restricted from a copy kept
  beside the read models, written from the stream as a projection is, so a query right after
  `restrict` may still read the rows until the copy catches up: `restrict` resolves like a
  command, so `catchUpReadModels({ through })` waits for it. See
  [Queries](/guides/read-models/#restricted-rows).
- **What a port answered, or a raw read returned.** A call whose port's
  [`returnsPersonalData`](/guides/calling-the-outside-world/#personal-data-a-port-returns) names
  a restricted person, in a category their restriction covers or as a whole, throws
  `ProcessingRestrictedError` before the handler sees the answer, as `client.rawReadOf` does in a
  query.
- **Dead letters and subscriber failures.** `deadLetters.list` and `get` keep a letter that names a
  restricted person sealed, its error text and fields reading as `null`, and say `restricted: true`;
  so do `subscriberFailures.list` and `get`. A subscriber's last failure whose text is sealed under
  a restricted person is kept past
  [`runtime.subscriberFailures.retention`](/reference/configuration/#subscriber-failures) until
  the restriction is lifted, since keeping the data is what the person asked for, and so is a
  resolved letter that names them past
  [`runtime.deadLetters.retention`](/guides/dead-letters/#keeping-resolved-letters); `bounda status`
  counts both. Once the text no longer opens, its person forgotten since, as a whole or in any
  category, nothing of theirs is left in it, and the restriction keeps it no longer, unless a
  letter names them in the fields of a command a forgetting kept.
- **What a forgetting kept.** A command, a policy or a process step reads a field opened under a
  key a forgetting kept as `null`, as if forgotten: those keys are never lifted, so nothing waits
  for them, and the business goes on with the rest. A query leaves the row out unless it reads on
  `erasure-exemption`.

Projections keep storing, since storing is what a restriction keeps, and a rebuild replays every
event. `forget` and the export stay allowed: a restriction is not an erasure, and the right of
access holds. The export lists the person's `restrictions` and, on each record, the fields a
restriction covers in `restricted`; see [Exporting a person's data](#exporting-a-persons-data).

### Processing restricted data anyway

Article 18(2) allows restricted data to be processed on the person's consent, for legal claims,
to protect the rights of another person, or for an important public interest. Bounda never assumes
one: the call names it, and the [access log](#who-opened-what) records it.

| Basis | Opens |
| --- | --- |
| `consent`, `legal-claims`, `protection-of-rights`, `public-interest` | every restricted value, a restriction asked for or what a forgetting kept |
| `erasure-exemption` | what a forgetting kept under an exemption of article 17(3), for what that exemption serves, never a restriction a person asked for |

- A query reads restricted rows with `includeRestricted`: `app.queries.invoicesOf({ customerId },
  { includeRestricted: "erasure-exemption" })`. The queries its handler composes read on the same
  basis unless they name their own. Its record says `restricted: { basis, persons, personCount }`,
  the restricted persons whose rows it read.
- A command runs on restricted data with `processRestricted`: `app.commands.correctAddress(payload,
  { processRestricted: "consent" })`. Its events carry the basis in `metadata.restrictionBasis`, and
  the access log records the restricted persons it read, as `operation: "command"`. It cannot be
  combined with `delay`: a basis holds when it is given.
- A policy or a process declares the basis it runs on: `export const restricted = "legal-claims";`
  in the policy's module, or in the process's `index.ts`. Its runs on restricted data go ahead, the
  commands it dispatches carry the basis as `processRestricted`, and each run that opened
  restricted data is recorded as `operation: "policy"` or `"process"`. An unknown basis fails the
  start with `ConfigurationError`.
- `deadLetters.list(args, { includeRestricted })`, `deadLetters.get(id, { includeRestricted })` and
  the same option of `subscriberFailures.list` and `get` open what a restriction keeps sealed.

A basis is not a check that the processing is lawful: it says, on the record, why the code that
names it believes it is.

### Lifting a restriction

Article 18(3) asks that the person be told before their restriction is lifted. `unrestrict` takes
how long before:

```ts
await app.unrestrict("c-42", { notice: "7d", ground: "accuracy-contested" });
```

With a duration, it appends `ProcessingRestrictionLiftAnnounced` to their stream, with the grounds
and categories it covers, `liftsAt` and, in `lifts`, each restriction it is to lift, named by the
`ProcessingRestricted` that made it, and schedules the lift that long after, per ground and
category: a policy reacting to that event tells the person. Announcing the lift of a ground and
category again takes the place of the one announced before, which the event names in `replaces`,
so the lift comes when the last announcement says; one of another ground or category adds its own
lifts beside those. A `restrict` on the same ground before then cancels every lift announced on
it, names the announcements in `callsOff`, and is appended even when the person is restricted on
that ground already, since it is what calls the lift off. When it comes due, the worker lifts the
restrictions its announcement named and no other, as whoever announced it. With
`notice: "given"`, for a person told already, it lifts at once. Without `ground` it lifts every
ground, and with `categories` only those categories of restrictions of categories; categories of a
person restricted as a whole on a ground it lifts are refused with `ValidationError`, as is a
notice missing or not positive. Before it lifts or announces anything, and before the worker lifts
what an announcement scheduled, it commits what the forget ledger's stores hold of the person that
the database lacks, and waits while one of them does not answer
([restrictions and restores](#restrictions-and-restores)).

A lift appends `ProcessingRestrictionLifted`, with the grounds and categories lifted, in `lifts`
each restriction it lifted and every restriction the person still has, and schedules a run of the worker that retries, in order, every
`failed` dead letter the restriction caused, each as
[`app.deadLetters.retry`](/guides/dead-letters/#retrying-and-discarding) would, so the policies
run, the processes resume and the scheduled commands are dispatched, without an operator. A letter
that fails again for good stays `failed`, as that failure's letter, for the operator; one that
fails in a way worth retrying, a timeout or a store that does not answer, stays as it was and the
run is retried with the [retry settings](/reference/configuration/#retry) of policies; one refused
because the person is still restricted waits for the next lift. Nothing to lift appends nothing
and resolves without events.

The three events are the runtime's own: a read model may project them from
`projections/bounda/processing-restricted.ts`, `processing-restriction-lift-announced.ts` and
`processing-restriction-lifted.ts`, to show the person as restricted where customer service looks,
and a policy may react from `policies/bounda/<action>-on-processing-restricted.ts` and the others,
to tell the person; every [recipient](#recipients) that received data the change covers is told of
each of the three by the runtime (article 19). They are typed
`ProcessingRestrictedEvent`, `ProcessingRestrictionLiftAnnouncedEvent` and
`ProcessingRestrictionLiftedEvent`.

### Restrictions and restores

A restriction is in the [forget ledger](#backups) before it commits, as a forgetting is, under the
id and time its event will have, by the clock of the instance that was asked. It commits as it was
asked, whatever commits meanwhile: it stands beside a restriction of the same ground another
instance committed first, and calls off, with the lifts it found announced on its ground, those
announced by the time it commits, and the ledger keeps the restriction as its commit said it once
it reads that commit. One whose commit never happened, its process stopped in between, is
committed by the next reconciliation the same way. A restriction that would add nothing and call
off no announced lift writes nothing to the ledger.

The ledger keeps who asked for each change of restrictions, as `as` named them, as it does for a
[forgetting](#what-the-runtime-does-with-it) and a redaction: in the restriction's entry before it
commits, and in the entry of every change once it reads its commit. A change committed later than its call names that actor in `metadata.actor`, as the call
would have: a restriction a lift or the reconciliation commits after its process stopped, a change
the reconciliation commits again after a restore, and one [applied again by
hand](#keeping-the-ledger-short), over whoever applies it. An entry that names nobody, as one of a
change asked by nobody named, is committed again by nobody, or by whoever applies it by hand.

A lift and its announcement write nothing to the ledger before they commit: the ledger reads them
once committed. One whose commit never happened is not made again, after a stop or on a restored
copy: in doubt the person stays restricted, and whoever asked, left without an answer, asks again.
Before it lifts or announces anything, `unrestrict` commits what the ledger holds of the person
that the database lacks, in the store in force and in every [former one](#moving-the-ledger), as
the reconciliation reads them: the restrictions, asked or read committed, and the lifts announced
it read committed. So does the worker's lift of an announcement come due. They count from then: a
lift takes the restrictions with the rest, an announcement names them, and a lift come due finds
the restriction of its ground that called it off or the announcement that put it off. A restored
copy whose worker runs before its reconciliation read the ledger, or while that reconciliation
fails, so lifts nothing by a lift that a restriction made since the copy called off, and no sooner
than an announcement made since put it off to. While any of those stores cannot be read, no
lift of any person commits, since whether a store holds anything of a person is known only by
reading it, and a lift announced there would otherwise stand over a restriction committed without
it: `unrestrict` fails with `ForgetLedgerUnavailableError`, and the lift come due waits, spending
none of its attempts and never given up for it, and is applied once every store answers, as the
error each round logs and `status().forgetLedger.held` show. A store that will not answer again
keeps it waiting until it is taken out of `formerForgetLedgers`
([moving the ledger](#moving-the-ledger)). What the reconciliation leaves for newer code waits for it here too, committing nothing: an
entry of the person recording what only that code knows fails `unrestrict` with
`ForgetLedgerEntryAheadError`, and a change of their restrictions the database lacks that names a
category the app neither declares nor retires with `CategoryAheadError`; the lift come due waits
for either without spending an attempt. A `restrict` whose restriction a lift committed so and took, or announced the lift of,
before it could commit it itself asks it again, under a new id: adding wins. When a freeze of the
tenant refuses it then, it rejects with `TenantFrozenError` as any `restrict` during a freeze does,
and the reconciliation commits what it asked again once the freeze ends.

A restore of a copy taken before a restriction restricts the person again, and one taken before a
lift the ledger read lifts again the restrictions that lift named and no other, each change with
its id and time. No clock decides which: the reconciliation commits again every change the ledger
read committed that the copy lacks, in the order the ledger read them, then the restrictions it
holds only as they were asked: those whose commit it never read, and those it knows by the record
of their application by hand, or by a copy carried of them, that does not say it read them
committed. Each of those calls off the lifts announced it finds on its ground that do not name it,
as its commit may have, so it commits them only in a pass that read every store through, failed in
nothing and left none of the person's lifts announced to apply later: a lift announced before one
of them may lie in a store that did not answer, be the change the pass could not commit, or wait,
for code that knows what it records or, as a copy just made of it, until it is a minute old. Any
other pass leaves them to the next, [copying](#keeping-the-ledger-short) them meanwhile as it
copies any entry it leaves. While a store does not answer, or such a lift waits for newer code, the
instances that run go on treating the person as unrestricted by them, as the error each round
logs, `status().forgetLedger.held` and its `waiting` show; take a store that will not answer again
out of the configuration ([moving the ledger](#moving-the-ledger)). The person's restrictions and the lifts scheduled are then what the changes of
their stream say, in whatever order it holds them, so a copy beside a ledger that read every
commit as it returned ends as the database was: the same restrictions, by the same changes since
the same time, and the same lifts announced. One beside a ledger that read only some is
restricted on everything the database answered, and may be on more. A restriction committed again
after the lift that took it makes none of the rows that lift named, and one committed again after
a lift announced that names it leaves that lift standing, as it was announced once the restriction
had committed. One calls off again every lift its commit called off, a lift announced between its
request and its commit included, whichever of the two commits the ledger read first. Two
announcements of a ground
and category of which neither saw the other, as after a restore, both stand: the lift comes when
the later of the two says, of what both named.

An event committed again keeps its id and its time and tells anew what it found: the lifts
announced a restriction calls off (`callsOff`) and the restrictions a restriction or a lift leaves
the person with (`restrictions`) are those of the copy it is committed on, which may differ from
what the event of the same id said on the database the copy was taken of. So may the order of the
person's events.

A change the ledger holds from before changes named what they change, without `callsOff`,
`lifts` or `replaces`, is committed again in the shape of today's events. A restriction from then
calls off the lifts announced it finds on its ground, as any restriction committed again does; an
announcement from then names nothing, and lifts nothing when due, as on the database it was made
on; a lift from then, which took every restriction that matched it, takes those of its grounds and
categories made by its time, whichever change made them.

### From the command line

```sh
bounda restrict c-42 --ground accuracy-contested --category contact
bounda unrestrict c-42 --notice 7d --ground accuracy-contested
```

See [the CLI reference](/reference/cli/#bounda-restrict-and-bounda-unrestrict).

## Retention

The GDPR's storage limitation asks that personal data be kept no longer than its purpose needs.
Bounda covers the two ways a purpose ends: a person who stops coming back, and something the
domain decides.

### Inactivity

```ts
// bounda.config.ts
export default defineConfig({
  storage: sqlite({ path: "./data/app.db" }),
  runtime: { personalData: { retention: "730d" } },
});
```

With `runtime.personalData.retention` set, the runtime forgets a person no event has named for that
long, as `forget` does, with `reason: "retention"` in `PersonalDataForgotten`. There is no default:
without it nobody is forgotten for inactivity. The setting is app-wide, with no override per
aggregate, because a person's events span aggregates: a customer who places an order is active, as
a customer, whatever aggregate the order is.

Activity is an event of the app's aggregates that names the person, by its field marked `person`
or its aggregate's id, as the [export](#exporting-a-persons-data) finds them. The runtime's own
events on `bounda:<personId>` are not activity: restricting or lifting a restriction does not
start the clock again, and neither does forgetting, which the runtime records instead. A person
active again after being forgotten starts a new clock from that activity; their old events stay
unreadable. A person with any [restriction](#restricting-processing) is left alone while it lasts,
since keeping their data is what they asked for, and is forgotten once it is lifted if they are due
by then; a category's own retention leaves alone only the keys of a restricted category, or of a
person restricted as a whole.

No timer is armed per person. A subscriber of the dispatcher, `retention`, follows the stream from
its first event and records in `bounda_persons` when each person was last active and last
forgotten, with its own checkpoint, in batches, like any subscriber; it shows in the lag, and
started over from the first event it records the same rows. Every pass of the scheduled-command
worker then sweeps: an indexed read of the persons whose last activity is older than the
retention, not restricted and not forgotten since, a bounded batch of them each forgotten in a
transaction of its own. One instance sweeps at a time, under a lease kept in `bounda_checkpoints`
that the others leave alone until it lapses, two minutes after the holder last renewed it; an
instance that stalled past its lease stops at the next person, and the one that took it over goes
on. The deadline is worked out at sweep time from the setting, so a longer one applies at once, to
everyone; a shorter one, or turning it on over a history, destroys nothing until you [accept
it](#changing-the-declaration), and whoever was already inactive for that long is forgotten in the
passes after that. A person named by an event the subscriber has not recorded yet is
left for a later pass, read in the transaction that forgets them, so nobody is forgotten for an
activity the row does not show yet, nor twice when a lease changes hands mid-way; an event stored in
a transaction running beside it may still be forgotten with them, as one a command stores while
`forget` runs may be. A person the sweep could not forget, because their forget failed or their
row is behind, waits on their own, half a minute at first and twice as long after each failure up
to an hour, while the pass goes on with the next ones. The wait is kept on their row in
`bounda_persons`, written only when an attempt does not succeed, so every instance skips them
until it ends and a restart backs off from where it was; their next activity, or their
forgetting, clears it. `nextDueAt()` names the end of that wait, so a host never wakes for them
again at once. A database that cannot keep the wait, read-only after a failover say, pauses the
sweep in that instance instead, for as long and growing the same way.

A host without a polling worker learns of it from `app.nextDueAt()`, which names the earliest
retention deadline with the scheduled commands, so a [Durable Object](/adapters/cloudflare/)
arms its alarm for it.

### End of purpose

The domain knows when a purpose ends, so a [process](/guides/sagas/) decides: "forget the customer
30 days after their account closed, unless it reopens" is a process started by `AccountClosed`,
completed by `AccountReopened`, with a timeout of 30 days whose handler forgets them.

```ts
// app/domain/customer/processes/erasure/index.ts
import type { Process } from "./+types/index";

export const config = ({ events }: Process.ConfigArgs) => ({
  startedBy: [events.customer.AccountClosed],
  completedBy: [events.customer.AccountReopened],
  timeout: "30d",
});
```

```ts
// app/domain/customer/processes/erasure/at-timeout.ts
import type { Process } from "./+types/at-timeout";

export const handler = async ({ aggregateId, forget }: Process.DeadlineArgs) => {
  await forget(aggregateId);
};
```

Policies and processes receive `forget(personId, options)` in their arguments, next to `commands`,
with the same `categories` a client's `forget` takes. It
forgets as `forget` on the app does, with `reason: "requested"`, inside the run's own unit of work:
the forgetting commits with the run's commands and its step, in the same transaction, or not at
all, so a run that fails and is retried forgets once. It resolves at once, before the commit, and
rejects an empty id with `ValidationError`. The `PersonalDataForgotten` it appends is caused by the
event the handler reacted to, one hop deeper, as its commands are.

### Each category for its own time

"Keep the invoices six years, the profile thirty days" is two [categories](#categories), each with
its retention. A declared category is forgotten on its own once the person has been inactive for
its retention, as `forget(person, { categories })` does, with `reason: "retention"` and `whole:
false`: the profile goes thirty days after their last activity, the invoices six years after it,
whatever the other categories do. A category an [exemption](#categories) keeps is forgotten that
way too when its retention ends, even when the app's retention forgot the person as a whole earlier:
that forgetting kept it, and its time runs from the activity it kept.

Activity is the person's, as for the app's retention: any event of the app's aggregates that names
them, whatever category it carries, so a customer who keeps ordering keeps their profile. The sweep
reads each category's keys by their last activity, recorded on every key the person holds in force
by the same subscriber, `retention`, which runs whenever the app has a retention or declares a
category; a key whose category is restricted, or whose person is as a whole, is left alone, and a key the sweep could not
forget waits on its own row, as a person does. `runtime.personalData.retention` is the default
category's retention, and forgets the person as a whole: every category but those a legal
obligation keeps, after which each declared category has nothing left to forget but what was
kept.

## The record of processing activities

Article 30 of the GDPR asks the controller to keep a record of what it processes: the categories
of personal data and of the persons they are about, the purposes, who receives the data and where,
how long it is kept and how it is protected. Most of that is in the app's modules and
configuration, so Bounda prints it:

```bash
bounda personal-data inventory
bounda personal-data inventory --json > record.json
bounda personal-data inventory --markdown > record-of-processing.md
```

It reads the registry and `bounda.config.ts`, as `bounda rebuild` loads them, and opens no
database. As JSON it is what `personalDataInventory` returns, `version` first: the version of its
format, `PERSONAL_DATA_INVENTORY_VERSION`, which a release that changes what a list holds, or adds
one, raises, and which a record printed before Bounda numbered the format lacks. `--law gdpr`, or
`personalDataInventory({ registry, config, law: "gdpr" })`, draws it for one of the [laws the app is
under](#the-laws-the-app-is-under), and fails for one it is not; without it, it says what each of
them asks. Version 2 adds the
fields left unmarked and what an export holds back of each record, and names each field without a
basis in a finding of its own. Version 3 says of each category whether it is
[`retired`](#retiring-a-category). Version 4 says what each category [`holds`](#what-a-category-holds)
and which kinds each field [was found not to](#the-record-of-processing-activities), `isNot`, names
the `implementation` that declares each recipient, and whether it is the one `chosen`, and says in `laws`, as the export does, what each law says of
the record and of each thing it lists, and in each finding's `askedBy` whose record it keeps from
being complete. The record lists:

- each [category](#categories), with the kinds of data it [holds](#what-a-category-holds), its basis,
  the [special categories of data and the criminal
  data](#special-categories-and-criminal-data) among them, with their condition or authority, its
  purposes and those the GDPR has [rules for](#purposes-and-exemptions), its sources, the ports
  whose calls [return its data](/guides/calling-the-outside-world/#personal-data-a-port-returns),
  how long after the person's last activity it is kept, the exemptions of article 17(3) that keep it
  past erasure, and how many fields are in it, a [retired](#retiring-a-category) one marked so;
- each [automated decision](#categories) the app declares, with its categories, logic,
  significance, consequences, whether it profiles, its ground, the special data it decides on and
  its measures;
- each event, command, process state and read model with a field marked `personal` or `person`:
  whose the data is (the field marked `person`, else the aggregate's or the instance's id), each
  personal field with its category and how it is kept (sealed under the person's key, sealed with a
  [blind index](#sealed-at-rest), or [in the clear](#in-the-clear)), and where its copies go: the
  event store, the aggregate's [snapshots](/concepts/long-streams/#snapshots) when it takes them,
  scheduled commands and dead letters for a command, the read model's table, each in the database
  its adapter names, and the jurisdiction that database keeps it in, as its
  [`location`](/reference/configuration/#data-location) declares it, or
  [a Durable Object jurisdiction](/adapters/cloudflare/#data-location), with the transfer when it
  is kept out of `storage`'s: the legal regime it goes to, its safeguard and the article it rests
  on, and on a [partial adequacy decision](/reference/configuration/#partial-adequacy-decisions),
  the decision, whom it covers and what to verify of the provider;
- each [recipient](#recipients) an implementation declares, the one the configuration chooses for each
  port first and the others apart, since data may have gone through them while they were chosen: its
  port, implementation, name, kind, country, the transfer when it is out of the European Economic Area, with the regime, the safeguard and its article, and on a partial adequacy
  decision, the decision, whom it covers and what to verify of the recipient, and the categories it
  receives;
- what the runtime keeps about persons besides those fields: their keys, their activity and
  restrictions, its own events about them, [remembered answers](#remembered-answers) for as long as
  `runtime.commands.idempotencyKeyLifetime` keeps them, dead letters until an operator resolves
  them and then for as long as
  [`runtime.deadLetters.retention`](/guides/dead-letters/#keeping-resolved-letters) keeps resolved
  ones, longer while a person whose data they hold is restricted, the last failure of each subscriber until its next one replaces it or
  [`runtime.subscriberFailures.retention`](/reference/configuration/#subscriber-failures) has passed
  since the subscriber got past it or the app stopped running it, each with the error
  text encrypted under everyone whose data the work read and [held back](#someone-elses-data) from
  an export when that is more than one person, which each record's `withheld` names as the export
  does, what went to each recipient, the
  [master key](#a-master-key), the [tenant key store](#the-tenant-key-store) and each
  [former one](#moving-a-tenants-key-to-another-store), the [forget ledger](#the-forget-ledger) for its
  `keepFor` and no longer than until its tenant is [forgotten](#forgetting-a-tenant) and every
  recipient told, and each [former one](#moving-the-ledger), as `former-forget-ledgers`, the same,
  and the [access log](#who-opened-what) and the [host
  log](#refused-requests) when `bounda.audit.ts` exists, each with where it is kept and, out of
  `storage`'s jurisdiction, the transfer, its regime, safeguard and article;
- whether a [master key](#a-master-key), a [tenant key store](#the-tenant-key-store) and a forget
  ledger are configured;
- the fields marked `notPersonal`, and every other field, in `unmarked`: one that cannot hold text,
  which needs no mark, a moment of a process state, or one the findings below name. With the person
  and the personal fields of each holder, that is every field of every event, command, process state
  and read model, once, for whoever judges what each purpose needs.

What it cannot know is the controller's to add: who the controller, its representative and its
data protection officer are, which categories of persons each person id stands for, and the
security measures outside the app. `--markdown`
writes the record as a document to complete with them.

The command also says what keeps the record from being complete, and exits `1` while anything does,
so a CI step fails on it:

- a field that can hold text and is [marked](#fields-that-hold-no-personal-data) neither
  `personal`, `person` nor `notPersonal`, which only a project that skipped the type check can
  have;
- a field of any type, marked none of them, whose name says personal data;
- a field marked `personal`, or `.personal()` in a read model, whose name says a kind of data its
  category does not say it [`holds`](#what-a-category-holds), unless its own mark says it
  [is not](#a-name-that-says-what-the-field-does-not-hold);
- text no mark reaches: a payload or a state that is not an object, or an object that keeps keys it
  does not declare, as `z.looseObject` and `.catchall()` do, which does not compile either;
- each personal field in the default category, which declares no legal basis, purpose or source,
  so a person's export cannot tell it, named with what holds it: declare
  [categories](#categories) and give each field one;
- [`runtime.telemetry.errorText: "include"`](/reference/observability/#error-text), which puts the
  text of errors, personal data included, in logs no forgetting reaches;
- a store of personal data, the storage, a read model in `readModels`, the tenant key store or the
  forget ledger, or the key wrapper, that declares no
  [location](/reference/configuration/#data-location), so the record cannot say whether keeping it
  there is a transfer out of the European Economic Area.

A name says personal data when one of its words, or two of them joined, is one the GDPR's
definitions point at: an identifier of article 4(1), such as a name (`name`, `firstName`,
`surname`, `username`), contact (`email`, `phone`, `address`, `zip`), a birth date or an age, an
identity document or number (`passport`, `ssn`, `taxId`), money (`iban`, `card`, `salary`), an
online or device identifier (`ip`, `userAgent`, `cookie`, `deviceId`), a location (`latitude`,
`geo`), a trait (`gender`, `nationality`, `photo`, `signature`); a special category of article 9
(`health`, `religion`, `ethnicity`, `biometric`, `sexuality`) or a criminal record of article 10;
and free text written about someone (`note`, `comment`, `message`, `bio`). Words are read apart, so
`birthDate`, `birth_date` and `birthdate` all match, while `latency` never matches `lat`. A field the
list names wrongly, such as `welcomeEmailSentAt`, takes `notPersonal` like any other.

A field marked personal is held to a shorter list, of the words that, in data about a person, say a
kind of data some law protects more than the rest, and is reported when its category's `holds`
names none of the kinds its word may be:

| In the field's name | Kind |
| --- | --- |
| `health`, `medical`, `diagnosis`, `disability`, `pregnancy`, `allergy`, `allergies`, `medication` | `health` or `health-ids` |
| `genetic`, `dna` | `genetic` |
| `biometric` | `biometric` or `biometric-not-identifying` |
| `ethnicity`, `ethnic`, `racial` | `ethnicity` |
| `religion`, `religious` | `beliefs` |
| `political` | `political-views` |
| `tradeUnion` | `union-membership` |
| `sexuality`, `sexualOrientation`, `sexLife` | `sexuality` |
| `criminal`, `offence`, `offense` | `criminal-records` |
| `conviction` | `beliefs` or `criminal-records` |
| `passport`, `ssn`, `nif`, `nie`, `dni`, `nationalId`, `driverLicense`, `taxId` | `government-ids` |
| `iban`, `cardNumber`, `bankAccount` | `bank-or-card-numbers` |
| `cvv`, `cvc` | `credentials` |
| `latitude`, `longitude`, `geolocation`, `gps` | `location` or `approximate-location` |
| `nationality` | `citizenship-or-immigration` |

`race` and `orientation` are left off it, since a race may be run and an orientation may be a
direction, and so is `card`, which may be a loyalty card.

#### A name that says what the field does not hold

A name is a hint, and some mislead: the `passportColor` of a travel wallet a person ordered is
personal, and no passport number. `isNot` on the field's own mark says so, naming the kinds it was
found not to hold, rather than have the category declare data it does not contain:

```ts
export const payload = ({ z, person, personal }: Event.PayloadArgs) =>
  z.object({
    customerId: person(z.string()),
    passportColor: personal(z.string(), { category: "profile", isNot: ["government-ids"] }),
  });
```

A read model's field takes it too, `.personal({ category: "profile", isNot: ["government-ids"] })`.
The record lists it beside the field, for whoever reviews it. It answers for the kinds it names and
no other: a field whose name says two is reported until both are answered. It changes nothing
else: the field is sealed, exported and forgotten as any other of its category. A kind Bounda does
not know does not compile, and the app refuses to start on it, as in `holds`.

## Where the keys live

Each adapter keeps the keys in a table next to the events, `bounda_personal_keys`, one row per
key with the person, the category, the key, the id of the version of the tenant's key it is
wrapped under, its
fingerprint, the person's last activity and, for one an exemption kept past a forgetting, since
when: at most one key in force per person and category. Each key is named by the person and
its fingerprint: the memory adapter
in memory, SQLite and the Durable Object in their database, PostgreSQL in its schema. The
fingerprint is the key's AES-GCM tag of nothing under a nonce no value is ever sealed under, a key
check value: it names the key without revealing anything of it, and the runtime computes it from
the key itself, so it checks every key it reads against it, even one it can never export. Whether a person's processing is restricted, and since when, lives apart, in
`bounda_persons`, since a person without a key is restricted all the same, and so does, with a
retention, when they were last active and last forgotten as a whole. A key is created when the
first event with a personal field of that person in its category is stored, by the transaction
that stores it, and deleted by `forget`. Encryption is AES-256-GCM through WebCrypto, with a nonce per value, on Node and in
`workerd` alike; what the store holds for a personal field is an envelope with the ciphertext, the
person's id, the category unless it is the default one, and the key's fingerprint, which the [global stream](/guides/reading-the-stream/)
shows as it is; a value sealed under a key the person no longer has, because they were forgotten
and registered again, reads as `null` next to what their new key opens. What is read is opened by
that shape, whatever the schema marks, so an event or a delayed command whose handler or caller
writes an envelope itself, in any field, is refused with a `ValidationError`: it could only read
back as `null`, or not at all.

### Three keys deep

A key kept next to the data opens it for whoever reads the database: a dump, a backup, a replica,
a support session. So no key the database holds opens anything on its own. Every key stands in a
hierarchy, envelope encryption as a cloud KMS does it:

- the **master key**, which never enters the database nor the tenant key store: an environment
  variable, a Worker's secret, or a KMS;
- the **tenant's key**, one per tenant, wrapped under the master key and kept in a **tenant key
  store** apart from the tenant's database: another database, a keeper Durable Object, a vault;
- the **persons' keys**, one per person and category, and the **database's key**, which derives
  the [blind indexes](#sealed-at-rest) and seals what the runtime keeps of
  several persons at once (a snapshot's state, a remembered answer that names nobody), all
  wrapped under the
  tenant's key and kept in the database;
- on an engine that encrypts its database files, libSQL's, **each file's key**, random, wrapped
  under the tenant's key and kept with it in the tenant key store, so the file itself opens only
  through the hierarchy (see [Encrypted database files](#encrypted-database-files)).

A copy of the database opens nothing without the tenant key store and the master key; a copy of
the tenant key store opens nothing without the master key. Destroying a person's key forgets the
person, in every copy; destroying the tenant's key [forgets the tenant](#forgetting-a-tenant), in
every copy too, which is what makes a backup or a Durable Object's point-in-time restore safe to
keep after a tenant leaves. The fingerprint of every key stays that of the key, whatever it is
wrapped under, so rotating any level rewrites wrappings and nothing else.

Every app has a tenant, and every tenant has its key, a single-tenant app as much as one of many:
the tenant is `default` unless something names another (see [Tenants](#tenants)).

### A master key

```ts
import { defineConfig, masterKey } from "@bounda-dev/core/config";
import { sqlite } from "@bounda-dev/sqlite";

export default defineConfig({
  storage: sqlite({ path: "./data/app.db" }),
  runtime: {
    personalData: {
      keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY" }),
      tenantKeys: sqlite({ path: "./keys/tenant-keys.db" }),
      forgetLedger: { store: sqlite({ path: "./ledger/forget-ledger.db" }) },
    },
  },
});
```

`from` names the environment variable, never the key, and the app reads it from the host's
environment when it starts: `process.env` in Node, after `boot()` has loaded `.env`, and the
Worker's secrets in a Durable Object. It holds 32 random bytes in base64:

```sh
openssl rand -base64 32
```

A variable that is missing, or holds anything else, fails the start with a `ConfigurationError`
that names the variable, never its value. The keys are wrapped with AES-KW; each master key's id is
derived from it, so a wrong master key is told apart from the right one: reading a key it did not
wrap fails with a `ConfigurationError` saying under which id that key is. `location` declares where
the host whose environment holds the master key runs, `masterKey({ from, location: "eu" })`, and a
storage that declares a [location](/reference/configuration/#data-location) refuses a master key
declared anywhere else, or nowhere: whoever holds the key can open what it protects.

An app whose registry marks a field `personal` needs both `keyWrapper` and `tenantKeys`: without
either it does not start, and the `ConfigurationError` says what to set; nor without a
[forget ledger](#the-forget-ledger). The one exception is `memory()`, whose data goes with the
process: it brings a master key WebCrypto generates and that can never be exported, a tenant key
store and a forget ledger in memory, all gone with the process too. A test app over any adapter
gets the same (see [In tests](#in-tests)).

A project from `create-bounda` comes with both: a master key generated for it in `.env` on Node, or
in `.dev.vars` on Cloudflare, both left out of Git, and a tenant key store where each runtime keeps
one (`./keys/tenant-keys.db` with SQLite, a second PostgreSQL database in `TENANT_KEYS_URL`, the
keeper Durable Object on Cloudflare), and a [forget ledger](#the-forget-ledger) apart from the
database too. In production, set the variable the way the host keeps secrets. On Cloudflare that is
a secret of the Worker:

```sh
npx wrangler secret put BOUNDA_MASTER_KEY
```

Keep the master key and the tenant key store as you keep the database's backups, for as long as
they are kept: lost, either takes every person's data with it, as if each had been forgotten.
`bounda rebuild` reads the master key from `.env` like `boot()`; `rebuildReadModel` takes the
environment as `env`.

Every key exists in the app only as a WebCrypto key that can never be exported. WebCrypto
generates it, wraps it under the key above it and unwraps it straight into a key it seals and opens
with, so its raw bytes never reach JavaScript memory, where nothing could erase them: no string, no
buffer, on Node, in `workerd` or in a test app. The bytes read from the master key's variable are
zeroed once imported; the variable itself is the one copy the host keeps.

One key leaves WebCrypto, because its engine takes nothing else: an [encrypted database
file](#encrypted-database-files)'s key, which libSQL takes as text when it opens the file. The app
exports it at that moment alone, hands it straight to `@libsql/client` and keeps it in no variable,
log or error, zeroing the bytes it came from; libSQL holds it while the file is open, as any engine
that encrypts a file holds its key.

Unwrapped keys are kept in memory: the tenant's versions, and the persons' keys by fingerprint, up
to `UNWRAPPED_KEYS_KEPT` per app, each for `UNWRAPPED_KEY_TTL_MS` (five minutes) from the moment it
was unwrapped, so a command does not pay for unwrapping on every read, and the key of someone no
longer active does not stay usable in the process: keys past their time go at the next read of any
key, and a timer drops them when no key is read, without keeping a Node process alive. A Durable
Object arms no such timer, which would keep it from sleeping: there they go at the next read, or
with the object when the platform evicts it. A forgotten person's key goes once the forget commits,
and the keys the rotation unwraps are not kept. The person's row is still read first every time: a
person forgotten on another instance is forgotten here at once.

### The tenant key store

`runtime.personalData.tenantKeys` takes an adapter pointed at another database than the storage's,
which creates its table there (`bounda_tenant_keys`), or a store of your own from
`defineTenantKeyStore`; on Cloudflare, `durableObjectTenantKeys({ storage })` keeps each tenant's
record in a keeper Durable Object of its own, in the app's jurisdiction, and `kvTenantKeys({ binding
})` in a KV namespace, for an app that names none (see [Cloudflare](/adapters/cloudflare/#tenant-keys)). One store serves any number of
tenants, one record each, and an adapter that points at the storage's own database is refused at
the start: every copy of the database would carry the key that unlocks it.

```ts
import { defineConfig, masterKey } from "@bounda-dev/core/config";
import { postgresql } from "@bounda-dev/postgresql";

export default defineConfig({
  storage: postgresql({ url: process.env.DATABASE_URL }),
  runtime: {
    personalData: {
      keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY" }),
      tenantKeys: postgresql({ url: process.env.TENANT_KEYS_URL }),
      forgetLedger: { store: postgresql({ url: process.env.FORGET_LEDGER_URL }) },
    },
  },
});
```

Put it where the database's backups are not: another database whose backups are kept apart, or
apart for less time, another server, a managed KV or secret store. A store whose backups you keep
as long as the database's is still a second thing an attacker must get, but a tenant's forgetting
then reaches its copies only through the master key, which is in every one of them.

A tenant's record holds every version of its key, each wrapped under the master key with the
master key's id and the version's fingerprint, the random id of the database the key belongs to,
and, once the tenant is forgotten, when and under which event. While the tenant is
[frozen](#freezing-a-tenant) it also holds since when, and the declarations of recipients the
starts meanwhile could not write to the database: a store of your own keeps the record whole, every
field as it was put. A store written by several
instances compares the record's revision and writes it in one step, so two instances never put two
first versions in force; `defineTenantKeyStore` documents what a store of your own must do: get
and put a tenant's record, remove it while it is still at the revision read, and list its tenants
in pages, from a cursor, which a rotation of the master key goes through. A store that cannot
compare and set says `oneWriterPerTenant: true`, as KV's does, and nothing but each tenant's own
writer then rewraps or removes a record there.

The database keeps its half of the binding in `bounda_tenancy`: the tenant it belongs to, the same
random id and when it was bound. An app that serves another tenant than the database's is refused,
and so is a database whose tenant's record belongs to another database, as two databases given the
same tenant name would be: give each database its own tenant, or its own store. A database that
lost its tenant's record while keeping keys wrapped under it is refused too, since starting afresh
would leave those keys unopenable; point `tenantKeys` at the store that holds it.

### Tenants

A tenant is a database with its own key: its events, read models and persons, nothing shared with
another tenant's. Which tenant an app serves depends on the host:

- In a **Durable Object**, the object is the tenant: its name, as `idFromName` gave it, or its id
  when it has none. Every tenant's key lives in one store, under that name.
- In **Node**, `boot({ tenant })`, `BOUNDA_TENANT`, or `--tenant` on the CLI names it; without any,
  the app serves `default` (`DEFAULT_TENANT`), the same tenant as one that names `default`: every
  store, the forget ledger and the tenant key store included, keeps it under that name, so
  `bounda export-tenant default` or `bounda forget-tenant default` reaches what the app wrote
  without a name, and its ports and the access log receive `default` as its tenant either way. An
  empty name is refused. A project that serves several from one deployment exports its configuration as a
  function of the tenant, so each gets its own database:

  ```ts
  export default defineConfig(({ tenant }) => ({
    storage: postgresql({ url: process.env.DATABASE_URL, schema: `tenant_${tenant}` }),
    runtime: {
      personalData: {
        keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY" }),
        tenantKeys: postgresql({ url: process.env.TENANT_KEYS_URL }),
        forgetLedger: { store: postgresql({ url: process.env.FORGET_LEDGER_URL }) },
      },
    },
  }));
  ```

  `boot()`, the CLI and the React Router host call it with the tenant they serve; the React Router
  host boots one app per tenant its middleware's `tenant` names (see
  [React Router](/guides/react-router/#tenants)). `configForTenant` gives the configuration of one
  tenant, for code of your own.

A tenant whose name changes is another tenant: its database is refused with the old name's record.

### Moving a tenant's key to another store

A configuration may move a tenant to another tenant key store: name the new store as `tenantKeys`
and the one it left in `formerTenantKeys`. The tenant's record follows when its app starts: while
the store in force holds no record of the tenant, the start reads the former stores and moves the
record there, whole, before anything reads the store in force, which would otherwise make the
tenant a new key and leave the old one, in the store it left, the only key of its data. Copying the
record there by hand first, with its revision's record as it is, does the same. Either way the
record in the store it moved from is left behind, and nothing in the app reads it again, but it
still holds the tenant's key, wrapped under the master key: a stale copy. It outlives a
[forgetting](#forgetting-a-tenant) unless something reaches it, and it keeps a version
[retired](#rotating-the-tenants-key) since, so data meant to open no more opens with it.

Name the store the tenant left in `formerTenantKeys`, beside the one in force:

```ts
// bounda.config.ts
runtime: {
  personalData: {
    keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY" }),
    tenantKeys: postgresql({ url: process.env.TENANT_KEYS_URL }),
    formerTenantKeys: [sqlite({ path: "./keys/tenant-keys.db" })],
  },
},
```

Nothing records which store a tenant was in before: a record holds the key, not where it was
kept, and a store is reached only through the code and environment that build it. So a store no
configuration names, as `tenantKeys` or among `formerTenantKeys`, is never read. An app opens the
former stores only when it starts while the store in force holds no record of its tenant; the
[record of processing](#the-record-of-processing-activities) lists each, as `former-tenant-keys`,
since it holds keys until they are removed. Keep it there until `bounda tenant-key status` finds no
copy in it.

What moves is the tenant's whole record, its forgetting, its retired keys and the recipients a
freeze holds included. A copy holding the tenant's forgetting moves first, since no copy taken
before it may undo it; else one holding every version and file key the other copies hold, or
retired it, after which they go as copies of the same key. Copies holding keys none of the others
holds move none, nor does anything move while a store the walk reaches cannot be read, since it
may hold the forgetting: the start is refused then with a `ConfigurationError` whose `cause` says
why, rather than making the tenant a key anew. List among `formerTenantKeys` only the store whose
copy belongs to the tenant's database until that copy has moved, then the others again. A tool that
opens the database's [encrypted files](#encrypted-database-files) without starting the app, as
`bounda migrate` does, refuses to make the record anew while a former store holds it. A record that
moved belongs to its database as before: a database that is not its own refuses it, as it refuses
any other database's record.

`bounda tenant-key status` reads every tenant key store the configuration can name, former ones
included, as [`rewrap-master`](#rotating-the-master-key) reaches them, writing nothing, and names
each copy of a tenant's record in a store its configuration does not name as `tenantKeys`, with
what the named store holds of it: the same key, the tenant's forgetting, not all of the copy's
versions and file keys, or no record at all, which exits with `2`; `--json` prints the same as
JSON. `bounda tenant-key remove-stale` moves each tenant's only record and removes the copies,
every tenant's or those it names:

```bash
bounda tenant-key status
bounda tenant-key remove-stale
```

A copy goes only once the named store holds every version and file key it holds, or retired it,
or holds the tenant's forgetting. `retireTenantKeys()` records each version it retires, by id and
check value, and each file key, in the tenant's record, so a copy taken before still goes: what
was encrypted under those keys opens with nothing else, and the tenant keeps nothing that needs
them. One holding keys the named store neither holds nor retired, another lineage of keys under the
same ids or versions written to the store left after the move, stays unless `--despite-lost-keys`
says what was encrypted under them, a backup or the database the copy belonged to, may open no
more. The only record of a tenant never goes: it moves into the store the tenant's configuration
names first, on the terms a start moves it, and goes from the store it was in once it is there,
whatever the options say. A store in force each tenant's own writer alone writes, as KV is, takes
it from the tenant's own app alone.

A copy holding the tenant's forgetting while the named store holds a live record of it means the
tenant was forgotten and later made anew: a start that found no record in the store in force made
it a new key, as starts did before they moved a former store's record. The copy is the only trace
of that forgetting among the stores, so it is neither removed as a copy of the same key nor moved over the live record: `status`
names it, exiting with `2`, and every removal leaves it, `despiteLostKeys` included. Deciding is
yours. A tenant not meant to live again is forgotten again, `bounda forget-tenant`, after which its
copy goes as any forgotten tenant's; for one meant to live again, `--despite-forgetting`
(`despiteForgetting`) removes the copy, its record in the access log saying so, and so does the
tenant's own app, `app.removeKeyCopies({ despiteForgetting: true })`, the way to it from a store
only the tenant's own writer writes, as KV is.

Each store is read once, told apart by the `storeId` it gives: an adapter's gives one from its kind
and options, a KV store from its binding and prefix, a keeper from its binding and jurisdiction,
and a store of your own that a configuration defines anew for each tenant should give one, such
as the name of its database, never a secret. Without it, each definition is a store of its own:
`status` counts it once per definition, and before it removes a copy, `remove-stale` writes it
again and reads the named record, which moves with it exactly when they are one store, and refuses
then, the tenant's own record untouched. It does so for every removal, since two stores told apart
by their `storeId` may still be one database reached two ways.

A store each tenant's own writer alone writes, as KV is, is never written from outside: the
tenant's own app is that writer. `app.removeKeyCopies()` removes the copies of its own tenant's key
on the same terms, from any store, KV included: given the project, as `boot()` creates the app, it
reaches every store the project's configurations name; without it, the stores its own
configuration names, `formerTenantKeys` included, as a Durable Object's does, which `createWorker`'s
`scheduled` calls for every tenant a former store holds (see
[Cloudflare](/adapters/cloudflare/#moving-tenant-keys)). `remove-stale` exits with `2` while a copy
is left or a store could not be listed, naming each. `inspectTenantKeys` and
`removeStaleTenantKeys` from `@bounda-dev/core` do the same in code, with `projectConfig` and
`tenants` from `loadProject`, as `rewrapTenantKeys` takes them.

### Rotating the master key

Generate a new key, give it the variable the configuration reads, and move the old one to
`previous`:

```ts
keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY", previous: ["BOUNDA_MASTER_KEY_OLD"] }),
```

The master key wraps the tenant's key alone, so a rotation rewrites one record per tenant and
nothing in any database. Each running app rewraps its own tenant's record on the worker's next
pass, and `status` shows how many versions are left. A tenant whose app does not run, a Durable
Object that sleeps or a tenant no process serves, is reached from the tenant key store itself:

- In Node, `bounda tenant-key rewrap-master` rewraps every tenant every tenant key store the
  configuration names holds, their apps running or not, over each record's revision, so it runs
  safely beside the apps. A configuration that is a function of the tenant may give tenants
  stores of their own: it reaches every store as
  [`forget-ledger prune --all-tenants`](#keeping-the-ledger-short) does, through the tenants each
  store lists and those the `tenants` export of `bounda.config.ts` names, which a configuration
  that gives each tenant a store nothing else lists must export, and rewraps each key under its
  tenant's own key wrapper. It exits with `2` while any tenant's key could not be rewrapped or any
  tenant's stores could not be listed, naming each; `rewrapTenantKeys({ config: projectConfig,
  env, tenants: await tenants() })` from `@bounda-dev/core`, with `projectConfig` and `tenants`
  from `loadProject`, does the same in code, and `listTenantsUnderPreviousMaster` names those left
  in the one store a tenant's configuration names.
- On Cloudflare each tenant's record is written by its own object alone, which KV needs: the
  `scheduled` of `createWorker` wakes every object still under a previous master key, which
  rewraps its own (see [Cloudflare](/adapters/cloudflare/#rotating-the-master-key)).

`bounda tenant-key status` follows a rotation in Node across the same stores, writing nothing: it
names the tenants whose key, in any store, is still under a previous master key of their own
configuration's, so it watches a rotation before `rewrap-master` runs and after, and exits with `2`
while a tenant's stores could not be listed or its record read, since a store not read may hold
keys under a previous master key. `inspectTenantKeys` returns the same in code.

Each app logs once its own tenant's key is rewrapped:

```
this tenant's key is wrapped under the master key in force; remove the previous ones once bounda tenant-key rewrap-master, or the Worker's schedule, finds no tenant left under them
```

Whether another tenant is left is the store's to say: `bounda tenant-key rewrap-master` exits with
`0` only once none is, and on Cloudflare the schedule logs `bounda worker found no tenant left
under a previous master key`. Then remove the old variable and
`previous`. A tenant left under a key the wrapper no longer knows fails to start, saying which,
until the variable is given back.

Destroying the old master key once the backups of the tenant key store taken before the rotation
have expired is what makes those copies unreadable as a whole.

### Rotating the tenant's key

`rotateTenantKey()`, or `bounda tenant-key rotate`, puts a new version of the tenant's key in
force. New keys are wrapped under it at once; the worker rewraps every person's key and the
database's key under it in batches, on every pass, one instance at a time under a lease, and logs
once none is left under an older version:

```
no key is wrapped under an older version of the tenant's key any more; retire them
```

Then `retireTenantKeys()`, or `bounda tenant-key retire`, removes the older versions from the
record: a backup of the database whose keys are wrapped under them opens nothing personal any
more. It refuses while a key is still wrapped under one, and until twice `UNWRAPPED_KEY_TTL_MS`
after the version in force was created, since an instance that read the record before the rotation
wraps under the older version until it reads it again.

### Recovering from a full compromise

Rotating a level rewrites how the keys below it are wrapped, never the keys themselves. Whoever
took the database, the tenant key store and the master key at once holds every person's key and
the database's key unwrapped, and opens with them what any later copy of the database holds. A
reseal replaces them all:

1. [Rotate the master key](#rotating-the-master-key) until no tenant is left under the previous
   one, then remove it.
2. On each tenant, `rotateTenantKey({ reseal: true })`, or `bounda tenant-key rotate --reseal`.
3. Once the reseal has destroyed the old keys, `retireTenantKeys()`, or `bounda tenant-key
   retire`.

The reseal puts a new version of the tenant's key in force and replaces the database's key, keeping
the old one as the previous. The worker replaces each person's key, in force or kept under a legal
obligation, by a new one under the new version, and keeps the old one superseded in
`bounda_superseded_keys` while values are still sealed under it: a read opens them as before, and
the person's new key is the one that seals from then on. Once every key is replaced and
`RESEAL_SWITCH_MS` has passed, twice the key cache's time, every instance seals and indexes under the
new keys, and the worker walks each store a batch at a time, sealing again under the new keys what
it holds of persons: the events and the state of processes, stored and scheduled commands, a
redaction's kept values, dead letters and the text of their errors, layered under several persons as
it is, each subscriber's last failure, and remembered answers, layered or sealed under the
database's key. The snapshots go, and every read model that holds personal data is rebuilt, its
values sealed and its blind indexes computed under the new keys: a rebuild that started earlier
counts for nothing, even one that ended with no event since, and one paused then starts over. Last,
in one transaction, it reads again every scheduled command and dead letter, the stores the runtime
copies sealed values into, and destroys the old keys, keeping only their fingerprints, so a [restored
copy](/guides/backups/#what-is-guaranteed) still forgets whoever a forgetting since named. The
database's previous key goes once the last answer filed under it expires,
`idempotencyKeyLifetimeMs` at most, so a command sent again with its key still finds its answer.

It runs with the app live, a step at a time under a lease, each step resumed where it stood after a
crash or a restart. A value sealed under a key no store keeps any more, of a person forgotten or a
value redacted, is sealed again as `null` under a key no one keeps, so the leaked key no longer
opens it in any later copy. A forgetting, a redaction or a restriction that commits meanwhile is
never undone: each batch is written in a transaction that reads what it rewrites, one at a time with
theirs. `status().keyRotation.reseal`, and `bounda status`, say the step under way: `replacing`,
`events`, `scheduled`, `letters`, `failures`, `answers`, `snapshots`, `read-models`, `sealing`,
`expiring`, then `complete`. Another reseal is refused until it is complete, and a plain rotation
and `retireTenantKeys` until the old keys are destroyed.

What the keys taken still open is what was taken, and any copy made before the reseal: a backup
holds the old keys, wrapped under the versions of the tenant's key retired at the end. Retiring them
leaves such a backup unreadable to anyone without the leaked keys, as for [old backups](#old-backups);
keep them only as long as you need to restore one, and reseal again after restoring it, since the
copy brings the old keys back.

### Encrypted database files

In an app with a key wrapper and a tenant key store, `sqlite({ path })` encrypts its file under a
key of the tenant's own: a random key per file, wrapped under the tenant's key and kept in the
tenant's record. The file, its write-ahead log and every copy of them open only through the master
key and the tenant key store, so once the tenant is [forgotten](#forgetting-a-tenant) none of them
opens, its read models' columns [in the clear](#in-the-clear) included. `encrypt: false` keeps a
file in the clear; a libSQL server, such as Turso, encrypts by its own means and is left as it is.

The record keeps each file's key under the path the adapter is given, so keep the path as it is. A
file in the clear, or under an earlier key, is encrypted under the key in force, in place, when the
app starts with the file to itself. While another connection has it open, another process's or one
this process closed and libSQL has not let go of yet, it opens as it is and the app logs that it
left it so; from then on the worker tries again through the app's own connection every
`FILE_ENCRYPTION_RETRY_MS` (a minute), logs a warning each time it finds the file still held, and
encrypts it as soon as no other connection has it open, as the next start does. Until then
`app.status().files` and `bounda status` say which file is still `"clear"` or under an `"earlier"`
key, `bounda rekey` encrypts it once the other processes have let go, exiting with `2` while one
still holds it, and `forgetTenant` refuses while a file is in the clear, since forgetting would
leave it readable. A start that stops halfway leaves `<file>.bounda-encrypting` beside the file,
naming the key it was encrypting from: leave it, and the next start opens the file under that key,
which rolls back what was half written, and finishes. A copy restored under another path opens under
the key of the file it copies, and is encrypted under its own. A file in the clear that another
tenant's database is bound to is left as it is, and the start fails; so does a new file whose
tenant's record keeps another database's keys alone. An app bundled without libSQL's native module
in reach still encrypts its files, with the caveats [In a bundle](/adapters/sqlite/#in-a-bundle)
names.

[Rotating the tenant's key](#rotating-the-tenants-key) gives each file a new key too: the app that
rotates moves the file under it as soon as no other connection holds the file, and the others
within `FILE_ENCRYPTION_RETRY_MS` or at their next start. Retiring the older versions destroys a
file's earlier keys only once the file is recorded under its new one, never before: a backup taken
earlier opens no more from then on.

Only what holds the keys opens such a file: the app; `bounda migrate`, `bounda forgotten` and
`bounda rebuild`, which read the master key from the environment as the app does; and a script of
yours through `withEncryptedFiles` from `@bounda-dev/core`, which runs on the configuration with
every file opened under the tenant's keys. A backup tool copies the file, and its `-wal`, as they
are.

### Upgrading from a version before tenant keys

A database written by a version of Bounda that wrapped the persons' keys under the master key, or
kept them as they were, opens as it is: the first start creates the tenant's key and binds the
database, and the worker rewraps every key under the tenant's, as a tenant key rotation does,
reading each raw key once, the only time a key's bytes reach JavaScript. The database's key of such
a version is replaced by one wrapped under the tenant's key, and the blind indexes are computed
again under it. The migration deletes the snapshots, whose states were kept in the clear, and the
answers remembered for rejections, whose messages may quote what a caller sent: the streams fold
from their events, and a command sent again after the upgrade runs again.

### A KMS or a vault

`masterKey` keeps the master key in the app's environment. A KMS, Vault's transit engine or an HSM
keeps it out of the app altogether: give `keyWrapper` an implementation of `KeyWrapper` through
`defineKeyWrapper`, which receives the host's environment when the app starts. With AWS KMS:

```ts
import { DecryptCommand, EncryptCommand, KMSClient } from "@aws-sdk/client-kms";
import { defineConfig, defineKeyWrapper } from "@bounda-dev/core/config";
import { sqlite } from "@bounda-dev/sqlite";

const kms = defineKeyWrapper(({ env }) => {
  const keyId = env.BOUNDA_KMS_KEY_ID;
  if (keyId === undefined) throw new Error("Set BOUNDA_KMS_KEY_ID to the KMS key's ARN");
  const client = new KMSClient({});
  return {
    kid: keyId,
    wrap: async (key) => {
      const { CiphertextBlob } = await client.send(
        new EncryptCommand({ KeyId: keyId, Plaintext: key }),
      );
      if (CiphertextBlob === undefined) throw new Error("KMS returned no ciphertext");
      return CiphertextBlob;
    },
    unwrap: async ({ kid, wrapped }) => {
      const { Plaintext } = await client.send(
        new DecryptCommand({ KeyId: kid, CiphertextBlob: wrapped }),
      );
      if (Plaintext === undefined) throw new Error("KMS returned no plaintext");
      return Plaintext;
    },
  };
}, { location: "eu" });

export default defineConfig({
  storage: sqlite({ path: "./data/app.db", location: "eu" }),
  runtime: {
    personalData: {
      keyWrapper: kms,
      tenantKeys: sqlite({ path: "./keys/tenant-keys.db", location: "eu" }),
      forgetLedger: { store: sqlite({ path: "./ledger/forget-ledger.db", location: "eu" }) },
    },
  },
});
```

`location` declares where the KMS keeps the key, the region of its ARN: one outside the storage's
location is refused without the `safeguard` its country takes, since encryption protects the data from a transfer only
while the key stays where the data is (see [stores in another
jurisdiction](#stores-in-another-jurisdiction)).

`kid` is stored next to every version of the tenant's key the wrapper wraps; `unwrap` receives it
back, with what `wrap` returned. A KMS needs the key's raw bytes, so the tenant's key exists as bytes
while `wrap` and `unwrap` run, and only then: the runtime zeroes the array it gives `wrap` once it
settles, and imports what `unwrap` resolves as a key that can never be exported and zeroes that
array at once. So resolve a `Uint8Array` of your own, as the SDK hands it, and keep no copy of
either. The persons' keys never reach the KMS: the tenant's key wraps them inside WebCrypto. The
runtime checks the key `unwrap` answers against its fingerprint, so a wrapper that answers with
another key fails loudly instead of sealing data under it. KMS rotates a key's material itself and
keeps decrypting under the old one with the same ARN, so `kid` does not change; moving to another
KMS key is a rotation as above, with the old ARN in `previous`. Each instance asks KMS once for each
version of its tenant's key, and once more every five minutes while it runs.

A wrapper that fails, because KMS is unreachable, fails the command that needed the tenant's key,
which the caller or the reaction's retry sees; the person's data is not touched.

### Stores in another jurisdiction

Every store is kept under the legal regime of where `storage` declares the app's data is, unless
chapter V of the GDPR allows keeping it under another: the keys in a country an adequacy decision
covers whole and the data in the EU, say. See how [locations are
compared](/reference/configuration/#data-location). The store declares its `location`, and the
`safeguard` a [recipient](#a-transfer-by-its-country) there takes, but for a derogation:

```ts
export default defineConfig({
  storage: postgresql({ url: process.env.DATABASE_URL!, location: "eu" }),
  readModels: {
    search: postgresql({
      url: process.env.SEARCH_URL!,
      location: "us",
      safeguard: "standard-contractual-clauses",
    }),
  },
  runtime: {
    personalData: {
      keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY", location: "ch" }),
      tenantKeys: sqlite({ path: "./keys/tenant-keys.db", location: "ch" }),
      forgetLedger: { store: sqlite({ path: "./ledger/forget-ledger.db", location: "eu" }) },
    },
  },
});
```

- A store kept under another regime without the safeguard it takes is refused when the app starts,
  with a `ConfigurationError` that names it, its location and regime and the safeguards it may
  declare. So is a safeguard where none is taken, a safeguard on `storage` itself or under a
  `storage` that declares no location, and a `derogation`, which article 49 allows for occasional
  transfers alone, never for a store that keeps data as long as the app runs.
- In Canada, Japan, the Republic of Korea and the United States, `"fedramp"` and `"fedramp-high"`
  included, the adequacy decision covers some providers alone, so the safeguard that names it says
  you verified the provider is one: see [partial adequacy
  decisions](/reference/configuration/#partial-adequacy-decisions).
- The [record of processing](#the-record-of-processing-activities) names each transfer next to the
  store by the legal regime it goes to, `in ch, transferred to CH under adequacy (article 45)`, and
  every person's
  [export](#exporting-a-persons-data) lists it in `stores`, as does the tenant's when it is
  [handed back](#handing-a-tenant-back).
- On Cloudflare the keeper takes a `jurisdiction` and a `safeguard` of its own: see [keepers in
  another jurisdiction](/adapters/cloudflare/#keepers-in-another-jurisdiction).
- Bounda states what you declare: the safeguard itself, the clauses signed and the transfer impact
  assessment are yours. See [Data location](/reference/configuration/#stores-in-another-jurisdiction).

## Freezing a tenant

`freezeTenant` holds a tenant read-only: from then on no write of the tenant lands, from the
instance that froze it or any other, however long ago that instance last read the tenant, until
`unfreezeTenant` lifts it. It is what [handing a tenant back](#handing-a-tenant-back) needs, so the
export is one cut of every store, which nothing changes while it reads.

```ts
const { frozenAt } = await app.freezeTenant("acme");
// ... export, check, hand over ...
await app.unfreezeTenant("acme");
```

`bounda freeze-tenant acme` and `bounda unfreeze-tenant acme` do the same from a terminal. The name
must be the tenant the app serves: a `ValidationError` otherwise. A forgotten tenant rejects both
with `TenantForgottenError`.

The freeze is a fence each store holds and checks itself, in the same transaction as every write:
a row of the database's (`<prefix>tenant_fence`), and the same in the database of each read model
that has one of its own; a row of the [forget ledger](#the-forget-ledger)'s, for the tenant; and
`frozenAt` on the tenant's record in the tenant key store. A write the fence refuses rejects with
`TenantFrozenError` (`TENANT_FROZEN`, with `tenant` and `frozenAt`) and keeps nothing of it: a
command, a forgetting, a restriction, a redaction, a disclosure to a recipient, a rebuild, a
rotation of the tenant's key, what the worker would write. A write under way when the freeze comes
lands before it: on PostgreSQL every write holds a lock the freeze waits for, on SQLite and in a
Durable Object writes take turns. Reads go on: queries, personal data exports, `recipientsOf`, the
status.

`freezeTenant` raises the fences in this order, and resolves once every one is raised, to
`{ tenant, frozenAt }`:

1. The forget ledger's, so no intention lands that the database would then refuse.
2. What the ledger holds and the database does not, an intention whose commit had not happened yet,
   is committed now, as a [reconciliation](#what-the-runtime-does-with-it) does, young entries
   included: a `forget`, `restrict` or `redact` whose intention landed before the freeze and whose
   own commit the freeze refuses resolves as committed. A committed entry among them says the
   database went back, a [restore](#restores) counted then. An entry that cannot be committed yet
   is not left behind: a redaction that [waits](#correcting-a-persons-data) to apply whole to an
   event stored in an older shape, one that names an event's fields in a
   [schema version](#redactions-across-releases) only newer code reads, an entry naming a
   category this code neither declares nor retires, which newer code wrote, or one that records a
   field or a change of restrictions only newer code knows. `freezeTenant` commits
   the rest, then rejects, with `ValidationError` for the first redaction, `The forget ledger holds
   a redaction, <id>, that waits to apply to an event stored in an older shape, ...`, naming the
   entry it applies where it was applied again by hand, `SchemaAheadError` for the second,
   `CategoryAheadError` for the category, and `ForgetLedgerEntryAheadError` for the last, freezing
   nothing: once the database's fence stands open,
   it lowers the ledger's fence it raised, so the ledger takes every forgetting, restriction and
   redaction again, as the database does. Call it again once the deploy has finished. A redaction
   with a target this code can [never apply](#correcting-a-persons-data) is kept in the ledger,
   warned of, and the freeze goes on, its other targets applied; one that waits for the previous
   code rejects it, as above, until that code has stopped.
3. The database's, and the tenant key store's record.
4. Each read model's. A projection that had not caught up stays where it was, and the export says
   how far each one got.

A copy of the database restored under the app is settled before any of it. Calling it again
resolves to the same freeze, with the time it first took, and finishes one cut short.

On one instance, freezes and unfreezes run one after the other. Beside another instance, as
`bounda freeze-tenant` beside an admin route, or a call tried again on another node, each sets the
ledger's fence and the database's by a compare-and-set, under a token of its own: a freeze raises
the database's fence only over the one it read before it raised the ledger's, and a freeze or an
unfreeze lowers the ledger's fence only from the one it read before it set the database's open. A
call whose compare-and-set finds a fence changed meanwhile reads both again before it goes on. The
tenant key record follows: a freeze writes it frozen only while it stands as the freeze read it
before the database's fence, and an unfreeze lifts it before it opens the database's fence and
again after, going round again when a freeze froze the database in between. So the database is
never frozen while the ledger is open, whatever runs beside, and whatever stops or stalls between
two steps:

- A second freeze freezes over the first's fences, and both resolve to the same freeze.
- Of two freezes whose drains differ, as in a deploy where an entry waits for one release and not
  the other, the one that rejects leaves the ledger frozen once the other froze the database.
- A freeze beside an unfreeze ends with every store and the key record frozen or every one open,
  as whichever of the two set the database's fence last left them.
- A call that stops between two steps leaves at most the ledger's fence raised with the database's
  open, a freeze cut short, which the next freeze or unfreeze finishes, or the key record behind
  the database's fence, which the next call, or the keeper of a freeze the record holds, settles.
- A read model's fence follows the database's: each call sets it to the very fence it gave the
  database, token included, and only while the database still holds that fence, so a delayed call
  never leaves a read model frozen beside an open database, nor open beside a frozen one.

`app.status().frozenTenant` is `{ frozenAt, whole }`, `whole` `false` while a store is not frozen
yet, and `bounda status` prints `frozen tenant: since ...`; `null` while the tenant is not frozen.

Each instance waits with its background work while the tenant is frozen, recording no failure and
no dead letter: it finds out at the first write a fence refuses, or within
`TENANT_CHECK_INTERVAL_MS`, and goes on as soon as it reads the freeze lifted, within the same
time. `getLag()` says it as `frozen`, and `nextDueAt()` is `null` meanwhile, so a Durable Object
sleeps until `unfreezeTenant` wakes it. An app that starts on a frozen tenant serves its reads and
its export, and does what a start writes, such as comparing its database with the ledger, once the
tenant thaws. The declaration of its recipients, the ports it adds and renames, waits in the tenant
key store's record, where every instance reads it: `recipientsOf`, the status, the exports and a
forgetting of the tenant meanwhile, on any instance, an older version's included, see those
recipients as declared already, and the forgetting writes the declaration with it. A start that
comes back with the same declaration adds nothing more. An app that marks nothing personal and
keeps no tenant key store has no record for its declaration to wait in, and no other instance or
later start would see it: its start on a frozen tenant is refused with a `ConfigurationError`
when the declaration changes what the database holds, a port it adds or renames or a category it
adds to one, so start that code once the tenant is unfrozen; one whose declaration the database
holds already starts. A read model in a database of its own that
a restore left behind the stream serves nothing until then, when it catches up. Bounda's own migrations still run on a frozen tenant: they
change the tables' shape, never what a row means, so an export reads the same before and after.
`bounda restore` refuses a frozen tenant, and keeps the fence the database holds whatever the copy's
says. `forgetTenant` still forgets a frozen tenant, which then stays forgotten.

`unfreezeTenant` lowers the fences the other way round: the tenant key store's record first, then
the database's, each read model's, and the forget ledger's last, so an intention never lands in
the ledger while the database would still refuse its commit. Then it writes the declarations of
recipients the record holds, oldest first, so none overwrites a later one, and removes them from
the record. It resolves once every one is lowered and written; calling it on a tenant that is not
frozen writes what a thaw cut short left and lowers nothing. Each declaration is written once,
whichever instance writes it: in one transaction with its claim in the inbox, as a policy's
handler runs once for an event. An instance that stopped before the thaw leaves nothing behind,
and a thaw cut short leaves the rest to the next start, which writes them before its own
declaration, or to the next pass of any instance.

The record is the freeze's own account, kept apart from the database, so a copy restored by hand,
which brings back the fence it held, does not lift it: while the record says the tenant is frozen,
a start, each pass of an instance that runs a worker and each look of one that does not raise
again the fence of any database of the tenant that shows it open, the ledger's first, as a freeze
raises them, and log it. A forgotten tenant's
database is settled again the same way, from its fence. See
[Limitations](/reference/limitations/) for the moments before.

## Handing a tenant back

An app that keeps a customer's data on their behalf, one [tenant](#tenants) each, is their
processor, and article 28(3)(g) of the GDPR asks it, at the end of the service, to delete the
data or to return it, as the customer chooses. `forgetTenant` deletes it (see [Forgetting a
tenant](#forgetting-a-tenant)); `exportTenant` returns it: everything the runtime holds of the
tenant, a part at a time, whatever its size.

```ts
import { createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { tenantExportJsonLines } from "@bounda-dev/core";

const parts = await app.as("operator-7").exportTenant("acme");
await pipeline(Readable.fromWeb(tenantExportJsonLines(parts)), createWriteStream("acme.jsonl"));
```

The name must be the tenant the app serves, and the tenant [frozen](#freezing-a-tenant) in every
store: a `ValidationError` otherwise, before anything is read. It resolves once the header is read,
then hands out, in this order:

| Part | What it holds |
| --- | --- |
| `header` | `format` (`"bounda.tenant-export"`) and `version` (`12`), the tenant, the export's `exportId`, `exportedAt`, the `position` of the stream's head when it began, `frozenAt`, `reached`, how far in the stream each read model's rows and the forget ledger's copy of it got, `forgetLedger` `null` without one, every category of the app as `bounda.personal-data.ts` declares it, whether [`retired`](#retiring-a-category) included, with the `ports` whose `returnsPersonalData` says they return its data, the `stores` kept in another jurisdiction, as a person's export lists them, and every read model, in the order their rows come |
| `person` | each person who holds a key, in force or kept, or whom the runtime keeps a record of, a restriction or, under a [retention](#retention), their activity, once, by id: `lastActiveAt`, `forgottenAt`, the categories they hold data of with `keptUntil` and `restrictedUntil`, their `restrictions`, and the [recipients](#recipients) of their data, as their own export lists them |
| `recipient` | each recipient of the tenant's data, the `person` parts' recipients summed: one per port, implementation, identity it had then, its `country` and what each law says of it included, and status, the categories concerned, the earliest and latest disclosure, and how many `persons` list it so; and each recipient the app declares that no person lists under its identity now, `declared`, for none |
| `forgottenRecipient` | each recipient that persons since [forgotten](#forgetting-a-person) were listed with, one per port, implementation, identity it had then, its `country` and what each law says of it included, and status, `disclosed` or `presumed`: how many `persons` forgettings took off it whole, and each category taken off it with its basis and how many `persons`; never whom, nor when |
| `event` | every event of the stream up to the header's `position`, as the handlers read it today: upcast, its whole `payload` opened, with its `metadata` and the `person` it names; `categories` names the category of each personal field, the one its envelope names for a value the store holds sealed and else the one its marks give, `restricted` the fields the controller may only keep, each by the restrictions of the person its envelope names in that category, and `redacted` the fields a [redaction](#correcting-a-persons-data) sealed for good |
| `scheduledCommand` | every command waiting to run, under its command's current name, its payload opened in the [shape its command takes now](#in-a-commands-payload), with the `persons` it names; `categories` names the category of each personal field as an event's record does, by its envelope for a value held sealed |
| `deadLetter` | every [dead letter](/guides/dead-letters/), whatever its status, its error's text and payload opened, a scheduled command's under its current name and in its current shape, without the `schemaVersion` it was stored in, its payload's `categories` named as a scheduled command's |
| `subscriberFailure` | every subscriber's last failure, its text opened |
| `answer` | every [remembered answer](/guides/idempotent-commands/) that still opens, with the persons it is sealed under |
| `row` | every row of every read model, every field of its view, with the person its field marked `.person()` names |
| `forgetLedgerEntry` | every entry of the [forget ledger](#the-forget-ledger): the persons forgotten, restricted, redacted and disclosed, the one thing about them that has to outlive their data, and the records of entries applied again by hand and the copies of entries carried while they wait, each naming the one it stands for in `appliedAgain`, and the withdrawals of [redactions refused](#correcting-a-persons-data) in their transactions, each redacting no event under the id of the intention it withdraws followed by `:refused` |
| `end` | how many parts of each kind came before it |

Every part names an event type, an aggregate, a policy and a process by the name it has now, what
was stored, filed or recorded before a rename of the
[type](/guides/changing-events/#renaming-an-event-type) or of the [aggregate or the
process](/guides/changing-events/#renaming-an-aggregate-or-a-process) included.

Every value is opened, marked `personal` or not, and nothing is held back. Between a person and the
controller, [article 15(4)](#someone-elses-data) keeps from one person what quotes another; between
the processor and the controller there is nothing to weigh, since all of it is the controller's
data, and so is the rest of each payload, which a person's export leaves out. A value forgotten or
redacted reads `null`, as everywhere: there is nothing left to hand back. A value whose processing
is [restricted](#restricting-processing), or that a forgetting kept under an exemption of article
17(3), is opened too, since keeping it is what a restriction allows, and named in its part's
`restricted`, so the controller goes on only keeping it. No key leaves: what the export opens is
the data, not the means to open it.

Where the tenant's data went, and on what each transfer rests, is in two places. The header's
`stores` are those the app keeps out of the jurisdiction `storage` declares, each with its
`location` and, in `laws.gdpr`, the `transfer` keeping it there is (see [stores in another
jurisdiction](#stores-in-another-jurisdiction)). The `recipient` parts are every recipient the
data went to, may hold it or may receive it, each with its `country` and, in `laws.gdpr`, its
`kind` and, out of the European Economic Area, the `transfer`: its `safeguard`, `article`, `regime`
and `partialAdequacy`, for a disclosure as [kept with it](#what-a-disclosure-keeps). A recipient that moved, changed its
safeguard, or whose country's regime or decision changed between disclosures, comes once under each
identity and transfer its disclosures were recorded with, so each transfer is told under what
allowed it then; version 7 derived the transfer as the export was written. Each person's part says which of them hold their data. A
[forgetting](#forgetting-a-person) removes the disclosures it forgot, so they count in no
`recipient` part: its event, among the `event` parts, names the ports it told, and the
`forgottenRecipient` parts count, under the same identities, how many forgotten persons' data went
to each and of which categories, so the controller's record of where its data went stays whole once
the persons are gone. A person forgotten in part counts under the categories forgotten, and under
`persons` once nothing a recipient was listed with of theirs is left; one forgotten again with
nothing left counts no more. A port or an implementation the app no longer has counts what was
recorded as disclosed to it, not what it was only presumed to hold, which has no identity left. The counts hold no person and no
time: the earliest or latest disclosure of a forgotten person is that person's own, which the
forgetting erased (see [the GDPR reference](/reference/gdpr/#erasure-article-17)). With a [forget
ledger](#the-forget-ledger), the first disclosure of each category of a person to a recipient under
each identity and transfer is also among the `forgetLedgerEntry` parts, for as long as the ledger keeps it, with the recipient's
identity and country then and, in `laws`, the `transfer` it rested on as the ledger kept it when it was
first recorded, `null` in the European Economic Area: its `safeguard`, `article`, `regime` and `partialAdequacy` of that day,
never derived again from what the country is now.

What it leaves out is not data of the tenant's: snapshots, the state of aggregates the events it
holds rebuild; the subscribers' checkpoints, the inbox and the tables' versions, which say how far
the runtime got; and the keys, its own and the tenant key store's. The [access log](#who-opened-what)
and the [host log](#refused-requests) are not the runtime's to hand back: they went to
`bounda.audit.ts`, which is already the controller's, and the access log records the export itself,
`started` before its header is handed out and again when it ends.

`tenantExportJsonLines(parts)` writes it as [JSON Lines](https://jsonlines.org/), one part per line,
each a `{ kind, ... }` as the table names it: a format anything reads a line at a time, documented
by these types (`TenantExportPart` and those it names). `readTenantExport(body)` reads such a file
back, a part at a time, and checks it is whole: a header of this format and version first, every part
in its place, and last an `end` that counts what came before it. It throws at the first thing
out of place, so reaching its end without a throw means the file holds the whole export.

The tenant is frozen, so the export is one cut of every store: the stream up to the header's
`position`, and everything else as it stood when the freeze took effect, which no write of any
instance changes while it reads. The recipients a start on the frozen tenant declared are read as
the record held them when the export began: one that starts meanwhile comes after the cut. Each
page of persons reads the stream twice for the recipients presumed to hold their data, however
many persons it holds. A read model or the ledger's copy of the stream that had not
caught up then stays where it was: `reached` says where, and the rows of a read model are those of
the events up to `reached.readModels[name]`. The export still fails at the end with
`ConcurrencyError`, without its `end` part, should the stream move past that position or come back
shorter while it reads, as after a restore made by hand under the running app. It fails without its
`end` too if the freeze it read under is lifted before it ends, with `ValidationError`, or the
tenant is forgotten meanwhile, with `TenantForgottenError`: each part checks the fence again. Then:

1. Freeze the tenant: `bounda freeze-tenant acme`, or `freezeTenant` from your code.
2. Export it: `bounda export-tenant acme --output acme.jsonl`, or `exportTenant`.
3. Check the file: `bounda check-tenant-export acme.jsonl`, or read it through `readTenantExport`,
   and hand it to the customer.
4. Forget the tenant, if the customer asked for it or the agreement says so: `bounda forget-tenant
   acme --yes`. A legal obligation that keeps some of it (see [Categories](#categories)) is now the
   customer's to honour with the data you handed back, which is what
   `{ despiteLegalObligations: true }` says. Otherwise, lift the freeze: `bounda unfreeze-tenant
   acme`.

An export of a tenant that is not frozen is refused rather than taken as a weaker cut, or under a
freeze of its own: what is handed back under article 28(3)(g) has to be whole and consistent, and
a freeze left behind by an export that stopped half way would hold the tenant read-only with no
one knowing why. Freezing is the operator's step, and the status shows it.

A Durable Object hands its tenant back over RPC: `connect(stub).exportTenant(tenant)` streams the
parts, one JSON per line, read only as they are, and `tenantExportResponse` from
`@bounda-dev/react-router` answers a route with the file (see [React
Router](/guides/react-router/)). Guard any route that serves it: it holds every person's data.

## Forgetting a tenant

When a customer of yours leaves, every person of theirs goes with them. `forgetTenant` destroys the
tenant's key, so nothing personal of the tenant opens again: not in the database, not in any of its
backups, not in a Durable Object's point-in-time restore.

```ts
await app.forgetTenant("acme");
```

The name must be the tenant the app serves: a `ValidationError` otherwise. While a person of the
tenant holds a key a legal obligation keeps (see [Categories](#categories)), it refuses, since that
data must stay: [hand it back](#handing-a-tenant-back) first, then pass
`{ despiteLegalObligations: true }`. The other
exemptions of article 17(3) do not stop it: they let the controller keep data, without requiring it
to. A category the code took off `legal-obligation` stops it the same way until you [accept the
change](#changing-the-declaration). It resolves to
`{ tenant, forgottenAt, eventId, keyCopies }`; `bounda forget-tenant <tenant> --yes` does the same
from a terminal.

It runs in this order, every step safe to run again:

1. The tenant's record in the tenant key store loses every version of its key and records the
   forgetting, when and under which event id. This is the step that cannot be undone, and the only
   one needed: from here on nothing personal of the tenant opens anywhere.
   A copy of the record left in a store the tenant's configuration no longer names, as a
   [move](#moving-a-tenants-key-to-another-store) leaves one, still holds the key: once the others
   are done the app removes every copy it reaches, as `removeKeyCopies()` does, and `keyCopies`
   says which it removed, and those left, logged as an error, which calling `forgetTenant` again,
   on this app or one started on the forgotten tenant, tries again. An app that knows the whole
   project, as `boot()` and the CLI create it, reaches every store the project's configurations
   name; one from `createApp` without `project`, as a Durable Object's, the stores its own
   configuration names, `formerTenantKeys` included. `bounda tenant-key status` names a forgotten
   tenant's copies and exits with `2` while one is left.
2. The fences of the [forget ledger](#the-forget-ledger), the database and every read model's
   database are raised for good, as a [freeze](#freezing-a-tenant)'s are, but `forgotten`: from
   here on no write of the tenant lands from any instance, however long ago it last read the
   tenant, and none ever will. A write that landed before is settled with the rest: a disclosure
   recorded then is among the recipients told, and one the fence refuses never reached its port.
3. The database marks the tenant forgotten, and `TenantForgotten` is appended to the stream
   `bounda:<tenant>`, with the categories the tenant's persons held keys of and the
   [recipients](#recipients) to tell. With a [forget ledger](#the-forget-ledger), the disclosures
   it holds past what the database applied are recorded again first, as a reconciliation would, and
   those every store a [move of the ledger](#moving-the-ledger) left behind holds, read whole, so
   a recipient the database lost is told too; a store left behind that cannot be read is logged,
   and every recipient the app ever sent through is told, `presumed`. The recipients a start on the tenant
   [frozen](#freezing-a-tenant) declared, which the tenant key store's record holds until the thaw,
   are among them, whichever instance forgets it, and their declaration is written then.
4. Every person's key, the database's key, every snapshot, every remembered answer, every
   subscriber's last failure and every dead letter but those of the notices of the forgetting are
   deleted, failed letters too, since no work of the tenant's is retried again, and every read
   model's rows, but those of a read model whose view says it holds no personal data
   (`holdsPersonalData: false`): what another instance would still open with a key it keeps in
   memory, or a projection kept in the clear, is gone.

Once every recipient is told, its notice delivered or its dead letter resolved, the letters of the
notices are deleted, and what the engine keeps beyond the tenant's key goes too: an [encrypted file](#encrypted-database-files)'s keys,
which the record kept under the master key so the notices could still read the file, are
destroyed, and the file and its copies open no more, the app running on an empty database in
memory; the [forget ledger](#the-forget-ledger)'s entries of the tenant and its marks are removed,
the ids of the persons forgotten, restricted, redacted and disclosed to, from the ledger in force
and from every store a [move of the ledger](#moving-the-ledger) left them in, its marks with
them in each that holds its entries or cannot list its tenants: each of
`formerForgetLedgers`, and, in an app that knows the whole project, each store another tenant's
configuration names, reached as `removeKeyCopies()` reaches tenant key stores, each behind the
tenant's fence; each clear is recorded in the [access log](#erasures-restrictions-and-redactions) as
`clearForgetLedger`; and a Durable Object empties its storage. A PostgreSQL database stays, every
read model's rows deleted. The ledger's
entries are kept until then because a copy of the database restored before every recipient was
told appends `TenantForgotten` again, and only the ledger says to whom the copy's data went after
it was taken; once everyone was told, no copy needs them: the tenant key store's record of the
forgetting is what refuses every copy, and a person in one opens nothing without the tenant's key.
Until then the instance that tells the recipients prunes the ledger past [`keepFor`](#keeping-the-ledger-short)
as a running tenant's reconciliation does, and `bounda forget-ledger prune` while none runs. The ledger's fence is raised again before the clear, should the ledger not have answered
at the forgetting, and outlives the clear, so no entry lands after it. The app logs each step:

```
tenant forgotten: its recipients are told, and its forget ledger cleared
```

A ledger that fails to clear logs an error and is cleared again 30 seconds later, and so is a store
left behind, or one a tenant's configuration names that could not be listed, which keeps the
storage until every store is cleared.

From then on the app serves nothing: every command, query, export and other call rejects with
`TenantForgottenError` (`TENANT_FORGOTTEN`), recorded in the [host log](#refused-requests) as
`tenant-forgotten`, and a Worker from `createWorker` answers `410`. Another
instance sees it within `TENANT_CHECK_INTERVAL_MS` or at its first key it can no longer read, and
does the same; until then its reads may still open what its cached keys open, but every write it
makes is refused by the fences, the ledger's included, so nothing it does lands after the
forgetting, nor after the ledger's clear. The worker only tells the recipients: each port that was disclosed data of any of the
tenant's persons, or may have been, gets its `onTenantForgotten`. An app that starts for a forgotten
tenant runs steps 2 and 3 again, so a forgetting cut short by a crash finishes, and a database
restored from a copy taken before it is forgotten again, `TenantForgotten` included, with the id
and time the record keeps. Its recipients are read from the copy, with the disclosures the ledger
holds past what the copy applied; an app without a ledger, or whose ledger cannot be read then,
cannot tell what the copy lost, so every recipient the copy declares, the implementations chosen
earlier included, and those of the ones chosen now are told, `presumed`, and the
error is logged:

```
the forget ledger could not be read for the disclosures the database lost: every declared recipient is presumed to hold the tenant's data
```

A restore found under the running app does the same, and the ledger, if already cleared, adds no
one: every recipient was told by then.

What stays is what was never personal: the events' types, ids, streams and times, the ids of the
persons, and every field the registry does not mark `personal()`, as it is, since Bounda does not
know it describes anyone; personal fields stay as ciphertext no key opens. Mark everything that
describes a person, or a field kept in the clear stays readable after the tenant is gone. A read
model's rows go with the forgetting, but a backup of a read model's database taken before keeps
fields not marked `.personal()` in the clear until it is restored and an app starts on it (see
[Limitations](/reference/limitations/)). What your app does next is yours: delete the database once
nothing needs its skeleton, the tenant's Durable Object with `deleteAll()`, its PostgreSQL schema,
its SQLite file, once its recipients are told, its ledger cleared and its files' keys destroyed:
nothing else does that for a tenant whose app never starts again, and a file deleted while the
record still keeps its keys leaves every copy of it open to the master key. Nor does the runtime
reach `bounda.audit.ts`: the [access log](#who-opened-what)'s records of the tenant, which its
`onPersonalDataAccess` received with the tenant's name, and the [host log](#refused-requests)'s,
which name it in `tenant`, are kept or deleted there, as the sink's retention says.
`app.status().forgottenTenant` says it, as `{ recipientsTold, forgetLedgerCleared,
fileKeysDestroyed }`, `forgetLedgerCleared` `null` for a configuration that names no ledger, in
force or former, and `true` once the ledger in force holds nothing of the tenant and this instance
cleared the stores left behind, and `bounda status` prints
`forgotten tenant: recipients told, forget ledger cleared, no file key kept; the database may be
deleted` once all are; `null` while the tenant is not forgotten. The tenant key store keeps the
record of the forgetting, which is what tells a restored copy to forget again, so keep it at least
as long as any backup of the tenant, and never restore it to before the forgetting, which would
bring the tenant's key back.

### Telling the recipients

A recipient's port module exports `onTenantForgotten`, beside its other handlers, and receives the
event and `persons()`, which lists in pages the ids of the persons whose data went through the
implementation it is handed, once for each implementation that received some:
erase every one of them. With `presumed`, the port was declared after data existed, so it may
hold data no disclosure recorded, sent by a version of the port from before its declaration: erase
whatever it holds of the tenant, not only the persons listed.

```ts
export const onTenantForgotten = async ({ persons, mailer }: Port.OnTenantForgottenArgs) => {
  for await (const personId of persons()) await mailer.erase(personId);
};
```

The notice follows the rules of every other (see [Who is told, and how](#who-is-told-and-how)): retried
on failure, held in a dead letter when it gives up, which `retry` sends again even though the
tenant is forgotten.

## Backups

Restoring a copy of the database taken before someone was forgotten brings their key back, and
with it their data: the only record that they were forgotten was in the database the copy
replaced. The ICO's guidance for backups is to put them beyond use while they exist and, when one
is restored, to apply the erasures again. A forget ledger is how Bounda does the second part.

### The forget ledger

The ledger is a record of every forgetting kept outside the database: for each `PersonalDataForgotten`,
the person's id, the event's id, its time, its reason, the categories it asked for, `null` for
the person as a whole, the fingerprints of the keys in force it covers, and who asked for it, by the
id [`as`](/concepts/ids-causation-and-correlation/#who-acts) gave them, and nothing else. It is
a suppression list, the one thing about a forgotten person that has to outlive their data, so it
holds no field of theirs; a fingerprint is a check value of a key, which opens nothing and names
nothing once the key is gone. Forgetting someone again forgets what that forgetting asked for: a
withdrawn consent again, never the person as a whole, nor the invoices a legal obligation keeps,
and those kept again while their retention runs; a forgetting that only ended what an earlier one
kept asks for nothing, since the retention ends it again on its own. Every change of a person's
[restrictions](#restrictions-and-restores) and every [redaction](#correcting-a-persons-data) goes
to it too, with the events and fields asked for, ids and names alone, and who asked for it the
same way. Give it a store a restore of
the database does not touch:

```ts
import { defineConfig, masterKey } from "@bounda-dev/core/config";
import { sqlite } from "@bounda-dev/sqlite";

export default defineConfig({
  storage: sqlite({ path: "./data/app.db" }),
  runtime: {
    personalData: {
      keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY" }),
      tenantKeys: sqlite({ path: "./keys/tenant-keys.db" }),
      forgetLedger: { store: sqlite({ path: "./ledger/forget-ledger.db" }) },
    },
  },
});
```

Its `store` takes any adapter pointed at another database, where it creates its table,
`bounda_forget_ledger`, the two of its marks and its fence beside it, and `bounda_migrations`, which
versions them (see [what an adapter creates](/adapters/#what-an-adapter-creates)), with the
adapter's `tablePrefix`, the first time it is used: a SQLite file
on another disk or volume for an app on one machine, `postgresql({ url })` on another server, or a
schema of the same server backed up apart. A plain file of the app's own making would be the same
thing with less: the SQLite file already is one, written atomically. An adapter that points at the
storage's own database, which a restore would roll back with it, fails the start with a
`ConfigurationError`. The table keeps each tenant's entries apart, so tenants can share one
ledger. A project from `create-bounda` on Node comes with one: `./ledger/forget-ledger.db` with
SQLite, left out of Git, or a third PostgreSQL database in `FORGET_LEDGER_URL`, since the
instances of a server deployment share one ledger, which a file on one host is not; on Cloudflare,
the keeper below.

An app that declares personal data, a field marked `personal()` or `person()` anywhere in the
registry, a read model that projects bounda's `PersonalDataForgotten`, or a category in
`bounda.personal-data.ts`, does not start without a ledger: `createApp`,
and so `boot`, the CLI, the [React Router host](/guides/react-router/) and a Durable Object, fails
with a `ConfigurationError` that names what declares it and what to set, and with the generated
`.bounda/register.d.ts`, `defineConfig` makes it a type error. `memory()`, and SQLite in memory
(`sqlite({ memory: true })`), bring a ledger of their own in memory, as they bring their keys,
since nothing they keep outlives the process to be restored;
so does a test app over any adapter (see [In tests](#in-tests)). A configured `forgetLedger`
always wins. An app that declares no personal data has no person to forget, and needs none.

On Cloudflare a restore of a Durable Object's storage goes back to a point in time, the ledger
with it if it lived there, so the ledger lives in the tenant's keeper, another Durable Object in
the same jurisdiction:

```ts
import { cloudflare, durableObjectForgetLedger, durableObjectTenantKeys } from "@bounda-dev/cloudflare";
import { defineConfig, masterKey } from "@bounda-dev/core/config";

const storage = cloudflare({ jurisdiction: "eu" });

export default defineConfig({
  storage,
  runtime: {
    personalData: {
      keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY", location: "eu" }),
      tenantKeys: durableObjectTenantKeys({ storage }),
      forgetLedger: { store: durableObjectForgetLedger({ storage }) },
    },
  },
});
```

The Worker exports the keeper's class, `createBoundaKeeper({ registry, config })`, bound as `KEEPER` (see
[Cloudflare](/adapters/cloudflare/#tenant-keys)). There is no ledger in Workers KV, which shows a
key it has taken after no stated bound (see [Cloudflare](/adapters/cloudflare/#the-forget-ledger)).
Anything else is a ledger of your own through `defineForgetLedger`. Its store must be strongly
consistent: every write the ledger accepted, an entry, a mark, a fence, a prune or a clear, shows to
the next read that starts after the write resolved, whatever instance, process or connection reads.
The reconciliation reads past a cursor and never looks below it again, so an entry a read shows
late, however briefly, is never applied again after a restore, and a person a restore brought
back stays readable. A store whose reads may lag its writes, as an eventually consistent key-value
store or a replica read before it caught up (point a database's ledger at its primary), cannot
keep one, whatever delay it would declare: a
ledger that still sets `visibilityDelayMs` fails the start with `ConfigurationError`, and the
type refuses it. A ledger of your own receives the host's
environment, the tenant (`default` for an app that names none), `keepForMs` and
`reconcileEveryMs` when the app starts, and keeps its tenant's entries apart from every other's: it keeps every field of an entry, the
reason, the fingerprints and who asked for it included, which the reconciliation decides by, and adds none of its own,
since a field Bounda does not know reads as one a later version wrote, whose entry waits for it, and `committed: false`
on an intention until the same entry is appended without it, in the same call or a later one,
after which it reads committed whatever is appended again, with the `restriction` of the entry that
turned it committed when that names one, which says the lifts announced a restriction called off
as it committed where its intention could not, and nothing else of what is appended again, and an
intention's `reached`, where the
database stood when it was written, which it may drop once the entry is committed, and a
disclosure's `laws` as they were appended, never derived again, which `ledgerDisclosureOf` from
`@bounda-dev/core/adapter` reads back, and `null` for one it cannot read, one stored before
disclosures kept their `laws` included, which nothing derives, which must never be read
as an entry without a disclosure, a forgetting of the person as a whole: a ledger fails the read
rather than leave it out, but for the entries of disclosures stored before they kept their
`implementation`, which a ledger of your own removes; its `read` returns
entries in the order of their time, then of their event's id, both compared by code point, and `byForgetLedgerOrder` from
`@bounda-dev/core/adapter` sorts them so, and, given a `personId`, only that person's entries, which a
lift reads for the restrictions asked of the person: a ledger that ignores it is read whole instead,
and still works; its `readLanded`, required, returns them in the order it
took them, each with `landed`, past every value it gave a write before, past the `landedAfter`
its `append` was given, the highest landing the database has read, and no lower than the time
the write landed in milliseconds times `LANDED_PER_MS`, an entry turned committed landing again and
one appended again unchanged staying where it landed, and `byLanding` sorts them so: the
reconciliation reads the ledger by landing alone, never by time, so a write that lands late is read
however old its time, and a ledger without `readLanded` fails the start with `ConfigurationError`,
and the type refuses it; its optional `prune` removes the entries older than a
time and resolves to how many it removed, which the access log records; its optional `tenants` lists, in code-point order, every tenant whose entries its store holds,
which [`bounda forget-ledger prune --all-tenants`](#keeping-the-ledger-short) reads; its optional
`storeId`, compared with `===`, is the same for every ledger opened over one store, whichever tenant,
such as the name of its database, never a secret, which tells the prune that definitions made anew
for each tenant share that store, and, as text, tells a copy of the store apart from the store it
was copied from, and is required of one whose definition opens another store
depending on the tenant; its optional `forTenant(tenant)` gives a ledger over its own store for
another tenant, keeping that tenant's entries apart and telling the same `storeId`, which a
definition that opens another store depending on the tenant gives, so a tenant's entries in a
store its definition no longer opens for it are [listed, pruned and applied again](#keeping-the-ledger-short)
there; an entry's `appliedAgain`, on the record of an entry applied again by hand or on the copy of
one [carried](#keeping-the-ledger-short) while it waits, is kept as appended, its `committed` when
`true` included, and `ledgerAppliedAgainOf` from `@bounda-dev/core/adapter` reads it back, `null`
for one it cannot read, which must never be read as the entry it applied: a ledger in a database
fails the read, or leaves the entry out; its `readMark` and `raiseMark` keep marks, numbers whose
highest only goes up, each value with the time the runtime raised it at, which the runtime uses to
tell a copy [restored while the app was stopped](#restores), and its store from every other: it keeps every value with each time it
was raised, highest first and each value at its earliest time first, until its `pruneMarks` removes
those raised before a time but the highest of them; one without `pruneMarks` may keep the highest
value alone, with the time it was first raised, and then counts one restore fewer after two
instances count with one number; its `clear` removes every entry and mark of
its tenant, which the runtime calls once the tenant is [forgotten](#forgetting-a-tenant) and every
recipient told, and resolves `false` when it removed part only, so the runtime calls it again at
its next pass, and leaves its fence as it is; its `fence`, a `TenantFenceStore`, is the tenant's
[freeze](#freezing-a-tenant) or forgetting there: once raised, `append` and `raiseMark` reject
with its error, which `fenceError` makes, and write nothing, and `set` resolves once the writes
under way ended, `nextFence` saying what it leaves (`forgotten` is final): given `{ expected }`,
the fence asked for, its `token` kept, only while the fence stands as expected, token included,
compared and set in one atomic step, which [freezes on several instances](#freezing-a-tenant) rest
on. A ledger several
instances write checks the fence in the same atomic step as the write, a transaction or a compare;
one only the tenant's own writer writes may check it in that writer.
`forgetLedgerContract` from `@bounda-dev/core/adapter/testing` is the test it has to pass, a write
read back at once from a ledger opened anew among its cases.

### What the runtime does with it

Every forgetting writes its intention to the ledger first, and commits after: `forget`, a policy
or process, the retention, `forgetAgain`. So does every restriction, redaction and first
disclosure; a lift of restrictions and its announcement are written once they commit. Nothing is forgotten, restricted, redacted or disclosed that the ledger has not taken:
an intention it does not take, refused or not answered within its `timeout`, fails the call with
[`FORGET_LEDGER_UNAVAILABLE`](/reference/errors/#codes), the ledger's error as its `cause`, and
nothing is changed, so trying again is safe; a policy's run fails and is retried as any other, a
port that would disclose is not called, and the retention holds the person and tries again later.
Commands that touch no personal data never call the ledger.

The intention is the entry the forgetting will be: its event's id and time are set before the transaction, and the transaction appends the event with
them, so the ledger and the database name one forgetting by one id. A policy's or process's
`forget` writes it just before its run's transaction opens, once the run has decided. The entry
reads `committed: false` until the commit returns, which appends it again as committed, as the
stream's copy does after: a committed entry the database lacks was undone by a restore, an
intention it lacks may never have committed.

An intention the ledger's fence refuses, the tenant [frozen](#freezing-a-tenant) or forgotten,
fails the forgetting with the fence's error, and nothing is written. What
happens to an intention whose commit does not happen, because the process stopped in between or
the database refused the transaction, is the same in every case: the next reconciliation
commits it, since forgetting is what was asked, and counts no [restore](#restores) for it. A `forget` that rejects after its intention was
written still forgets the person then; calling it again forgets them at once, and is never an
error. The retention is the one exception, as it decides on the person's activity: a forgetting
the retention made is committed again only while the retention would still forget the person,
read on the database as it is then, so a person who came back, or whose processing was
restricted, keeps their data.

The intention keeps who asked for the forgetting, as a redaction's does, and the stream's copy
keeps who its event names. A forgetting or redaction committed later than its call names that
actor in `metadata.actor`, as the call would have: one the reconciliation commits after its process
stopped, or again after a restore, and one [applied again by hand](#keeping-the-ledger-short) or by
`bounda forget --from`, over whoever applies it. An entry that names nobody, as the retention's, is committed again by nobody,
or by whoever applies it by hand.

An intention names the key the person held when it was written, and a reconciliation commits it
only while the person still holds that key: a key they hold that it does not name was given to
them after, as when they come back and register again, and is kept. That also settles the order
between several intentions of one person, which never changes the result: each commits only while
the key it names is there, so the first to commit destroys it and the others find it gone. A
reconciliation leaves an entry younger than a minute, `FORGET_LEDGER_GRACE_MS` from
`@bounda-dev/core`, to the next one, due once it is old enough: it may be the intention of a
forgetting still committing, which then commits with its own actor. After a restore the instances find, it
commits them at once: the copy cannot be committing any of them. An entry that holds a field this
version of Bounda does not know, as a kind of entry a later one adds, or a change of restrictions of
a type it does not know, is never applied as another kind, which as a forgetting would forget the
person as a whole: the reconciliation leaves it for the newer code that wrote it, applies the rest,
and counts it in `waiting`, and `applyAgain` and `forgetAgain` reject with
[`ForgetLedgerEntryAheadError`](/reference/errors/#codes) before applying any entry.

A `forget` that rejected once its intention was written is [recorded](#erasures-restrictions-and-redactions)
`failed`; the reconciliation that commits it then is recorded as one `reconciliation`, which counts
it in `intended`, as it counts every entry it applies, by kind.

The event store is also the ledger's outbox: a subscriber of the dispatcher, `forget-ledger`,
copies every `PersonalDataForgotten` to the ledger again in batches, with a policy's guarantee,
and the ledger keeps one entry per event however often it receives it, committed from the first
copy. So an intention whose commit the process did not live to append again as committed is
marked committed all the same: a batch the ledger refuses is delivered again, and the subscriber's
lag in `getLag` and `bounda.dispatcher.lag` shows how far behind it is. Configuring a ledger on an
app that already forgot people copies those forgettings first.

When the app starts, before it serves anything, it reads the ledger past a cursor the database
keeps, where the last write it read landed in the ledger, and commits again, under its own id, time
and reason, each forgetting the database does not hold whose person still holds a key it names.
The ledger hands its entries out in the order it took them, so an entry that lands long after its
time, as one whose call was given up for the ledger's timeout and committed only later, is read all
the same: a SQL or Durable Object ledger numbers each write as it commits, behind every one before.
No clock decides what a read reaches. Every write lands past the highest landing
the database has read, whatever the clock of the instance that writes it says, so one written by an
instance whose clock runs behind, or in a store the ledger just moved to, is read all the same. The
database keeps a cursor for each store the ledger is kept in, told apart by a mark the store holds
(`forget-ledger:store`), kept under a name of the configuration that names the store, so a store it
never read, as one the ledger moved to, or a copy the configuration names otherwise, is read from
its first entry, and instances still on a configuration that names the store it left, while a
deploy rolls out, never move the cursor of the new one. Each store the configuration names among [`formerForgetLedgers`](#moving-the-ledger) is read
the same way, after the ledger in force, from the cursor the database keeps of it. After
a normal start that read returns next to nothing. After a restore the cursor went back with the
copy, and the read returns exactly the forgettings made since the copy was taken, the intentions
whose commit never happened included; the read models that show those persons hear of it before
the start resolves, and the app logs how many it committed again, and how many of those were
intentions whose commit the ledger never heard of:

```
committed again forgettings the database did not hold
```

An entry whose forgetting the database holds is skipped even when the person holds a key, since
that key was given to them after they were forgotten. The check and the forgetting are one
transaction, so instances starting together forget a person once. A Durable Object does it on
every cold start; restoring its storage restarts it.

While the app runs, it reads the ledger again every `reconcileEvery`, five minutes unless you set
it. One instance takes each round, whichever finds it due first, and the time of the last round is
kept in the database, so a restore takes it back too and cannot hold the next round off. The
round runs on the worker's passes, in every instance whose role runs the worker; a Durable Object
runs it on the passes it wakes for, never waking for it alone, since restoring its storage
restarts it anyway. A database restored under a running app is reconciled at once, on the next
pass that [finds the restore](#restores).

Each call to the ledger is given up after its `timeout`, ten seconds unless you set it, with
[`FORGET_LEDGER_TIMEOUT`](/reference/errors/#codes); the call may still land after it. The
`timeout` bounds each call, not the start: the start waits for the reconciliation however long it
takes, and a ledger it cannot read fails it with
[`FORGET_LEDGER_UNRECONCILED`](/reference/errors/#codes), the ledger's error as its `cause`;
starting again tries again. The CLI's commands that start the app need the ledger too;
`bounda forgotten` does not, since it reads the event store without starting the app. A round that
fails while the app runs is tried again by the worker after 30 seconds, then twice as long after
each failure, up to an hour. The wait is kept in `bounda_checkpoints`, beside the cursor, so every
instance waits for the longest and a restart backs off from where it was, though a start always
tries once; the first reconciliation that succeeds clears it. While the last round failed, or a
restore found under the running app is not reconciled yet, `getLag()` says
`forgetLedger: { reconciled: false }`; alert on it. An
app without a ledger, one that declares no personal data, reports `forgetLedger: null`.

While it runs, the app also checks after every query, export and read of the dead letters and the
subscribers' failures that the database did not go back to an earlier copy, and hands out nothing
read from one before the ledger is reconciled with it: see
[reads after a restore](/guides/backups/#reads-after-a-restore).

The availability of everything personal depends on the ledger's: while it is down, forgetting,
restricting, redacting and disclosing fail with an error worth retrying, and the app does not
start, though a running app goes on serving every other command. Give it a store at least as
available as the database. In exchange no forgetting is lost to a restore: each is in the ledger
before it commits. An intention the ledger did not take within its `timeout`, whose forgetting
failed, may still land after it, and is then applied by a later reconciliation that reads it, as
forgetting is what was asked. Keep the `forget-ledger`
subscriber's lag near zero, as for any other.

### Keeping the ledger short

The ledger only matters for backups you can still restore. With `keepFor`, an entry older than
that is removed: set it a little longer than your oldest restorable backup.

```ts
forgetLedger: { store: sqlite({ path: "./ledger/forget-ledger.db" }), keepFor: "35d" },
```

The instance that takes a periodic round prunes after it, through the ledger's `prune`, keeping
the oldest entry the round left to apply later, as a [redaction that
waits](#correcting-a-persons-data), and every one after it, and a forgetting older than `keepFor`
is not appended at all. A ledger of your own without `prune`
expires each entry on its own instead, `keepFor` after its forgetting, and never one before an
entry of an earlier time, so the withdrawal of a [refused
redaction](#correcting-a-persons-data), a millisecond after its intention, outlives it. A backup older than
`keepFor` brings back whom the removed entries named, so when you keep backups longer, raise it
first. Without `keepFor` entries are kept until their tenant is [forgotten](#forgetting-a-tenant):
ids, times and fingerprints only, but still the ids of people who asked to be forgotten. The
keeper prunes its own on its alarm.

A ledger that erases its entries on its own, the keeper or one without `prune`, would let go an
entry the rounds leave to apply later once it is `keepFor` old, whatever the app's prune keeps. So
a round that leaves an entry half of `keepFor` old, or `keepFor` less `reconcileEvery` when that
comes sooner, so the round after still finds it, copies it under its own time and a new id: an
entry that names it in `appliedAgain`, which every reconciliation, the prunes and
`bounda forget-ledger stranded` read as it, and `status().forgetLedger` counts once with it. The
copy is an intention, which tells no restore, and names in `appliedAgain` with `committed: true`
an entry the ledger read committed, so a lift or an announcement of a lift the ledger read
committed is still committed again from its copy once that entry is gone. Once
the latest copy is that old, it copies that one again, so one stands for the entry until code that
can apply it runs. `forgetLedgerCarryAge` from `@bounda-dev/core/adapter` gives that age, for a
ledger that erases its entries on its own and wakes an app that sleeps by then. A round that fails
on an entry only newer code can read, as code rolled back to an earlier release does, copies the
same way that entry and every entry it reads after it that the database does not hold, without
reading their events, and any round, the restrictions the ledger knows only as they were asked
that it leaves to the next ([restrictions and restores](#restrictions-and-restores)). A round that
fails reads on from where it stopped only to find the latest copy of each entry it left, and copies
nothing when it cannot read on the ledger in force, where copies are made, so it never copies an
entry again while its copy is young: until it can, a ledger that erases its entries on its own
lets go each one left once it is `keepFor` old, a restriction known only as it was asked included,
which then never commits. A former ledger it cannot read on holds only copies made while it was in
force, and costs one copy more at most.

A ledger in a SQL database is pruned by an app of its tenant that runs. For a
tenant whose app does not run, a stopped one, one that starts only now and then, or a forgotten one
whose recipients are not all told, prune it from the project's root, on a schedule as the backups
run:

```bash
bounda forget-ledger prune --all-tenants
```

It removes an entry older than `keepFor` only once the tenant's database no longer needs it: once
the database's reconciliation has read past it, in the order the ledger took its writes, so an
entry that landed late stays until it reads it, or the database holds what it records. An entry the
database has yet to apply stays, as one a copy restored while the app was stopped lacks, so that
copy is still forgotten again at its next start, after which the next prune removes it; the command
says when it kept one. A forgotten tenant's ledger is pruned past `keepFor` alone, as its app does.
It runs safely beside the tenant's running instances. Each prune, the command's and the runtime's,
is recorded in the [access log](#erasures-restrictions-and-redactions) with how many entries it
removed, the command's as `--actor`. A ledger that erases each entry on its own, with no code
running then, has each recorded as it is written instead, with when it goes, as
`expireForgetLedger`.

An intention whose commit never happened, a forgetting that failed and was asked again, goes too
once nothing can apply it, decided as the reconciliation decides it, with the project's registry
and configuration: the database stands where the intention was written or further, so it tells no
restore, and the person holds no key it covers and names, as the app's categories read them, or,
for a forgetting for inactivity, the retention would not forget them now; for a lift of
restrictions or its announcement, the ledger never read its commit, which nothing makes again; for
a redaction, no field it names holds a value the person's keys still open, as the app's aggregates
mark them. A commit the database lacks goes
the same way once nothing can apply it, if written by the time the latest restore it counted was,
which that restore lost and which tells no other. So the command loads the registry
`bounda generate` writes, as every command that reads the app's modules does.

`--tenant` names one tenant. `--all-tenants` prunes every tenant whose entries a ledger's store
the configuration names holds, each through its own configuration: starting from `--tenant`, or
the default tenant, it lists that tenant's ledger and its tenant key store, then does the same
for every tenant they name, until none is new, reading each store once. A configuration that is
a function of the tenant and gives each tenant a ledger of its own is covered that way, through
the tenant key store they share. One that gives each tenant both stores of its own, so that no
store lists the others, names its tenants in a `tenants` export of `bounda.config.ts`, a list or a
function that resolves to one:

```ts
export const tenants = () => (process.env.TENANTS ?? "").split(",").filter(Boolean);

export default defineConfig(({ tenant }) => ({
  storage: postgresql({ url: process.env.DATABASE_URL, schema: tenant }),
  runtime: {
    personalData: {
      keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY" }),
      tenantKeys: sqlite({ path: `./keys/${tenant}.db` }),
      forgetLedger: { store: sqlite({ path: `./ledger/${tenant}.db` }), keepFor: "35d" },
    },
  },
}));
```

Two adapters of one kind with the same options are one store, and so are ledgers that give one
`storeId`, as an adapter's ledger does, whichever definition opens them: a configuration that
defines its ledger anew for each tenant, over an adapter or a database it names, is one store,
visited once, every tenant it holds pruned in that visit. A ledger of your own without `storeId` is
a store per definition, so define it outside the function, or give it a `storeId`, or each
tenant's resolution makes another store of it, pruned for every tenant it holds. A definition that
opens another store depending on the tenant gives its ledgers a `storeId` and a `forTenant`: a
tenant that moved leaves its entries in a store its definition opens for another tenant now, which
the prune reaches through that tenant's ledger, and prunes for that tenant alone. Each store is
opened as an app opens it, which creates its table where it is missing. A tenant whose
configuration or stores cannot be read is named on stderr, as is one whose entries sit in a store
whose ledger gives no `forTenant`, and the others are pruned. `pruneTenantForgetLedger` and `listForgetLedgerTenants` from `@bounda-dev/core`, with
`projectConfig`, `registry` and `tenants()` from `loadProject`, do the same in code (see the
[CLI](/reference/cli/#bounda-forget-ledger-prune)).

Every store reached is pruned for every tenant it holds, a store the tenant's configuration no
longer names included, as one it named before its ledger moved. There an entry goes only once the
database holds what it records, or nothing can apply it, whatever the cursor read: what the store
would prove of the database, read again, stays. Name the store left among
[`formerForgetLedgers`](#moving-the-ledger), so the app reads it. An entry older than `keepFor` the
database has not applied, kept in the store left behind, that something would still apply, as the
reconciliation decides it, that the ledger the configuration names lacks, or holds only where its
reconciliation has read past, and that the store left holds from before where the
reconciliation reads it, or at all when the configuration does not name it among
`formerForgetLedgers`, no app applies: the command says so on stderr and fails until it is applied again by hand,
after which the next prune removes it. A committed entry the database lacks that nothing applies
any more, a forgetting whose keys an earlier one applied again destroyed, say, stays there while
it tells a restore, written after the latest one the database counted, and the command says nothing of it.

To apply them again, list the tenant's entries no app applies, and apply the list:

```bash
bounda forget-ledger stranded --tenant acme > stranded.jsonl
bounda forget-ledger apply --tenant acme --from stranded.jsonl --actor ops-ana
```

`bounda forget-ledger stranded` reads every store reached, as `--all-tenants` reaches them, for
the tenant's entries, through another tenant's ledger where its own definition does not open the
store for it, and prints, one line of JSON each with the tenant whose entry it is, those its
database lacks, that something
would still apply, and that no reconciliation reads: in a store its configuration no longer names
as its ledger, unless the ledger it names holds them, or the record of their application by hand,
where its reconciliation reads, or the store is among its `formerForgetLedgers` and they sit where
the reconciliation reads that store; or in that ledger, from before there, unless such a record
sits where it reads. A forgetting for inactivity is left to the retention, which decides it again on its
own. `bounda forget-ledger apply` applies each line again, a forgetting, a change of restrictions,
a redaction or a disclosure, in the order given, but for the restrictions the ledger would know
only as they were asked, applied after the rest, as the reconciliation would: decided by the same
checks in the transaction that applies it, under its own id and time, after the app reconciled
the ledger the configuration names first, so the restore what the reconciliation applies tells is
counted, and only once that ledger takes the record of its application: an entry of its own, made now, whose
`appliedAgain` names the one applied. It applies no line of another tenant than the one it serves.
One command takes every kind because the order matters: a
restriction applied again calls off the lifts announced it finds on its ground that do not name it, and a store left
behind holds them interleaved with the rest. Nothing tells that order across two commands: apply
the lifts announced before such a restriction, or both in one list. An entry the database holds is `held`, so the list applies twice
safely; one the ledger the configuration names holds where its reconciliation reads is left to
it, since what the reconciliation applies of an entry the database lost tells it a restore, a
lift, or its announcement, whose application stopped after its record and before its commit
included: the record names it read committed, and the reconciliation commits it from there once
the record is older than `FORGET_LEDGER_GRACE_MS`; one nothing applies any more is refused. A redaction that applies none of its fields while an instance of
the previous code runs, as [a correction](#correcting-a-persons-data) of an event stored in an older
shape may, is left to the reconciliation too: the record of its application waits in the ledger
until that instance stops, or, for a field it names as only that shape holds it, until the backfill
writes the event in its current shape. `--actor` names who does it in each event appended and its
log line. A backup taken between an entry's time and when it was applied again lacks it, and its
cursor read past the entry's time: restored, its reconciliation reads the record of the application,
made after, and applies the entry again, counting the restore its loss tells as it counts any
entry's, with nothing to run by hand. The record is pruned `keepFor` after it was made, so a
`keepFor` as long as the backups kept covers every one taken before it. `listStrandedForgetLedgerEntries`
and `app.applyAgain(entries, { actor })` do the same in code.

### Moving the ledger

A configuration may name another store as `forgetLedger.store`. The store left behind keeps what
it held, the ids of the persons forgotten, restricted, redacted and disclosed to, and once no
configuration names it nothing reaches it. Name it in `formerForgetLedgers`, beside the one in
force:

```ts
forgetLedger: { store: sqlite({ path: "./ledger/forget-ledger-v2.db" }), keepFor: "35d" },
formerForgetLedgers: [sqlite({ path: "./ledger/forget-ledger.db" })],
```

The app's [reconciliation](#what-the-runtime-does-with-it) reads each former ledger after the
one in force, at the start, at its periodic pass and wherever it finds a restore, as it reads the
ledger in force: by landing, from the row the database keeps of where it last read that store,
which a copy restored brings back as it held it. A copy taken before the move, or before a
forgetting the ledger kept only in the store it left, is forgotten again with nothing to run by
hand, and a committed entry there that the database lacks tells a restore, counted once though
the ledger in force holds a copy of it. The app opens each
former ledger when its reconciliation first reads it, at the start, and keeps it open until it
stops: one that cannot be opened or read fails the reconciliation once the others are read, which
is held and tried again as for a ledger in force that cannot be read, and fails the start, and so
does freezing a tenant, which applies every entry the database lacks first. Until it answers, the
reconciliation commits none of the restrictions the ledger knows only as they were asked, and,
since whether it holds anything of a person is known only by reading it, no lift of any person
commits: the lift come due waits, spending none of its attempts, and is applied once the store
answers, and `unrestrict` rejects ([restrictions and restores](#restrictions-and-restores)). Take a
store that will not answer again out of `formerForgetLedgers`, or the lifts come due wait for it:
the next reconciliation commits those restrictions, and the lifts waiting are applied. What only that store held
is lost with it: a copy restored from before those entries lacks them, and a restriction committed
without them calls off none of the lifts announced there; named again once it answers, the store
gives them back, and such a lift then stands beside the restriction that had called it off.
Each is opened with the `keepFor` of the ledger in force, as every walk opens it, so a keeper left
behind keeps its entries that long, and until the tenant is forgotten without one. A
configuration may name former ledgers and no ledger in force: the reconciliation reads them alone,
with the defaults of `forgetLedger`, and a keeper left behind keeps its entries until the tenant is
forgotten. Copying each tenant's entries to the new
store before the move is not needed; an entry read in both is applied once.

The periodic reconciliation then prunes each former ledger that prunes, SQLite, libSQL,
PostgreSQL or a keeper, past the `keepFor` of the ledger in force, after that ledger, as `bounda
forget-ledger prune --all-tenants` prunes a store the configuration no longer names as its
ledger: an entry older than `keepFor` goes only once the database holds what it records or nothing
can apply it, whatever the row says, so one that landed below the row stays for `bounda
forget-ledger stranded` to list. Each prune that removes an entry is recorded as
`pruneForgetLedger`, `named` `false` and `former` `true`. Without `keepFor`, as with no ledger in
force, former ledgers are kept, like the ledger in force, until the tenant is forgotten.

A store that held a tenant's entries is read by a reconciliation only while the tenant's own
configuration names it, as its ledger or among its `formerForgetLedgers`: one another
configuration names, as a tenant that moved between configurations leaves its entries in, is
reached by the commands that walk the project and cleared when the tenant is forgotten, but no
reconciliation reads it. Name every store a tenant's entries were kept in among that tenant's
`formerForgetLedgers`.

A former ledger that is the ledger in force, or an adapter pointed at the storage's own database,
fails the configuration with `ConfigurationError`. Every command that walks the stores reaches it
as a store the configuration no longer names as its ledger: `bounda forget-ledger prune
--all-tenants` prunes it past each tenant's `keepFor`, an entry going only once the database holds
what it records or nothing can apply it, whatever the row says, and fails while it holds an entry
no app applies, one from before where the reconciliation reads that store, which `bounda
forget-ledger stranded` lists and `bounda forget-ledger apply` applies again (see [Keeping the
ledger short](#keeping-the-ledger-short)), with no ledger in force too, where nothing records an
application: a copy taken before it, restored, lacks it again, so apply again what `stranded` lists
after such a restore. A former ledger that cannot be
opened is named on stderr and leaves the rest to go on, as does every other walk, `bounda
tenant-key status` included. `listForgetLedgerTenants` says, of each store that holds a tenant's
entries, which tenants name it among `formerForgetLedgers`, in `former`: a former ledger that no
longer appears among `stores` holds nobody's entries, and can leave the configuration; one that
cannot list its tenants, as a keeper, stays until no backup older than the move is
restorable. When a tenant is
[forgotten](#forgetting-a-tenant), the disclosures a former ledger holds that the database lost are
recorded again, so their recipients are told, and once every recipient is told the tenant's
entries there, and its marks with them, are cleared, behind its fence, as in the ledger in force. A
keeper left behind goes on removing entries past `keepFor` on its own alarm.

A store no configuration names, in force or former, is not reached at all: keep it among
`formerForgetLedgers` until it holds nothing, or until no backup older than the move is restorable
and you clear it by hand.

### Forgetting again by hand

The CLI applies forgettings again by hand, for what the ledger no longer holds, as when restoring
a backup older than `keepFor`, whose entries it pruned. Before restoring, while the old database can still be read, or regularly, as part of
the backups, save who was forgotten since the copy you will restore was taken:

```bash
bounda forgotten --since 2026-11-01T03:00:00Z > forgotten.jsonl
```

Then, once the copy is back:

```bash
bounda forget --from forgotten.jsonl
```

`bounda forgotten` prints one line of JSON per forgetting, the entry a ledger would hold, reading
the event store without starting the app; `bounda forget --from` commits again each forgetting
listed, of the categories it asked for or of the person as a whole, under its own id, time and
reason, as a reconciliation would: unless the database holds it, and only while the person holds a
key in force it covers and names. It records each in the ledger first, as the record of its
application, made now, so a backup taken before then, restored, forgets the person again at its
next reconciliation, and forgets no one the ledger does not take. A
line may also be a bare person's id, for a list kept some other way, which is forgotten as a whole,
as a request, whenever the person holds a key: list only those forgotten after the copy was taken.
`--actor <id>` names who does it on each `PersonalDataForgotten` it appends.
`app.forgetAgain(entries, { actor })` is the same in code, each entry with its `categories`.
Without a backup in play, `bounda forget <person>` forgets a person from the command line, `--category`
naming the categories alone, and `bounda personal-data export <person>` prints their data: see
the [CLI](/reference/cli/#bounda-personal-data-export-and-bounda-forget-person).

### Restores

A copy of the database brings back more than forgotten persons: the waits of the jobs that had
failed, which count failures against data the copy holds as it was. So the runtime finds a
restore, wherever it happens, and then:

- reconciles the forget ledger at once, without waiting for `reconcileEvery` or for a wait the copy
  brought back;
- has every instance forget what it knew of its background jobs, the backfill caught up, the
  rotation complete, the pauses after a failure, the dispatcher's backoff, and read the copy again;
- and, on the instance that found it first, clears the waits the copy brought back, on persons,
  keys, the backfill and the reconciliation.

The attempts of handlers, a policy's, a process's or a scheduled command's, stay as the copy has
them: those runs happened, and what they did through a port is not undone. Each find logs

```
the database went back to an earlier copy; background jobs start over
```

and `bounda status` counts the restores found. How it is found depends on when the copy came back:

| The copy was restored | Found by | What is guaranteed |
| --- | --- | --- |
| under the running app | every instance, on its next pass, before it delivers an event or claims a scheduled command, or within five seconds in the `web` role; with a forget ledger, also after every query and export | Any copy taken before the last write the instances saw, before the newest event an instance read or committed, or, with a forget ledger, before the last mark the ledger holds, which an instance that stops after the copy came back raises past what it saw. A copy taken after all of them differs from the database in nothing but waits, which the jobs read again anyway. |
| while the app was stopped, with a forget ledger | the first instance to start, before it serves anything | Any copy taken before the last mark the ledger holds, which follows every move of the counter and a stop after any write, before a commit the ledger holds and the copy does not, however young, or before the newest event an intention in the ledger saw. A copy goes unseen only when nothing reached the ledger after it was taken, no move of the counter, no commit and no intention written past it: that takes a crash within five seconds of the writes the copy lacks, or a ledger down from them until the app stopped. What the ledger holds of them as intentions is applied again all the same, and `bounda restored` counts the restore. |
| while the app was stopped, without a ledger, in an app that declares no personal data | `bounda restored`, which you run after restoring, or the first instance to start after `bounda restore`, which counts the restore in the copy it puts back | What you declare, or what `bounda restore` counted: the database alone cannot tell a copy from itself. |

Under the running app, every instance moves a counter in `bounda_checkpoints` one forward after
it wrote, at most every five seconds, and remembers what it read: a copy holds less, and the
first instance to see it counts the restore in another row, with the time it counted it, which
every other instance then sees changed, even when the count, made while the ledger could not say
the latest, took a number already counted, or a lower one. An idle instance writes nothing, so neither does its
watch. Every instance also watches the newest event it read, or committed as a forgetting, at its
position: events are only ever appended, so a copy that lost it is found at once, even one taken
in the five seconds before the counter moved. A pass that finds a restore reconciles the ledger before the dispatcher delivers
anything or the worker claims anything, so a scheduled command of someone the copy brought back
never runs; a worker's pass also runs its periodic reconciliation first, so a restore the ledger
tells is handled before anything is claimed or the retention forgets anyone, whose forgetting would
otherwise append an event where the copy lost one and hide it. [Backups and restores](/guides/backups/) has the steps for each engine. With a forget ledger the
counter is also raised in the ledger, as a mark outside the database, which is how a start tells
a copy restored while the app was stopped, and every pass reads it, before the database, so a
copy another instance told the ledger of is found by one that saw nothing of what it lost, and
no move of the counter passes a mark nobody compared. An instance that stops after the copy came
back, before it looked again, counts nothing but raises the mark past what it saw, for the next
look to count. The count of restores goes to the ledger as well: a copy brings back the count it
held, and the next restore still counts past every one found before; a database holding fewer
restores than the ledger counted since the latest restore it counted is a copy from before that
count, a restore. A committed forgetting,
restriction or redaction the ledger holds that the database does not, written after the latest
restore counted, is a restore too, whatever the counter says, found by the reconciliation that
applies it again, at a start, on a round or before a freeze, at once however young it is, or that
finds nothing left to apply, when the same reconciliation forgot that person by an earlier entry.
One written by the time the latest restore was counted is what that restore lost, or one before,
however late a read shows it or the ledger takes it, as a write given up for its timeout and landed
later is, and tells no other: the database keeps the time of the latest restore counted, which a
copy brings back as it held it. An intention whose
commit never came is applied again and is no restore: a process that stopped, or a transaction
that failed, between the intention and the commit leaves no count behind. An intention keeps where
the database stood when it was written, its newest event and its restore generation, after
raising the ledger's mark to that generation: a database at a lower generation, or holding fewer
events, which are only ever appended, went back since, a restore whether the intention committed
or not, unless the intention was written by the time the latest restore was counted, which it tells
already. A commit the ledger does not take as it returns, or while a call to it hangs, is
appended again before every look for a restore and at stop, and a mark it did not take is raised
again on the next look, so a ledger down for a while tells a copy taken before as soon as it is
back. A mark raised before the latest restore counted, which that count could not read, or which
landed only after it, is what that restore left behind: the generation goes past it, counting
nothing, and what the instance read before the copy came back is still compared with the database
as the copy left it. An intention written before the instance started is also compared with
where its first reconciliation found the database, so events the instance appended while no
reconciliation could read the ledger do not hide the ones the copy lost. A forgetting never
depends on the mark: what a restore that goes unseen leaves is waits, which end on their own within
an hour.

An app without a ledger, one
that declares no personal data, has nothing outside the database that says it went back: run, after
restoring:

```bash
bounda restored
```

`app.restored()` is the same in code. It counts the restore, so running instances learn of it
too, clears the waits, and reconciles the ledger at once when there is one. It counts each restore
once: it raises the ledger's mark before it counts, so a ledger that refuses fails it with nothing
counted; one that failed after it counted is finished, not counted again, by running it again or by
the next start. Run again while the database stands exactly where handling the last restore left
it, or after a start or a `bounda restore` that counted the restore, it counts nothing and resolves
`{ counted: false }`. A copy taken at that very moment, restored after the database went on and
crashed before the counter moved, is the same database, and the ledger holds nothing that tells it
either: only you know which it is, and `app.restored({ again: true })`, `bounda restored --again`,
counts it. Once the database was written to, running it again counts another restore: a copy taken
since cannot be told from the database it was copied from, and counting one too many is the safe
side. A copy taken while it ran, restored later, is another restore too: the ledger's mark tells
it, and it is counted. Two instances that handle restores at once leave where the database stood
after the later of the two.

Restore counting is tested against a model of the database, the ledger, backups taken and restored
at any point, crashes and stops, two instances at once, a ledger down or late, and `bounda
restored`: across tens of thousands of interleavings of up to forty steps, every restore that what
the database, the ledger and the running instances hold proves is counted, once, and nothing else
is. Where it counts nothing, the model shows a world without the restore that every look reads the
same: a copy taken between an intention and its commit, the ledger down from the commit until the
instance was gone, is a commit that failed; and an instance whose newest event a copy lost, while
another instance counted a restore since it last read, cannot tell that count from one of this
copy, and takes it as such. Each restore is handled once even when an instance counts one while the
ledger cannot be read and has not read a count made a moment before, and its count then takes that
count's number: every ledger keeps every count with its time, so `bounda status` counts past both
once the ledger can be read again. The model also restores copies through the adapter, as `bounda restore` does in
place on SQLite, whose count the first instance that finds it takes; two such restores with no look
between are handled once, and each is counted.

### Old backups

The ledger handles a backup once it is restored. Rotating the [tenant's key](#rotating-the-tenants-key)
handles the others: retiring the older version once every backup it covers has expired leaves those
backups unreadable as a whole, the forgotten persons with everyone else. A tenant's backups need
nothing of the kind once the tenant is [forgotten](#forgetting-a-tenant): its key is gone, and with
it every copy. After a [reseal](#recovering-from-a-full-compromise), a backup taken before it holds
keys that no longer seal anything the database holds: it opens only through the versions of the
tenant's key the reseal replaced, and opens nothing once they are retired.

## In tests

A test app needs no master key, tenant key store nor forget ledger: without them, `createTestApp`
keeps keys and a ledger of its own in memory for each adapter it is given, the same for every test
app over that adapter, so one opens what another sealed and reconciles with what another recorded.
A `forgetLedger` the test configures is used instead. Tests that open one database through adapters of their own, as two
instances of the app would, pass the same `createTestKeys()` to each:

```ts
import { createTestApp, createTestKeys } from "@bounda-dev/core/testing";

const runtime = { personalData: createTestKeys() };
const first = await createTestApp({ registry, adapter: postgresql({ url }), config: { runtime } });
const second = await createTestApp({ registry, adapter: postgresql({ url }), config: { runtime } });
```

`createTestApp` forgets like any app, and `expectForgotten` checks that nothing of the person is
left readable:

```ts
import { createTestApp, expectForgotten } from "@bounda-dev/core/testing";

const { app } = await createTestApp({ registry });
await app.commands.registerCustomer({ customerId: "c-1", email: "ana@example.com", plan: "pro" });
await app.forget("c-1");
await app.runUntilIdle();
expect(await app.queries.getCustomer({ customerId: "c-1" })).toMatchObject({ email: null });
await expectForgotten(app, "c-1");
```

It looks for every value the person had: each value of a field marked `personal()` that the test
app sealed under a key they no longer hold, in an event, a process's state, a command it stored or
a dead letter, a cancelled command's included, and each value a read model kept in a field marked
`.personal()` for them before its category was forgotten. It searches every place the runtime keeps
something, read as stored, never through the APIs that open fields: every table of the storage
and of each read model's adapter, unmarked columns and JSON documents included, so a projection
that copied the email into a column it did not mark is found; the forget ledger; every entry
the app logged through the test app's `logger`; and every span it started, its attributes, status,
exceptions and events. A test app logs the text of errors so a failing
test says what failed, which an app outside a test does not do by default (see
[`runtime.telemetry.errorText`](/reference/observability/#error-text)): that text, in logs and
spans, is searched only when the test's `config` sets `errorText` itself. A person given a key again after the forgetting
keeps what they gave since: only what was sealed under the keys they lost is looked for.

When it finds a value, it rejects with `NotForgottenError`, whose message lists each place and
says what to do about each kind:

```
Person "c-1" was not forgotten everywhere: 1 place still holds a value of theirs in the clear.
  - "ana@example.com" in bounda_rm_customer_directory, customer_id=c-1, greeting
What to do:
  - A read model kept the value: mark the field .personal(), which seals it under the person's key; for a field kept in the clear with .personal({ clear: true }), project PersonalDataForgotten and delete the row or clear the field.
```

`error.found` holds the same as data: `{ value, store, row, field }` for each. It is a plain
`async` function, so it works under any test runner.

A value is matched whatever its case, inside any longer text: an error message, a log line, a
JSON column. One shorter than `MIN_SUBSTRING_LENGTH` characters is matched only as a whole word,
since `Ana` turns up inside `Banana`; key material and ciphertext are compared whole, never
searched inside, since a short value turns up in random text by chance. Numbers count as their
digits, booleans and `null` not at all, and a value equal to the person's id is never looked for,
since ids stay by design. Give test data values that appear nowhere else, as `ana@example.com`
does.

The options say what else to look for and where:

```ts
await expectForgotten(app, "c-1", {
  values: ["Ana G.", "+34 600 123 456"],
  places: { mailer: mailer.sent },
});
```

- `values`: what a handler or a projection derived from the person's fields, a lowercased
  email or a formatted phone number, which no seal holds.
- `before`: the person's [export](#exporting-a-persons-data), taken before they were forgotten;
  every value it opened is looked for.
- `places`: anything else, under the name the report gives it: what a test double of a port was
  sent, so a test proves the [recipient's handler](#recipients) erased it there too.
- `categories`: the [categories](#categories) to check alone, after
  `forget(personId, { categories })`: what was sealed or kept of the person in them, and the
  fields of `before` in them, are looked for, and the person must hold no key in force of them.

Without `categories` it looks for what was sealed under every key the person no longer holds, so a
category an exemption kept past the forgetting, whose key they still hold, is left out: that
data stays lawfully, and its values may turn up anywhere it was kept. It refuses to pass for want
of something to look for: a person who still holds their keys, or one with no value to look for
and no `values`, rejects with an `Error` saying so, and so does one who still holds a key in force
of a category `categories` names.

Each app records the spans it starts for its own witness, beside the tracer provider registered
globally, which still receives every one, and without needing one: tests running in parallel see
none of each other's spans, and a provider the test registers, an SDK's included, is left as it is.

`expectRedacted` checks a [rectification](#correcting-a-persons-data): once fields of a person are
redacted, that what they held can be read nowhere.

```ts
import { createTestApp, expectRedacted } from "@bounda-dev/core/testing";

const [registered] = (await app.exportPersonalData("c-1")).events;
await app.redact("c-1", { events: [{ ...registered, fields: ["email"] }] });
await app.commands.correctEmail({ customerId: "c-1", email: "ana@new.example" });
await app.runUntilIdle();
await expectRedacted(app, "c-1");
```

It looks for every value the app's redactions of the person made unreadable, as each read
before, and the `values` the test adds, where `expectForgotten` looks, every table as stored, the
forget ledger, the logs and the spans, with the same rules and options for `values` and
`places`; and since the person still holds their keys, it also opens
every value stored sealed that a key still held opens, so the old value copied into another event,
a process's state, a command or a read model and left unredacted is found too. It rejects with
`NotRedactedError`, whose `found` holds `{ value, store, row, field }` for each, a sealed one's
field named with `(sealed)`, and whose message says what to do; and with an `Error` when it has
nothing to look for. Given an adapter instead of the app it searches that adapter's tables as
stored, for `values` alone. Either way it rejects while the worker has not settled a redaction of
the person, a `found` of `store` `"readModel"` naming the event types it reached: until then a read
model that projects one may hold a copy derived from the old value, a hash or a value reformatted,
that no search finds.

`expectRestricted` checks the other right a person may exercise, the restriction of their
processing: once they are restricted, that what the app hands out holds nothing the restriction
covers.

```ts
import { createTestApp, expectRestricted } from "@bounda-dev/core/testing";

await app.restrict("c-1", { ground: "accuracy-contested" });
await app.catchUpReadModels();
await expectRestricted(app, "c-1", {
  places: {
    "pro customers": await app.queries.customersOnPlan({ plan: "pro" }),
    "mailer": mailer.sent,
  },
});
```

It exports the person, and looks for the value of every field the export marks `restricted`, and
for the `values` the test adds, in the `places` the test passes, the results of its queries or
what a test double of a port was sent, and in the app's dead letters and subscriber failures as
`list` gives them. A value is matched as `expectForgotten` matches one. When it finds one, it
rejects with `NotRestrictedError`, whose `found` holds `{ value, place, field }` for each and whose
message says what to do. A person with no restriction, or none of whose values a restriction
covers, rejects with an `Error` saying so.

`expectTenantForgotten` checks a [tenant's forgetting](#forgetting-a-tenant): that the app refuses
every call, that its database holds no key, no snapshot and no remembered answer, no subscriber
failure or dead letter but those of the notices of the forgetting, that the tenant key store holds
no version of its key, that the forget ledger holds no entry and no mark of the tenant once every
recipient was told, which `app.runUntilIdle()` gets to, and that no value of any of its persons
turns up in the clear wherever `expectForgotten` searches:

```ts
import { createTestApp, expectTenantForgotten } from "@bounda-dev/core/testing";

const { app } = await createTestApp({ registry, tenant: "acme" });
await app.commands.registerCustomer({ customerId: "c-1", email: "ana@example.com", plan: "pro" });
await app.runUntilIdle();
await app.forgetTenant("acme");
await expectTenantForgotten(app);
```

Given the app, it looks for every value of every person the app sealed or a read model kept,
and the `values` the test adds; given an adapter, such as one over a database restored from a copy,
it checks that adapter's tables for `values` alone. It rejects with `TenantNotForgottenError`, whose
`problems` list what is left beside values, and `found` the values, as `{ value, store, row,
field }`.

`app.runUntilIdle()` never moves a test's clock to a retention deadline, or every person the test
created would be forgotten; a test reaches it by moving the clock itself:

```ts
const { app, clock } = await createTestApp({
  registry,
  config: { runtime: { personalData: { retention: "30d" } } },
});
await app.commands.registerCustomer({ customerId: "c-1", email: "ana@example.com", plan: "pro" });
await app.runUntilIdle();
clock.advance(31 * 86_400_000);
await app.runUntilIdle();
expect((await app.exportPersonalData("c-1")).events[0]?.data).toEqual({ email: null });
```

### An app built otherwise

An app built with `createApp` or `boot()`, those `createBounda` from `@bounda-dev/react-router`
boots, and a Durable Object take a witness instead of being test apps: `createWitness()` from
`@bounda-dev/core/testing` records what each app given it seals, keeps, logs and traces, as a test
app does for itself, so the expectations look for the same values in the same places, with nothing
passed by hand.

```ts
import { createApp } from "@bounda-dev/core";
import { createWitness, expectForgotten } from "@bounda-dev/core/testing";

const witness = createWitness();
const app = await createApp({ registry, config, witness });
await app.commands.registerCustomer({ customerId: "c-1", email: "ana@example.com", plan: "pro" });
await app.forget("c-1");
await app.runUntilIdle();
await expectForgotten(app, "c-1");
```

`boot({ witness })` takes it as `createApp` does, and logs what it logs itself through it;
`createBounda({ witness })` hands it to the boot of every app it serves, as `boot`'s `witness`, and
logs what a request throws through it. The expectations take the app, a client of it, or the
witness, which stands for every app it watches that has not stopped: pass the witness when the
host keeps the app to itself, as `createBounda` does. A witness that watches apps of several
tenants keeps each tenant's persons apart, since the same id names another person in another
tenant: each is looked for in its own tenant's tables, logs and spans, and `expectTenantForgotten`
checks the tenants one of whose apps refuses calls. `witness.logger(logger)` returns a logger
whose every entry is searched too, for what a host or a test logs beside the app. The text of
errors an app given a witness logs and traces is searched, since only its configuration made it
write it. An app given none records nothing and costs nothing; a witness is for tests alone, as it
keeps all it saw for as long as it is reachable.

A Durable Object runs its app in `workerd`, from the Worker's module, which a test does not build:
`witnessObjects` from `@bounda-dev/cloudflare/testing` gives the objects of a class it opens from
then on a witness, each object's persons apart, and the hosts it names, the Worker in front or
React Router's `createBounda` on Cloudflare, log through it too; the expectations take the object
inside `runInDurableObject` (see [Testing on Cloudflare](/adapters/cloudflare/#testing)).

`expectForgotten` also takes an adapter instead, and then searches that adapter's tables for
`values` and `before` alone: for a copy of a database restored from before the forgetting, or the
storage of an app given no witness. It reads the whole database, so point it only at a test's, and
call it before `app.stop()`: an in-memory database is gone once the app stops. It works on every
adapter: the in-memory one, SQLite, the Durable Object and PostgreSQL alike, each through its
`inspect()`. A SQLite file [encrypted under the tenant's key](#encrypted-database-files) opens only
through the adapter the app opened it with, `app.config.storage`.
