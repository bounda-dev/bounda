---
title: The Californian CCPA
description: What an app that names ccpa among its laws declares, what Bounda does with it, and what stays yours.
---

:::caution[No lawyer has reviewed this]
This page describes what the software does. It is not legal advice, and naming a law in `laws` is no
statement that your app complies with it.
:::

`"ccpa"` is the California Consumer Privacy Act of 2018, as the California Privacy Rights Act amended it
(Civil Code, sections 1798.100 to 1798.199.100), with the regulations of the California Privacy
Protection Agency (title 11 of the California Code of Regulations, "11 CCR" below), as in force in
December 2026. An app names it in
[`bounda.personal-data.ts`](/personal-data/categories/#the-laws-the-app-is-under), alone or beside
others:

```ts
export const laws = ["gdpr", "ccpa"] satisfies PersonalData.Laws;
```

It asks for no basis and has no rule on other countries. In exchange, an export never shows some
numbers, not even to the person, and no data may be sold. This page is what it has different.

## What you declare

A category needs no `basis`:

```ts
export const laws = ["ccpa"] satisfies PersonalData.Laws;

export const categories = {
  orders: {
    retention: "2y",
    purposes: ["Serve the order"],
    holds: ["identifiers", "purchases"],
    sources: ["data-subject"],
  },
  passports: {
    basis: "legal-obligation",
    retention: "5y",
    purposes: ["Check who rents, as the law requires"],
    holds: ["government-ids"],
    sources: ["data-subject"],
  },
} satisfies PersonalData.Categories;

export const automatedDecisions = {
  tenantScore: {
    about: "housing",
    categories: ["orders"],
    logic: "A score from past orders",
    significance: "Whether the person is offered a flat",
    consequences: "A low score turns the application down",
    profiling: true,
  },
} satisfies PersonalData.AutomatedDecisions;
```

Beside another law, what only that law asks is given as before, and `ccpa` is left out of it:

```ts
export const laws = ["gdpr", "ccpa"] satisfies PersonalData.Laws;

export const categories = {
  orders: {
    basis: "contract",
    retention: "2y",
    purposes: ["Serve the order"],
    holds: ["identifiers", "purchases"],
    sources: ["data-subject"],
  },
  invoices: {
    basis: { gdpr: "legal-obligation", ccpa: "legal-obligation" },
    retention: "6y",
    purposes: ["Keep the invoices tax law requires"],
    holds: ["identifiers", "purchases"],
    sources: ["data-subject"],
  },
} satisfies PersonalData.Categories;
```

- **`basis`** takes `legal-obligation` alone, a law you must comply with by keeping the data, and beside
  another law always under `ccpa`. A basis given alone is the other laws'.
- **`special`, `criminal` and `ground`** are no notions of this law: an app under it alone is refused
  any of them.

A value the law does not admit does not compile, and the app refuses to start on it.

## What an export never shows

A business may not disclose some values in its answer to a person, who is told only that it has them
(11 CCR 7024(d)). They follow from what the category
[`holds`](/personal-data/categories/#what-a-category-holds) (`CCPA_UNDISCLOSED_KINDS`):

- `government-ids`
- `bank-or-card-numbers`
- `health-ids`
- `credentials`
- `biometric`

A category that holds one holds no other kind, or the app does not start: these go in categories of
their own. An export asked under `ccpa` tells the category and what it holds, and each value reads
`null`, with `never-disclosed` in its record's
[`withheld`](/personal-data/exporting/#someone-elses-data). An error's text and the saved answer of a
command may quote one, so they are held back too for a person with data in such a category.

`ccpa` is [asked alone](#what-it-tells), so an export under another law still shows what that law gives.

`includeWithheld` opens the values, for a review inside the company. An export for the person must not
carry them.

### Splitting a category that mixes them

Adding `ccpa` makes an app that keeps a passport's number beside a name split that category. Do it in
two deploys:

1. Deploy the version of Bounda that admits `ccpa`, with the declaration as it is. The database records
   what each category holds.
2. Then add `ccpa`, and split the category.

A field that only changes category has its old values held back, and so has a copy of one that the export
finds in another field. What the app declares rules, though, and these come out in an export under
`ccpa`:

- What was in a field you removed, or in an event, a process or a command you retired, in the same deploy
  that brought this version, since the database had not recorded what its category held.
- What was in the `default` category, in a field removed or an event, process or command retired: nobody
  declares what `default` holds, so the database never records it. Move the field to a category that says
  what it holds, and keep it declared, before you add `ccpa`.
- A value in a category whose `holds` you edited to say it holds no such number, with the field left
  there.
- A copy in a category that does not say what it is, such as an event that repeats the number, or a column
  with its last four digits. The export looks only for the values whose field changed category, whole and
  as they were stored: not trimmed, nor taken out of a JSON text. It finds none when the original is
  gone, when its old category was retired, or when the copy was stored first. So mark every copy in a
  category that says what it holds.

Once the database has recorded it, everything left from a removed field or a retired event of a category
that ever held such data is held back whole. A tenant's export carries all of these values: it is for
the business, not for a person.

Values this version moves to another category are not opened by earlier code. Deploy it on every instance
before you split a category, and do not go back afterwards.

## Sensitive data

What is sensitive (section 1798.140(ae)) follows from `holds` too (`CCPA_SENSITIVE_KINDS`):

| Kind | Section 1798.140(ae) |
| --- | --- |
| `government-ids` | (1)(A) |
| `credentials`, and `bank-or-card-numbers` in a category that holds both | (1)(B) |
| `location` | (1)(C) |
| `ethnicity`, `citizenship-or-immigration`, `beliefs`, `union-membership` | (1)(D) |
| `private-messages` | (1)(E) |
| `genetic` | (1)(F) |
| `neural` | (1)(G) |
| `biometric` | (2)(A) |
| `health`, `health-ids` | (2)(B) |
| `sexuality` | (2)(C) |

The law asks for no condition on it. It gives the person a right to limit its use when you infer
characteristics about them from it (section 1798.121), and Bounda has no way for that yet. So say in
[`processedFor`](/personal-data/categories/#purposes-and-exemptions) when a category is for
`inferring-characteristics`: one that holds sensitive data is refused. No other law reads that purpose.

The data of someone you know to be under 16 is sensitive whatever it is (11 CCR 7001(bbb)(4)), and
Bounda does not know their age: do not infer characteristics about them.

## What a forgetting keeps

A forgetting erases what nothing keeps, wherever you got the data. This keeps a category for its
retention, [restricted](/personal-data/restricting/):

| What the category declares | Section |
| --- | --- |
| `basis: "legal-obligation"`. It requires it kept, whatever the other laws say | 1798.105(d)(8) |
| `erasureExemption: "legal-claims"`, to exercise or defend them | 1798.145(a)(1)(E) |
| `erasureExemption: "consented-research"`, with `scientific-or-historical-research` or `statistics` in `processedFor` | 1798.105(d)(6) |

`consented-research` is public or peer-reviewed research the person gave informed consent to, and which
the erasure would render impossible or seriously impair. The other reasons of section 1798.105(d), such
as completing the transaction, are for you to weigh before you call `forget`.

### Adding it to an app under the GDPR

Under several laws a category is kept [only when every one lets it
be](/personal-data/categories/#what-rests-on-a-rule-of-one-law), unless one requires it. So adding
`ccpa` can end what a category kept:

| Kept under the GDPR by | Once `ccpa` is added |
| --- | --- |
| `legal-obligation` | Kept |
| `public-task` | Erased, unless what it gives `ccpa` keeps it |
| Special data on `legal-claims` or `public-health` | Erased, unless `ccpa` claims an exemption of its own |
| An `erasureExemption` | The app does not start until `ccpa` keeps it too, or the claim goes |

Nothing is destroyed on deploying it. The database [waits for you to accept
it](/personal-data/changing-the-declaration/), and `bounda personal-data changes` says what would go.

## Automated decisions

Every decision says what it is `about`. The regulations name the significant ones, by what the person is
given or denied (11 CCR 7001(ddd)):

| `about` | What is given or denied |
| --- | --- |
| `financial-services` | Financial or lending services |
| `housing` | Housing |
| `education` | Enrolment or opportunities in education |
| `employment` | Employment, contracting opportunities or compensation |
| `healthcare` | Healthcare services |
| `other` | Anything else, advertising included |

A significant one gives the person two rights in their export: to know how it was made
(`decision-access`) and to opt out of it (`decision-opt-out`). You need not offer the opt-out where a
person with authority to overturn the decision hears an appeal, nor for some decisions on hiring,
admission and assigning work (11 CCR 7221(b)). The export lists it all the same.

Beside another law, give it alone or as `about: { ccpa: "housing" }`.

## Recipients

A [recipient](/personal-data/recipients/) says who it is to the business:

| `kind` | Section | Who |
| --- | --- | --- |
| `service-provider` | 1798.140(ag) | Processes the data on your behalf, under a written contract |
| `contractor` | 1798.140(j) | You make the data available to it for a business purpose, under a written contract |
| `third-party` | 1798.140(ai) | Anyone else |

Beside another law, each has its own word:

```ts
export const recipient = {
  name: "Mailchimp",
  kind: { gdpr: "processor", ccpa: "service-provider" },
  country: "US",
  safeguard: { gdpr: "data-privacy-framework" },
} satisfies Port.Recipient;
```

- **No recipient can be a sale.** A person may opt out of the sale of their data, and of its sharing for
  advertising across sites (section 1798.120), and Bounda has no way for it yet. So `sale` and `sharing`
  are refused, by the compiler and at the start. Bounda takes your word for the rest: a third party that
  gives you something of value for the data is a sale, and must not be declared as anything else.
- **No transfer needs a `safeguard`.** The law has no rule on sending or keeping data in another
  country, so none is taken under it.

## What it tells

What the law says is under `laws.ccpa`, in the [exports](/personal-data/exporting/), the record of
processing and `recipientsOf`. An export is asked under this law alone, since it holds back what the
others give:

```ts
const exported = await app.exportPersonalData("c-42", { laws: ["ccpa"] });
```

- **A category** says its `basis`, `null` for none; the `enumerated` categories of the act it falls in;
  its `sensitive` data, with the `kinds` it holds and their `points` in section 1798.140(ae); and its
  `erasureExemptions`.
- **A decision** says what it is `about`.
- **A recipient** says its `kind`.

`rights` lists the person's:

| `right` | Section | The categories it reaches | Listed |
| --- | --- | --- | --- |
| `know` | 1798.110, what is collected, from where and why | All | Always |
| `know` | 1798.115, what is disclosed and to whom | All | Always |
| `deletion` | 1798.105 | Those [nothing keeps](#what-a-forgetting-keeps) | Always |
| `correction` | 1798.106 | All | Always |
| `portable-copy` | 1798.130(a)(3)(B)(iii) | All | Always |
| `no-retaliation` | 1798.125 | All | Always |
| `decision-access` | 11 CCR 7222 | Those of a [significant decision](#automated-decisions) | When it reaches one |
| `decision-opt-out` | 11 CCR 7221 | Those of a significant decision | When it reaches one |
| `complaint` | 11 CCR 7300, to the California Privacy Protection Agency | All | Always |

### For your privacy policy

This law asks for no record of processing. It asks for a privacy policy (section 1798.130(a)(5)), and
this prints what the declaration says of what goes in it:

```bash
bounda personal-data inventory --law ccpa
```

It states that the app declares no recipient that data is sold to or shared with. Bounda knows nothing
of what you do outside it. Service providers and contractors are listed apart from third parties.

Each category is named in the terms of section 1798.140(v)(1), as section 1798.130(c) asks:

| Letter | Kinds |
| --- | --- |
| (A) Identifiers | `identifiers`, `government-ids` |
| (B) What section 1798.80(e) describes | `identifiers`, `government-ids`, `bank-or-card-numbers`, `finances`, `health`, `health-ids`, `employment`, `education` |
| (C) Characteristics of protected classifications | `demographics`, `ethnicity`, `beliefs`, `citizenship-or-immigration`, `health`, `genetic`, `sexuality` |
| (D) Commercial information | `purchases` |
| (E) Biometric information | `biometric` |
| (F) Internet or other network activity | `online-activity` |
| (G) Geolocation data | `location`, `approximate-location` |
| (H) Audio, electronic, visual or similar information | `photos-or-recordings` |
| (I) Professional or employment-related information | `employment` |
| (J) Education information | `education` |
| (K) Inferences drawn to create a profile | `inferences` |

Which kind goes under which letter is Bounda's reading of the text. Any other kind falls under none, and
the record says so: name it in your own words. The terms section 1798.130(c) asks for of sensitive data
leave out neural data, which the record still tells as (1)(G).

## What stays yours

- Whether the law reaches your business at all: its thresholds are in section 1798.140(d).
- Checking who asks before you answer (11 CCR 7060 to 7063), and the time limits: 45 days for most
  requests (section 1798.130(a)(2)).
- A way for the person to confirm that a number you hold is theirs, without showing it (11 CCR
  7024(d)(2)).
- The notices: at collection (section 1798.100(a)), before an automated decision (11 CCR 7220), and
  the privacy policy itself, renewed every 12 months.
- Explaining a decision and offering the opt-out or the appeal (11 CCR 7221 and 7222).
- The contracts with service providers, contractors and third parties (section 1798.100(d)), and passing
  a deletion on to them.
- The rules for children under 16 (section 1798.120(c)).
- Risk assessments and cybersecurity audits (11 CCR 7120 to 7157).
- Changes to the law and its regulations after this version.
