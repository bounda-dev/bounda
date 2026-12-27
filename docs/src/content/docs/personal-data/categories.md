---
title: Categories and laws
description: "Sort personal data by why you keep it and for how long: legal basis, retention, purposes, sources, and the laws the app is under."
---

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
[export](/personal-data/exporting/) hands them to them, as article 15(1)(a) asks, and the
[record of processing activities](/personal-data/processing-record/) lists them, as article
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
`.personal` or `forget`, does not compile, nor does one it [retired](/personal-data/changing-the-declaration/#retiring-a-category) in
`personal` or `.personal`, and `.bounda/types.ts` fails to compile while the file
declares a category `default` or one without a basis Bounda knows, a retention, a purpose, what it
`holds` or a source, or one that holds [special or criminal
data](#special-categories-and-criminal-data) without the condition or authority it needs, or gives
one without holding such data, while it does not export `automatedDecisions`, or while a decision lacks
what it must say, names a category the file does not declare, or decides on special data as article
22(4) does not allow; the app refuses to start on the same, for a project that skipped the type
check. A field marked without a category is in the default category, `default`, whose retention is
[`runtime.personalData.retention`](/personal-data/retention/#inactivity) and which declares no basis: an app without
`bounda.personal-data.ts` has that category alone, and behaves as if categories did not exist.

Each person has a key per category, created when a field of that category is first sealed for
them, so an event or a command that holds fields of several categories seals each under its own
key, and each category is forgotten on its own:

- `forget(person)` [forgets](/personal-data/forgetting/) every category.
- `forget(person, { categories: ["marketing"] })` forgets those alone, as when a consent is
  withdrawn: their fields read as `null`, the rest stays readable, and the person is not forgotten
  as a whole.
- Each category is forgotten after its own [retention](/personal-data/retention/#each-category-for-its-own-time).

A later edit that keeps a category for less destroys nothing until you [accept
it](/personal-data/changing-the-declaration/).

A category an exemption of article 17(3) applies to outlives a `forget` while its retention,
counted from the person's last activity, has not run out: erasure does not apply to what that
exemption needs. Bounda reads the exemptions from the declaration:

| Exemption | Article | The category |
| --- | --- | --- |
| `legal-obligation` | 17(3)(b) | is on `legal-obligation` |
| `public-task` | 17(3)(b) | is on `public-task` |
| `public-health` | 17(3)(c) | holds special data on `public-health`, or on `health-or-social-care` and [claims it](#purposes-and-exemptions) |
| `archiving-research-or-statistics` | 17(3)(d) | is processed for a purpose of article 89(1) and [claims it](#purposes-and-exemptions) |
| `legal-claims` | 17(3)(e) | holds special data on `legal-claims`, or criminal data on it [under the UK GDPR](/reference/uk-gdpr/#criminal-data) |

None applies on `consent`: withdrawing it leaves no basis to keep anything on (article 17(1)(b)).
A category with an exemption keeps its key, [restricted](/personal-data/restricting/), and no longer in
force: what it sealed still opens for the export, for a query that reads on `erasure-exemption` and
for work that names that basis, while a command, a policy or a process that names none reads it as
`null`, as if forgotten; nothing new is sealed under it,
no snapshot holds its data, a [remembered answer](/personal-data/forgetting/#remembered-answers) sealed under it is erased,
and the scheduled commands and dead letters that held it go with the rest. The key's last activity is fixed at the forgetting, so a person who
comes back extends nothing kept from before: what they write afterwards gets a new key in force,
and the kept one goes on its own once its retention has passed, with a `PersonalDataForgotten`
that names the category in `expired`. Whether a key is kept that way, and since when, is recorded
on its row. A category whose retention had already run out at the forgetting is forgotten with the
rest.

## The laws the app is under

`laws` names the privacy laws the app is under. A file without it does not compile, and the app
refuses to start on one. Bounda admits five: `"gdpr"`, the General Data Protection Regulation,
`"uk-gdpr"`, [the law of the United Kingdom](/reference/uk-gdpr/), `"fadp"`, [the law of
Switzerland](/reference/fadp/), `"lgpd"`, [the law of Brazil](/reference/lgpd/), and `"ccpa"`, [the law of
California](/reference/ccpa/). A list with any other name, with none,
or with one twice does not compile either. An app without `bounda.personal-data.ts` is under the GDPR.
These guides give the GDPR's words, and those pages what each of the others has different.
Every tenant is under all of them, unless you [put it under fewer](/personal-data/laws-per-tenant/).

What the app declares is the app's, whatever the law: what a category holds, its purposes, sources
and retention, a decision's logic, a recipient's name and country, where a store keeps its data. What
a law says of it is that law's: a category's basis, the exemption that keeps it past erasure, a
person's rights, the transfer sending data to a country is. So everything Bounda tells, a person's
[export](/personal-data/exporting/), a [tenant's](/personal-data/handing-back-a-tenant/), the [record of
processing](/personal-data/processing-record/), [`recipientsOf`](/personal-data/recipients/#telling-the-person) and
`app.status()`, keeps the second kind apart, in the `laws` of each thing it tells, by the law's name:

```ts
{ name: "profile", holds: ["identifiers"], purposes: ["Run the customer's account"],
  retention: "30d",
  laws: { gdpr: { basis: "contract", special: null, criminal: null, erasureExemptions: [] } } }
```

The [record of processing](/personal-data/processing-record/) can be drawn for one or more of
them: `bounda personal-data inventory --law gdpr`.

### A value per law

A category's `basis`, `special`, `criminal` and `erasureExemption`, and a decision's `ground`, are a
law's words. An app under one law gives each alone, as above. An app under two laws or more can
give one per law instead, under each law's name, and always does for [what rests on a rule of one
law](#what-rests-on-a-rule-of-one-law):

```ts
invoices: {
  basis: { gdpr: "legal-obligation", otherwise: "contract" },
  retention: "6y",
  purposes: ["Keep the invoices tax law requires"],
  holds: ["identifiers", "purchases"],
  sources: ["data-subject"],
},
```

- **Alone**, a value is every law's, so it compiles only when every law the app is under admits it
  and it rests on no rule of one of them. Any other goes under a law's name.
- **Per law**, the object answers every law that has such a notion, each under its name. `otherwise`
  beside them answers for the laws not named, and is refused where it would answer for none.
- A law that has no notion of a field is not named in it, and reads nothing of it. One that has the
  notion and does not ask for it, as [the FADP](/reference/fadp/#basis) of a basis, may be left out.
- What a law asks for can follow from what the category holds. Under [the
  LGPD](/reference/lgpd/#sensitive-data) the condition in `special` takes the place of the `basis` of
  sensitive data, so a basis given alone there is the other laws', and one under `lgpd` is refused.
- Under [the CCPA](/reference/ccpa/), a `basis` and a recipient's `kind` are read under its own name
  alone: one given alone is the other laws'. It also reads what a decision is `about`, which no other law
  does.
- `special` and `criminal` go whole under a law's name, `special: { gdpr: { condition: … } }`, never
  word by word inside them, and not alone and per law at once.
- A law named is given a value: `undefined` under its name, or under `otherwise`, leaves it
  unanswered, and is refused.

Under one law the form per law is refused, since alone the value says the same: an app that goes
back to one law gives each value alone again, the one that law read.

The compiler refuses the rest where the value is written, and says what to write: the words every
law admits, or one per law. `PersonalDataDeclaration` in `.bounda/types.ts` says the same with the
category's name, the value, and the law that does not admit it or why it is given per law. The app
refuses to start on the same.

#### What rests on a rule of one law

An obligation in one law is none in another, even where both have the word for it: an invoice the
law of a Member State requires is kept under the GDPR on `legal-obligation`, and the law of another
country may ask nothing of it. So under two laws or more these are always given under a law's name,
never alone nor under `otherwise`:

| Field | What is given per law |
| --- | --- |
| `basis` | `legal-obligation` and `public-task` |
| `special` | the conditions that ask for a rule of law: `employment-and-social-protection`, `substantial-public-interest`, `health-or-social-care`, `public-health` and `archiving-research-or-statistics` |
| `criminal` | every authority |
| `erasureExemption` | every exemption |
| A decision's `ground` | `law` |

They are the GDPR's words, and the UK GDPR adds [its own
conditions](/reference/uk-gdpr/#special-categories-of-data) to those of `special`, the FADP
`legal-claims` to those of `erasureExemption`, and [the LGPD](/reference/lgpd/#basis) `public-policy`
to those of `basis`, and `legal-obligation` and `public-policy` to those of `special`. A law without the word of an `erasureExemption` may be left out there, while it
[keeps the category itself](/reference/fadp/#what-a-forgetting-keeps). Where one law alone has a notion of the field, the value still goes under
its name: `criminal: { gdpr: { authority: "law" } }`. Where the same word holds under two laws, each
says so: `basis: { gdpr: "legal-obligation", "uk-gdpr": "legal-obligation" }`.
So a law added to `laws` never takes for its own a rule it does not have: the compiler asks what it
says of each of these. A transfer's `safeguard` follows the same rule, for a
[recipient](/personal-data/recipients/#under-several-laws) and for a
[store](/personal-data/transfers/#under-several-laws).

A category one law requires kept and another has end, as on a basis a withdrawal ends, is refused
too, at `PersonalDataDeclaration` and at the start: no forgetting could follow both. Declare two
categories, one for what each law reads its own way.

Under several laws, what a [forgetting](/personal-data/forgetting/) keeps is what they say together. A
category one of them requires kept, as the GDPR does on `legal-obligation`, is kept whatever the
others say. Any other is kept only when every law the app is under lets it be: one that says nothing
of it lets nothing. A forgetting [after an objection](/personal-data/forgetting/#after-an-objection)
follows the same rule, and [`forgetTenant`](/personal-data/forgetting-a-tenant/) asks for
`despiteLegalObligations` while one law requires a category kept. So a law added to `laws` can end
what a category kept, and the database [waits for you to accept it](/personal-data/changing-the-declaration/).

## What a category holds

`holds` lists the kinds of personal data a category contains, every one that applies. It says what
the data is, not what a law makes of it: each [law the app is under](#the-laws-the-app-is-under)
deduces from these names what is sensitive for it and what it asks. Every category says it, a
[retired](/personal-data/changing-the-declaration/#retiring-a-category) one too. `[]` says it contains none of them, as a note on where to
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

## Special categories and criminal data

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

A category an [exemption](/personal-data/categories/) keeps past a forgetting cannot rest its special data on
`explicit-consent`: a forgetting keeps it, while a withdrawn consent leaves no condition to keep it
on. The
[export](/personal-data/exporting/) tells the person each category's `special` and `criminal`, and
its `rights` follow the condition where the GDPR makes them differ: special data on
`explicit-consent` can be withdrawn and is portable, as consent is, whatever the basis. The
[record of processing activities](/personal-data/processing-record/) lists them, and flags a
field marked personal whose name says a kind of data its category does not say it holds, such as
`allergies` or `criminalRecord`.

An [automated decision](/personal-data/categories/) on a category that holds special data is allowed only when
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

## Purposes and exemptions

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
decide which [objections](/personal-data/forgetting/#after-an-objection) the person has, which the export lists:

- `direct-marketing`: an objection at any time, which stops the processing with nothing weighed,
  whatever the basis (article 21(2) and (3)). Objecting forgets the category, so a category for
  direct marketing holds what is processed for it alone; an address also used to deliver orders
  goes in another category too.
- `scientific-or-historical-research` and `statistics`: an objection on grounds of the person's
  particular situation (article 21(6)), on every basis but `public-task`, whose task carried out for
  reasons of public interest is the one exception the article makes. Archiving has none.

It also takes `inferring-characteristics`, about the person, which [the
CCPA](/reference/ccpa/#sensitive-data) alone has a rule for and no other law reads.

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
