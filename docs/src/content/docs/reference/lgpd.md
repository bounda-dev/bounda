---
title: The Brazilian LGPD
description: What an app that names lgpd among its laws declares, what Bounda does with it, and what stays yours.
---

:::caution[No lawyer has reviewed this]
This page describes what the software does. It is not legal advice, and naming a law in `laws` is no
statement that your app complies with it. The words below translate the law: only its Portuguese text
is official.
:::

`"lgpd"` is the General Data Protection Law of Brazil (LGPD, Law 13,709/2018), with the resolutions of
its national authority, the ANPD, on international transfers, as in force in December 2026. An app
names it in [`bounda.personal-data.ts`](/personal-data/categories/#the-laws-the-app-is-under), alone
or beside others:

```ts
export const laws = ["gdpr", "lgpd"] satisfies PersonalData.Laws;
```

Its bases are more than the GDPR's, sensitive data has a condition in place of one, and every country
data goes to is named. This page is what it has different.

## What you declare

A category of ordinary data has a [`basis`](#basis), and one of [sensitive data](#sensitive-data) a
condition in its place:

```ts
export const laws = ["lgpd"] satisfies PersonalData.Laws;

export const categories = {
  scoring: {
    basis: "credit-protection",
    retention: "1y",
    purposes: ["Decide whether to sell on credit"],
    holds: ["identifiers", "finances"],
    sources: ["data-subject"],
  },
  allergies: {
    special: { condition: "explicit-consent" },
    retention: "1y",
    purposes: ["Leave out of each order what the customer cannot eat"],
    holds: ["health"],
    sources: ["data-subject"],
  },
} satisfies PersonalData.Categories;
```

Beside the GDPR, a value both laws have, such as `contract`, is given alone, and one that [rests on a
rule of one law](/personal-data/categories/#what-rests-on-a-rule-of-one-law) under that law's name.
The `basis` of sensitive data is the GDPR's alone:

```ts
export const laws = ["gdpr", "lgpd"] satisfies PersonalData.Laws;

export const categories = {
  orders: {
    basis: "contract",
    retention: "2y",
    purposes: ["Serve the order"],
    holds: ["identifiers", "purchases"],
    sources: ["data-subject"],
  },
  invoices: {
    basis: { gdpr: "legal-obligation", lgpd: "contract" },
    retention: "6y",
    purposes: ["Keep the invoices tax law requires"],
    holds: ["identifiers", "purchases"],
    sources: ["data-subject"],
  },
  treatments: {
    basis: "contract",
    retention: "6y",
    purposes: ["Treat the patients"],
    holds: ["health"],
    sources: ["data-subject"],
    special: {
      gdpr: { condition: "health-or-social-care" },
      lgpd: { condition: "health-care" },
    },
  },
} satisfies PersonalData.Categories;
```

A value the law does not admit does not compile, and the app refuses to start on it.

## Basis

A category that holds no sensitive data gives one of article 7:

| `basis` | Article 7 | For |
| --- | --- | --- |
| `consent` | I | |
| `legal-obligation` | II | An obligation of Brazilian law |
| `public-policy` | III | The public administration alone, carrying out a policy a law or an agreement provides for |
| `research-body` | IV | A study by a research body, as article 5(XVIII) defines it |
| `contract` | V | A contract with the person |
| `legal-claims` | VI | Exercising rights in judicial, administrative or arbitral proceedings |
| `vital-interests` | VII | The life or physical safety of the person or someone else |
| `health-care` | VIII | Health professionals, health services and health authorities alone |
| `legitimate-interests` | IX | |
| `credit-protection` | X | |

- `legal-obligation` and `public-policy` rest on a rule of Brazilian law, so beside another law they go
  under `lgpd`. There is no `public-task`.
- A category on `consent` ends with it: nothing keeps it past a forgetting.

## Sensitive data

What is sensitive (article 5(II)) follows from what the category
[`holds`](/personal-data/categories/#what-a-category-holds): the kinds the GDPR calls special, and
`biometric-not-identifying`, since the law says biometric data without asking that it identify
(`LGPD_SENSITIVE_KINDS`). Such a category gives, in `special: { condition }`, one of article 11:

| `condition` | Article 11 | For |
| --- | --- | --- |
| `explicit-consent` | I | Specific, and set apart from any other |
| `legal-obligation` | II(a) | An obligation of Brazilian law |
| `public-policy` | II(b) | The public administration alone |
| `research-body` | II(c) | A study by a research body |
| `legal-claims` | II(d) | Exercising rights in judicial, administrative or arbitral proceedings |
| `contract-rights` | II(d) | Exercising rights under a contract with the person |
| `vital-interests` | II(e) | |
| `health-care` | II(f) | Health professionals, health services and health authorities alone |
| `authentication-fraud-prevention` | II(g) | Identifying the person in an electronic system |

- **The condition takes the place of the basis.** `lgpd` reads no `basis` beside it: in an app under it
  alone, or given to `lgpd` by its name, one is refused. One given alone is the other laws'.
- **One letter of the law, two words.** `legal-claims` [keeps the category past a
  forgetting](#what-a-forgetting-keeps) and `contract-rights` does not: what a claim needs after it goes
  in a category of its own.
- **It is asked for what this law calls sensitive.** For a category of `biometric-not-identifying`, no
  other law asks for one: `special: { lgpd: { condition: "explicit-consent" } }`.
- **Criminal data has no rules of its own**, so there is no `criminal`: it has a basis, as ordinary
  data does.
- **Sharing health data between controllers for gain** is forbidden with few exceptions (article 11,
  §4). Bounda does not know what a recipient pays, and does not refuse it.

## What a forgetting keeps

A forgetting erases what nothing keeps. This keeps a category for its retention,
[restricted](/personal-data/restricting/), as its basis or as its condition:

| What the category declares | Article |
| --- | --- |
| `legal-obligation`. It requires it kept, whatever the other laws say | 16(I) |
| `research-body` | 16(II) |
| `legal-claims` | 7(VI) or 11(II)(d) |
| `public-policy` | 7(III) or 11(II)(b) |
| `erasureExemption: "research-body"`, on any other basis or condition but consent, with `scientific-or-historical-research` or `statistics` in [`processedFor`](/personal-data/categories/#purposes-and-exemptions) | 16(II) |

Article 16 does not name `legal-claims` nor `public-policy`. It is about data whose processing has
ended, and the erasure a person can ask for is of what they consented to (article 18(VI)) or of what is
excessive or unlawful (18(IV)), so Bounda reads that a request does not end these two.

What is kept is kept past [an objection](/personal-data/forgetting/#after-an-objection) too, whatever
the category is for. Keep what is for marketing in a category that rests on none of these, so that a
forgetting erases it.

### Adding it to an app under the GDPR

Under several laws a category is kept [only when every one lets it
be](/personal-data/categories/#what-rests-on-a-rule-of-one-law), unless one requires it. So adding
`lgpd` can end what a category kept:

| Kept under the GDPR by | Once `lgpd` is added |
| --- | --- |
| `legal-obligation` | Kept |
| `public-task` | Erased, unless what it gives `lgpd` keeps it, such as `public-policy` |
| Special data on `legal-claims` | Kept while its condition for `lgpd` keeps it, as `legal-claims` does |
| Special data on `public-health` | Erased, unless its condition for `lgpd` keeps it |
| A claim of `public-health` | The app does not start until its condition for `lgpd` keeps it, or the claim goes |
| A claim of `archiving-research-or-statistics` | The app does not start until `lgpd` claims `research-body` or keeps it otherwise, or the claim goes |

Nothing is destroyed on deploying it. The database [waits for you to accept
it](/personal-data/changing-the-declaration/), and `bounda personal-data changes` says what would go.

## Objections

The objection of article 18, §2 is to a processing without consent that breaks the law. Nothing is
weighed, so under this law alone `restrict` takes
[`objection-pending`](/personal-data/restricting/#on-a-pending-objection) for the `default` category
only. To block data while you find out (articles 5(XIII) and 18(IV)), restrict it on
`unlawful-processing`.

## Automated decisions

The law asks no ground of a decision, so an app under it alone gives no `ground`, and beside another
law `lgpd` is not named in it. Every decision gives the person its review (article 20). The law does
not say that a person must do it, and the export does not promise one.

## Transfers

The territory is Brazil, `"br"` as a store's [`location`](/personal-data/transfers/) and `"BR"` as a
recipient's [`country`](/personal-data/recipients/#a-transfer-by-its-country). Data sent anywhere in
the European Economic Area needs nothing (`LGPD_ADEQUATE_COUNTRIES`): Resolution CD/ANPD 32/2026 takes
it for adequate. Anywhere else, the United Kingdom, Switzerland and the United States included, needs a
`safeguard`:

| `safeguard` | What it is | Article 33 | For a store |
| --- | --- | --- | --- |
| `brazilian-standard-clauses` | The clauses of annex II to Resolution CD/ANPD 19/2024, with no word changed | II(b) | Yes |
| `approved-specific-clauses` | Clauses the ANPD approved for the transfer | II(a) | Yes |
| `binding-corporate-rules` | Rules of a group the ANPD approved | II(c) | Yes |
| `vital-interests` | The life or physical safety of the person or someone else | IV | No |
| `specific-consent` | The person's, to the transfer, told of it as such and apart from the rest | VIII | No |
| `necessity` | A legal obligation, a contract with the person or legal claims | IX | No |

- **The European standard contractual clauses are none of them.** The ANPD has recognised no other
  clauses as equivalent to its own.
- **As of December 2026 the ANPD has approved no specific clauses nor corporate rules**, so
  `brazilian-standard-clauses` is the one a store can use today.
- **Seals, certificates and codes of conduct** (II(d)) are left out while no rule says how they are
  recognised, and so are the transfers of public bodies (III, VI and VII) and those the ANPD authorises
  one by one (V).

Beside the GDPR, each law takes its own:

```ts
export const recipient = {
  name: "Mailchimp",
  kind: "processor",
  country: "US",
  safeguard: { gdpr: "data-privacy-framework", lgpd: "brazilian-standard-clauses" },
} satisfies Port.Recipient;
```

A law that takes none in a country is not named: a recipient in Switzerland gives
`safeguard: { lgpd: "brazilian-standard-clauses" }`, since the GDPR takes Switzerland for adequate.

Bounda checks this list every week too, against the ANPD's page on international transfers, as it does
[the GDPR's](/personal-data/transfers/#when-the-decisions-change): a country recognised, or no longer
so, reaches it in the next release.

### Every country is named

The controller publishes the country data goes to (Resolution CD/ANPD 19/2024, article 17, §2). So a
recipient in France is a transfer here, `adequacy` with its `country`, and so is a store in `"fr"` while
`storage` is in `"de"`.

A store in an area, `"eu"`, `"eea"` or `"global"`, does not say in which country it is: its `country` is
`null` and the record names the area, and one in `"eea"` while `storage` is in `"eu"` tells no
transfer. Give the country as its `location` where you know it.

Bounda measures every store against `storage`, as under the other laws, so it does not call `storage`
itself a transfer. When it is outside Brazil, the record says where it is, and the export does not:
telling the person its country is yours, and so is what allows it there.

## What it tells

What the law says is under `laws.lgpd`, in the [exports](/personal-data/exporting/), the record of
processing and `recipientsOf`. Ask for it alone where the person or the authority is Brazilian:

```ts
const exported = await app.exportPersonalData("c-42", { laws: ["lgpd"] });
```

```bash
bounda personal-data inventory --law lgpd
```

- **A category** says its `basis`, `null` for sensitive data; its `sensitive` data, with the `kinds` it
  holds, their `condition` and its `article`; and its `erasureExemptions`.
- **A decision** says `ground: null`.
- **The record** is that of article 37.
- **A recipient** says, of each category it was disclosed, the `basis` or the `condition`. One disclosed
  to before you added the law says nothing under it: its `laws` holds [those the app was under
  then](/personal-data/recipients-over-time/#what-a-disclosure-keeps) and still is.

`rights` lists the person's:

| `right` | Article | The categories it reaches | Listed |
| --- | --- | --- | --- |
| `confirmation` | 18(I) | All | Always |
| `access` | 18(II) | All | Always |
| `rectification` | 18(III) | All | Always |
| `anonymisation-blocking-or-erasure` | 18(IV), of what is unnecessary, excessive or unlawful | All | Always |
| `portability` | 18(V) | All | Always |
| `erasure` | 18(VI) | Those on consent | When it reaches one |
| `disclosure-information` | 18(VII) | All | Always |
| `withdraw-consent` | 18(IX) | Those on consent | When it reaches one |
| `objection` | 18, §2 | Those not on consent | When it reaches one |
| `electronic-copy` | 19, §3 | Those on consent, `contract` or `contract-rights` | When it reaches one |
| `decision-review` | 20 | Those of a [decision](#automated-decisions) | When it reaches one |
| `complaint` | 18, §1, to the ANPD | All | Always |
| `complaint-to-consumer-body` | 18, §8 | All | Always |

The `default` category declares no basis, so `erasure`, `objection` and `electronic-copy` name it too.
`erasure` is what the person can ask for by right: `forget` erases every category that
[nothing keeps](#what-a-forgetting-keeps), whatever its basis.

## What stays yours

- Everything [the GDPR leaves to you](/reference/gdpr/#how-to-read-an-entry).
- The time limits: a complete answer to a request for access is due in 15 days (article 19(II)).
- Holding back a trade or industrial secret from an answer (articles 9, 18(V), 19(II) and 20). Bounda
  marks what may quote someone else, and knows nothing of your secrets.
- The data of children and adolescents, and the consent it needs (article 14).
- The contract with a processor, and naming a data protection officer (articles 39 and 41).
- Publishing each transfer, its country and what it rests on (Resolution CD/ANPD 19/2024, article 17).
- What allows keeping [`storage` itself](#every-country-is-named) outside Brazil, and telling the person
  where it is.
- The rules for public bodies (articles 23 to 30).
- Changes to the law and the ANPD's resolutions after this version.
