---
title: Files at the project root
description: "bounda.personal-data.ts and bounda.audit.ts: what each exports, the values it takes and what is refused."
---

Both are optional and sit beside [`bounda.config.ts`](/reference/configuration/). The generator looks
for them nowhere else. They have no `+types`: each imports its types from `.bounda/types.ts`.

## `bounda.personal-data.ts`

Declares the privacy laws the app is under, its categories of personal data and the decisions it
makes about a person on its own. Without it, the app is under the GDPR, and every personal field is
in one category, `default`. See [categories](/personal-data/categories/).

```ts
// bounda.personal-data.ts
import type { PersonalData } from "./.bounda/types";

export const laws = ["gdpr"] satisfies PersonalData.Laws;

export const categories = {
  invoices: {
    basis: "legal-obligation",
    retention: "6y",
    purposes: ["Keep the invoices tax law requires"],
    holds: ["identifiers", "purchases"],
    sources: ["data-subject"],
  },
} satisfies PersonalData.Categories;

export const automatedDecisions = {} satisfies PersonalData.AutomatedDecisions;
```

All three exports are required. The start refuses what the tables below do not allow. Most of it does not
compile either, at `PersonalDataDeclaration` in `.bounda/types.ts`: only the start refuses a category's
name with other characters, a retention of no time, and blank words.

### `laws`

The [privacy laws the app is under](/personal-data/categories/#the-laws-the-app-is-under):
one or more of `"gdpr"`, `"uk-gdpr"`, `"fadp"`, `"lgpd"` and `"ccpa"`, as `["gdpr"]`. Refused: none, another one,
or one twice. The tables below are the GDPR's words: [the UK GDPR](/reference/uk-gdpr/), [the Swiss
FADP](/reference/fadp/), [the Brazilian LGPD](/reference/lgpd/) and [the Californian
CCPA](/reference/ccpa/) have some of their own, and the last three ask for less.

### `categories`

Each [category](/personal-data/categories/) by its name: a letter, then letters, digits, `-` and `_`.
`default` is taken.

| Field | | What it takes |
| --- | --- | --- |
| `basis` | required | `consent`, `contract`, `legal-obligation`, `vital-interests`, `public-task` or `legitimate-interests` |
| `retention` | required | How long it is kept after the person's last activity: a [duration](/reference/configuration/#durations) longer than none, `"30d"`, or calendar months or years, `"18mo"`, `"6y"` |
| `purposes` | required | Why it is processed, in words for the person. At least one |
| `holds` | required | The [kinds of data](/personal-data/categories/#what-a-category-holds) it contains, such as `identifiers`, `purchases` or `health`. `[]` for none of them |
| `sources` | required | Where it comes from, at least one: `"data-subject"`, `"derived"`, `{ kind: "third-party", name }` or `{ kind: "public", name }` |
| `special` | when it holds [special data](/personal-data/categories/#special-categories-and-criminal-data) of article 9 | The condition it is processed on, as `{ condition }` |
| `criminal` | when it holds `criminal-records` | The authority of article 10, as `{ authority }`: `official-authority` or `law` |
| `processedFor` | optional | The [purposes the GDPR has rules for](/personal-data/categories/#purposes-and-exemptions), at least one: `direct-marketing`, `archiving-in-the-public-interest`, `scientific-or-historical-research`, `statistics` |
| `erasureExemption` | optional | An exemption from erasure it claims: `public-health` or `archiving-research-or-statistics` |
| `retired` | optional | `true` on one no field is marked in any more. It keeps its declaration for good ([retiring a category](/personal-data/changing-the-declaration/#retiring-a-category)) |

`basis`, `special`, `criminal` and `erasureExemption` take their value alone or, under two laws or
more, [one per law](/personal-data/categories/#a-value-per-law): each under a law's name, with
`otherwise` for the laws not named. `criminal`, `erasureExemption` and the words of the other two that
[rest on a rule of one law](/personal-data/categories/#what-rests-on-a-rule-of-one-law) are then given
under a law's name alone.

Special data is `ethnicity`, `beliefs`, `political-views`, `union-membership`, `health`, `health-ids`,
`genetic`, `biometric` and `sexuality`. The other kinds `holds` takes are in [what a category
holds](/personal-data/categories/#what-a-category-holds).

`special.condition` takes one of `explicit-consent`, `employment-and-social-protection`,
`vital-interests`, `not-for-profit-body`, `made-public`, `legal-claims`, `substantial-public-interest`,
`health-or-social-care`, `public-health` and `archiving-research-or-statistics`.

**Refused together**:

| A category with | Is refused |
| --- | --- |
| `special` | While its `holds` names no special data |
| `criminal` | While its `holds` names no `criminal-records` |
| Special data on `archiving-research-or-statistics` | Without a purpose of article 89(1) in `processedFor`: any of them but `direct-marketing` |
| Any `erasureExemption` | On the basis `consent` |
| `erasureExemption: "public-health"` | Without special data on `health-or-social-care` or `public-health` |
| `erasureExemption: "archiving-research-or-statistics"` | Without a purpose of article 89(1) |
| An exemption that keeps it past a forgetting | With special data on `explicit-consent`, or processed for `direct-marketing` |

An exemption keeps a category past a forgetting when it claims one, when its basis is
`legal-obligation` or `public-task`, or when its special data is on `public-health` or
`legal-claims`. Nothing keeps one whose basis is `consent`.

### `automatedDecisions`

What the app decides about a person by automated means alone, each by a name of yours. `{}` for none.

| Field | | What it takes |
| --- | --- | --- |
| `categories` | required | The categories it decides on, at least one, declared in the file and not retired |
| `logic`, `significance`, `consequences` | required | In words for the person |
| `profiling` | required | `true` or `false` |
| `ground` | required | `contract`, `law` or `explicit-consent` |
| `about` | under `ccpa` alone | [What it decides](/reference/ccpa/#automated-decisions), as `housing` |
| `measures` | on special data | What safeguards the person, in words |

A decision on special data is refused unless its condition is `explicit-consent` or
`substantial-public-interest`. `ground` takes its value alone or, under two laws or
more, [one per law](/personal-data/categories/#a-value-per-law), as a category's basis does.

### Where a category is named

A category the file does not declare does not compile in `personal({ category })`,
`.personal({ category })` or `forget`. One it retired does not compile in the first two.

The start refuses both in a field marked personal, in a decision, and in a port's `sendsPersonalData`
or `returnsPersonalData`. It also refuses a field marked personal whose
[`isNot`](/personal-data/processing-record/#a-name-that-says-what-the-field-does-not-hold) is no list of
kinds of data Bounda knows.

## `bounda.audit.ts`

Says where the audit logs go. Without it, the access log goes to the app's logger and the host log to the
host's, at `info`.

```ts
// bounda.audit.ts
import type { Audit } from "./.bounda/types";

export const onPersonalDataAccess: Audit.OnPersonalDataAccess = ({ access, logger }) => {
  logger.info("personal data accessed", { ...access });
};

export const onHostRejection: Audit.OnHostRejection = ({ rejection, logger }) => {
  logger.info("request refused", { ...rejection });
};
```

| Export | | What it receives |
| --- | --- | --- |
| `onPersonalDataAccess` | required | Each record of the [access log](/personal-data/access-log/) |
| `onHostRejection` | required | Each record of the [host log](/personal-data/host-log/) |

One that is missing or has another type does not compile, in `.bounda/registry.ts`. The start refuses
one that is not a function.
