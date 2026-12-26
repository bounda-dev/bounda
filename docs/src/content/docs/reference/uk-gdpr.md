---
title: The UK GDPR
description: What an app that names uk-gdpr among its laws declares, what Bounda does with it, and what stays yours.
---

:::caution[No lawyer has reviewed this]
This page describes what the software does. It is not legal advice, and naming a law in `laws` is no
statement that your app complies with it.
:::

`"uk-gdpr"` is the data protection law of the United Kingdom: the UK GDPR and the Data Protection Act
2018, as in force in December 2026. An app names it in
[`bounda.personal-data.ts`](/personal-data/categories/#the-laws-the-app-is-under), alone or beside
the GDPR:

```ts
export const laws = ["gdpr", "uk-gdpr"] satisfies PersonalData.Laws;
```

Most of it reads as [the GDPR does](/reference/gdpr/), with the same words. This page is what
differs.

## What you declare

An app under it alone gives each value alone. An app under the GDPR too gives alone what holds under
both, such as `contract` or `consent`, and [one per law](/personal-data/categories/#a-value-per-law)
where they differ or where the value [rests on a rule of one
law](/personal-data/categories/#what-rests-on-a-rule-of-one-law):

```ts
export const categories = {
  invoices: {
    basis: { gdpr: "legal-obligation", "uk-gdpr": "contract" },
    retention: "6y",
    purposes: ["Keep the invoices tax law requires"],
    holds: ["identifiers", "purchases"],
    sources: ["data-subject"],
  },
  claims: {
    basis: "contract",
    retention: "6y",
    purposes: ["Settle the claims of the insured"],
    holds: ["health"],
    sources: ["data-subject"],
    special: {
      gdpr: { condition: "explicit-consent" },
      "uk-gdpr": { condition: "insurance" },
    },
  },
} satisfies PersonalData.Categories;
```

A value the law does not admit does not compile, and the app refuses to start on it.

## Lawful basis

`basis` takes the GDPR's six, and one for each condition of a recognised legitimate interest, article
6(1)(ea):

| `basis` | Annex 1 | For |
| --- | --- | --- |
| `recognised-disclosure-for-public-task` | Paragraph 1 | Disclosing data to whoever asks for it for a task in the public interest |
| `recognised-security-or-defence` | 2 | National security, public security and defence |
| `recognised-emergency` | 3 | Responding to an emergency |
| `recognised-crime` | 5 | Detecting, investigating or preventing crime |
| `recognised-safeguarding` | 6 | Safeguarding a vulnerable person |

- The person may object to it, 21(1), so `restrict` takes
  [`objection-pending`](/personal-data/restricting/) on a category that rests on one.
- No category outlives a forgetting for it.
- No [automated decision](#automated-decisions) uses a category that rests on one.

## Special categories of data

A category that holds [special data](/personal-data/categories/#special-categories-and-criminal-data)
gives in `special` its `condition`. Nine are the GDPR's words. There is no
`substantial-public-interest`: section 10(3) of the Act asks which one of Part 2 of Schedule 1 is met,
so each is a condition of its own. Some are for certain data alone, and a category that `holds` any
other special data on one is refused:

| `condition` | Paragraph | For this special data alone |
| --- | --- | --- |
| `statutory-or-government-purposes` | 6 | |
| `justice-or-parliament` | 7 | |
| `equality-monitoring` | 8 | `ethnicity`, `beliefs`, `health`, `health-ids`, `sexuality` |
| `senior-diversity` | 9 | `ethnicity` |
| `unlawful-acts` | 10 | |
| `protection-from-dishonesty` | 11 | |
| `regulatory-checks` | 12 | |
| `journalism-on-wrongdoing` | 13 | |
| `fraud-prevention` | 14 | |
| `terrorist-financing-or-money-laundering` | 15 | |
| `disability-or-condition-support` | 16 | `ethnicity`, `genetic`, `biometric`, `health`, `health-ids`, `sexuality` |
| `counselling` | 17 | |
| `safeguarding` | 18 | |
| `economic-well-being` | 19 | `health`, `health-ids` |
| `insurance` | 20 | `ethnicity`, `beliefs`, `union-membership`, `genetic`, `health`, `health-ids` |
| `occupational-pensions` | 21 | `health`, `health-ids` |
| `political-parties` | 22 | `political-views` |
| `elected-representatives` | 23 | |
| `disclosure-to-elected-representatives` | 24 | |
| `prisoners` | 25 | |
| `legal-judgments` | 26 | |
| `anti-doping` | 27 | |
| `sport-integrity` | 28 | |

Four of the nine meet a condition of Part 1 too, which the record and the exports name:
`employment-and-social-protection` (paragraph 1), `health-or-social-care` (2), `public-health` (3) and
`archiving-research-or-statistics` (4). The last names in `processedFor` the purpose of article 84B
it serves.

Whether the condition is met, with everything its paragraph asks, is yours to judge.

## Criminal data

A category that holds `criminal-records` gives in `criminal` its `authority`, `official-authority` or
a condition of Schedule 1 (section 10(5) of the Act):

- any of Part 1, by the names above;
- any of Part 2 that is not for certain special data alone, and `insurance`, which paragraph 37 frees
  of that limit;
- one of Part 3: `consent` (paragraph 29), `vital-interests` (30), `not-for-profit-body` (31),
  `made-public` (32), `legal-claims` (33), `judicial-acts` (34) or `indecency-offence-accounts` (35).

`legal-claims` keeps the category past a forgetting, as it does for special data (article 17(3)(e)). Beside the
GDPR, which has no such word for criminal data, that is so only when the GDPR lets the category be kept
too: [what a forgetting keeps](/personal-data/categories/#what-rests-on-a-rule-of-one-law) is what they
say together. A consent can be withdrawn, so a category that a forgetting keeps cannot give `consent`.

## The appropriate policy document

Schedule 1 asks for one with some conditions. Writing and keeping it is yours. Bounda refuses nothing
for it: the [record of processing](/personal-data/processing-record/) and the exports say, in
`policyDocument`, which of your categories ask for one, and in `exception` when one does without it.

## Automated decisions

A decision's `ground` counts only when it decides on special categories of data (article 22B):

| The decision is on | `ground` |
| --- | --- |
| Ordinary data | None: one given for `uk-gdpr` is refused |
| Special data the person consented to | `explicit-consent`. All the data it decides on must be on consent: `consent` as its basis or, for special data, `explicit-consent` as its condition |
| Special data on a condition of Part 2 | `contract` or `law` |
| Anything on a recognised legitimate interest | Refused, whatever the ground |

Beside the GDPR, a decision on ordinary data gives the ground the GDPR asks for, alone or under its
name: `ground: "contract"`, or `ground: { gdpr: "law" }`.

The person has a right to human intervention, article 22C, in every decision that uses their data, one
a law allows included.

## Transfers

The territory is the United Kingdom, `"gb"` as a store's
[`location`](/personal-data/transfers/) and `"GB"` as a recipient's
[`country`](/personal-data/recipients/#a-transfer-by-its-country). What data sent out of it needs:

| Where | `safeguard` |
| --- | --- |
| The European Economic Area, Andorra, Argentina, the Faroe Islands, Gibraltar, Guernsey, the Isle of Man, Israel, Jersey, New Zealand, Switzerland and Uruguay (`UK_ADEQUATE_COUNTRIES`) | None: it is adequate as a whole (article 45A) |
| Canada, Japan, the Republic of Korea and the United States (`UK_PARTIAL_ADEQUACY`) | The one that names the decision, below, once you verified the condition; or one of the next row |
| Anywhere else, Brazil included | `idta`, the International Data Transfer Agreement (46(2)(d)); `addendum`, the European clauses with the addendum of the United Kingdom (46(2)(d)); `binding-corporate-rules` (47); `code-of-conduct` (46(2)(e)); `certification` (46(2)(f)); or, for a recipient alone, `derogation` (49) |

| Country | `safeguard` | What you verify |
| --- | --- | --- |
| Canada | `pipeda` | It is subject to PIPEDA for the data |
| Japan | `appi` | It is subject to the APPI, as for [the GDPR's decision](/personal-data/transfers/#partial-adequacy-decisions), which the United Kingdom kept |
| Republic of Korea | `pipa` | It is subject to PIPA |
| United States | `uk-us-data-bridge` | It is on the Data Privacy Framework List **and** takes part in its UK Extension |

The European standard contractual clauses alone are no safeguard here, and `data-privacy-framework`
is not either. Beside the GDPR, each law takes its own:

```ts
export const recipient = {
  name: "Mailchimp",
  kind: "processor",
  country: "US",
  safeguard: { gdpr: "data-privacy-framework", "uk-gdpr": "uk-us-data-bridge" },
} satisfies Port.Recipient;
```

A law that takes none in a country is not named: a recipient in Brazil gives
`safeguard: { "uk-gdpr": "idta" }`, since the GDPR takes Brazil for adequate.

Bounda checks these lists every week too, against legislation.gov.uk, as it does
[the GDPR's](/personal-data/transfers/#when-the-decisions-change): a country added or dropped, or
regulations revoked, reaches them in the next release.

## What it tells

What the law says is under `laws["uk-gdpr"]`, in the [exports](/personal-data/exporting/), the record of
processing and `recipientsOf`. Ask for it alone where the person or the authority is British:

```ts
const exported = await app.exportPersonalData("c-42", { laws: ["uk-gdpr"] });
```

```bash
bounda personal-data inventory --law uk-gdpr
```

- **A category** says its `basis`. `special` and `criminal` add the `paragraph` of Schedule 1, `null`
  where there is none, and the `policyDocument`.
- **The rights** are [the GDPR's](/personal-data/what-an-export-holds/#their-rights), with these differences.
  There are two to complain in place of article 77: `complaint-to-controller`, to whoever runs the app
  (section 164A of the Act), and `complaint`, to the Information Commission (section 165). Answering the
  first is yours, its acknowledgement within 30 days included. `objection` reaches the recognised
  legitimate interests too, `withdraw-consent` the criminal data on `consent`, and
  `human-intervention` every automated decision.
- **A recipient disclosed to before you added the law** says nothing under it: its `laws` holds [those the
  app was under then](/personal-data/recipients-over-time/#what-a-disclosure-keeps).
- **What the types promise** is what you asked: an export asked under `uk-gdpr` alone has no
  `laws.gdpr`, and neither has a record.

## What stays yours

- Everything [the GDPR leaves to you](/reference/gdpr/#how-to-read-an-entry).
- The exemptions of Schedule 2, which are weighed case by case.
- The assessment of each transfer, 46(6).
- Regulations made after this version, which may add conditions, special categories or countries.
