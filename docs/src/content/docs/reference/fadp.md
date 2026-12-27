---
title: The Swiss FADP
description: What an app that names fadp among its laws declares, what Bounda does with it, and what stays yours.
---

:::caution[No lawyer has reviewed this]
This page describes what the software does. It is not legal advice, and naming a law in `laws` is no
statement that your app complies with it. The English text of the law, whose words
it uses, is not official: only the German, French and Italian ones are.
:::

`"fadp"` is the Swiss Federal Act on Data Protection (FADP) and its Data Protection Ordinance (DPO),
as in force in December 2026, for an app run by a company or a person: federal and cantonal bodies
have rules that Bounda does not read. An app names it in
[`bounda.personal-data.ts`](/personal-data/categories/#the-laws-the-app-is-under), alone or beside
others:

```ts
export const laws = ["gdpr", "fadp"] satisfies PersonalData.Laws;
```

It asks for less than the GDPR before the app processes data, and for more on where the data goes.
This page is what it has different.

## What you declare

An app under it alone needs no basis, condition nor authority. What the data is, and what it is for,
it always says:

```ts
export const laws = ["fadp"] satisfies PersonalData.Laws;

export const categories = {
  account: {
    retention: "2y",
    purposes: ["Run the customer's account"],
    holds: ["identifiers"],
    sources: ["data-subject"],
  },
} satisfies PersonalData.Categories;
```

Beside the GDPR, a value both laws have, such as `contract`, is given alone, and one that [rests on a
rule of one law](/personal-data/categories/#what-rests-on-a-rule-of-one-law) under that law's name.
What the FADP does not ask for is left out of it:

```ts
export const laws = ["gdpr", "fadp"] satisfies PersonalData.Laws;

export const categories = {
  invoices: {
    basis: { gdpr: "legal-obligation" },
    retention: "6y",
    purposes: ["Keep the invoices tax law requires"],
    holds: ["identifiers", "purchases"],
    sources: ["data-subject"],
  },
  complaints: {
    basis: "contract",
    retention: "6y",
    purposes: ["Answer the patients' claims"],
    holds: ["health"],
    sources: ["data-subject"],
    special: { condition: "legal-claims" },
    erasureExemption: { fadp: "legal-claims" },
  },
} satisfies PersonalData.Categories;
```

A value the law does not admit does not compile, and the app refuses to start on it.

## Basis

The FADP asks what justifies processing only where it would breach the person's personality rights
(article 30), so `basis` is optional. A category may give one of article 31:

| `basis` | Article |
| --- | --- |
| `consent` | 31(1) |
| `contract` | 31(2)(a), with the person |
| `legal-obligation` | 31(1), of Swiss law alone |
| `legitimate-interests` | 31(1), an overriding interest of someone else |
| `vital-interests` | 31(1), an overriding interest of the person |

- There is no `public-task`.
- `legal-obligation` keeps the category past a forgetting, so declare it only for what Swiss law has
  you keep.
- A category on `consent` ends with it: nothing keeps it past a forgetting.
- No basis is weighed against an objection, so `restrict` takes
  [`objection-pending`](/personal-data/restricting/#on-a-pending-objection) under this law alone for
  the `default` category only.

## Sensitive data

There is no `special` nor `criminal` to give. What is sensitive (article 5(c)) follows from what the
category [`holds`](/personal-data/categories/#what-a-category-holds): the kinds the GDPR calls special,
and `criminal-records`, `administrative-sanctions`, `social-assistance` and `intimate-life`
(`FADP_SENSITIVE_KINDS`).

- **Disclosing it to a third party** needs a justification (article 30(2)(c)). Bounda does not refuse
  a category that declares none: the [record](/personal-data/processing-record/) says so, beside each
  recipient whose `kind` is `third-party`.
- **Consent to processing it** must be express (article 6(7)(a)). Asking for it that way is yours.

## What a forgetting keeps

A forgetting erases what nothing keeps (articles 6(4) and 32(2)(c)). Two things keep a category for its
retention, [restricted](/personal-data/restricting/):

| What the category declares | Article |
| --- | --- |
| `basis: "legal-obligation"` | 31(1) |
| `erasureExemption: "legal-claims"` | 31(1) |
| `erasureExemption: "public-interest"` | 31(1) |
| `erasureExemption: "archiving-research-or-statistics"`, with a purpose of research, statistics or archiving in [`processedFor`](/personal-data/categories/#purposes-and-exemptions) | 31(2)(e) |

An interest claimed there has to outweigh the person's, and it is you who weighs it. Any category can
claim one, whatever it holds, but one on `consent`.

`legal-claims` and `public-interest` are words the GDPR and the UK GDPR do not have there. Where they
keep the category by its basis, its `condition` or its `authority`, only `fadp` is named,
`erasureExemption: { fadp: "public-interest" }`; where one of them keeps it on a claim of its own, each
gets its word, `{ gdpr: "public-health", fadp: "public-interest" }`. One given to `fadp` is refused
while another law would erase the category all the same. `archiving-research-or-statistics` is every
law's, and each law is named.

What is kept is kept past [an objection](/personal-data/forgetting/#after-an-objection) too, whatever
the category is for: under this law alone, unlike the GDPR, one for `direct-marketing` can claim an
interest or rest on a `legal-obligation`. Keep what is for marketing in a category of its own that does
neither, so that a forgetting erases it.

### Adding it to an app under the GDPR

Under several laws a category is kept [only when every one lets it
be](/personal-data/categories/#what-rests-on-a-rule-of-one-law), unless one requires it. So adding
`fadp` can end what a category kept:

| Kept under the GDPR by | Once `fadp` is added |
| --- | --- |
| `legal-obligation` | Kept |
| `public-task` | Erased, unless `fadp` claims `public-interest`, or its `basis` is a `legal-obligation` of Swiss law |
| Special data on `legal-claims` | Erased, unless `fadp` claims `legal-claims` too |
| Special data on `public-health` | Erased, unless `fadp` claims `public-interest` |
| A claim of `public-health` | The app does not start until `fadp` claims `public-interest`, or the GDPR's claim goes |
| A claim of `archiving-research-or-statistics` | The app does not start until `fadp` claims it too, or the GDPR's claim goes |

Nothing is destroyed on deploying it. The database [waits for you to accept
it](/personal-data/changing-the-declaration/), and `bounda personal-data changes` says what would go:

```
  + fadp
    kept data that fadp does not let you keep
      complaints  no longer kept past a forgetting on request or an objection (in force since 2026-03-01T00:00:00.000Z)
        once accepted, destroys the data of 1 person now
```

## Automated decisions

A decision's `ground` is optional, and says which exception of article 21(3) it is under:

| `ground` | The person may have a person review it |
| --- | --- |
| None | Yes (article 21(2)) |
| `contract` | Yes. The exception holds only where what they asked for is granted (21(3)(a)), which no declaration can say |
| `explicit-consent` | No: they consented to it being automated (21(3)(b)) |

Beside the GDPR, which has one more, give that one under its name: `ground: { gdpr: "law" }`.

## Transfers

The territory is Switzerland, `"ch"` as a store's [`location`](/personal-data/transfers/) and `"CH"` as
a recipient's [`country`](/personal-data/recipients/#a-transfer-by-its-country). What data sent out of
it needs:

| Where | `safeguard` |
| --- | --- |
| The European Economic Area, Andorra, Argentina, the Faroe Islands, Gibraltar, Guernsey, the Isle of Man, Israel, Jersey, Monaco, New Zealand, the United Kingdom and Uruguay (`FADP_ADEQUATE_COUNTRIES`) | None: annex 1 to the DPO takes it for adequate as a whole (article 16(1)) |
| Canada and the United States (`FADP_PARTIAL_ADEQUACY`) | The one that names its entry there, below, once you verified the condition; or one of the next row |
| Anywhere else, Brazil, Japan and the Republic of Korea included | One of those below |

| Country | `safeguard` | What you verify |
| --- | --- | --- |
| Canada | `pipeda` | It is subject to PIPEDA, or to a province's act that largely corresponds to it, for the data |
| United States | `swiss-us-data-privacy-framework` | It is on the Data Privacy Framework List **and** takes part in the Swiss-US framework |

| `safeguard` | What it is | Article |
| --- | --- | --- |
| `treaty` | A treaty of international law | 16(2)(a) |
| `notified-clauses` | Clauses in your contract, which the Federal Data Protection and Information Commissioner (FDPIC) was told of first | 16(2)(b) |
| `recognised-standard-clauses` | Standard clauses the FDPIC approved, issued or recognised. The European ones count only with the adaptations for Switzerland it asks for | 16(2)(d) |
| `binding-corporate-rules` | Rules approved beforehand by the FDPIC or by the authority of an adequate country | 16(2)(e) |
| `code-of-conduct`, `certification` | One the FDPIC approved, with a binding commitment to apply it | 12 DPO |
| `derogation` | An exception for the case at hand. For a recipient alone, never for a store | 17 |

`standard-contractual-clauses` and `data-privacy-framework` are the GDPR's words. Beside it, each law
takes its own:

```ts
export const recipient = {
  name: "Mailchimp",
  kind: "processor",
  country: "US",
  safeguard: { gdpr: "data-privacy-framework", fadp: "swiss-us-data-privacy-framework" },
} satisfies Port.Recipient;
```

A law that takes none in a country is not named: a recipient in Brazil gives
`safeguard: { fadp: "recognised-standard-clauses" }`, since the GDPR takes Brazil for adequate.

Bounda checks these lists every week too, against annex 1 to the DPO in the version in force, as it
does [the GDPR's](/personal-data/transfers/#when-the-decisions-change): a country added or dropped, or
another condition beside one, reaches them in the next release.

### Every country is named

The person and the record are told the country of each recipient, and of each store kept elsewhere than
`storage`, one in the European Economic Area included (articles 12(2)(g) and 19(4)). So a recipient in France is a transfer here, `adequacy` with
its `country`, and so is a store in `"fr"` while `storage` is in `"de"`.

A store in an area, `"eu"`, `"eea"` or `"global"`, does not say in which country it is: its
`country` is `null` and the record names the area. Give the country as its `location` where you know
it, and tell the person of it yourself where you do not.

Bounda measures every store against `storage`, as under the other laws, so it does not call `storage`
itself a transfer. When it is outside Switzerland, the record says where it is, and the export does not:
telling the person its country is yours, and so is what allows it there.

## What it tells

What the law says is under `laws.fadp`, in the [exports](/personal-data/exporting/), the record of
processing and `recipientsOf`. Ask for it alone where the person or the authority is Swiss:

```ts
const exported = await app.exportPersonalData("c-42", { laws: ["fadp"] });
```

```bash
bounda personal-data inventory --law fadp
```

- **A category** says its `basis`, `null` where it declares none, its `sensitive` data, with the
  `kinds` it holds, and its `erasureExemptions`.
- **A decision** says its `ground`, `null` where it declares none.
- **The record** is that of article 12. A field in the `default` category is a
  [finding](/reference/cli/declaration/#findings-of-the-inventory) here too: the act asks for no basis,
  but the record needs its purpose (article 12(2)(b)).
- **A recipient disclosed to before you added the law** says nothing under it: its `laws` holds [those the
  app was under then](/personal-data/recipients-over-time/#what-a-disclosure-keeps) and still is, none
  when `fadp` took the place of the others.

`rights` lists the person's:

| `right` | Article | The categories it reaches | Listed |
| --- | --- | --- | --- |
| `access` | 25 | All | Always |
| `portability` | 28 | Those on `consent` or `contract`, and those that declare no basis | When it reaches one |
| `rectification` | 32(1) | All | Always |
| `note-of-dispute` | 32(3) | All | Always |
| `erasure` | 32(2)(c) | Every one but those [kept](#what-a-forgetting-keeps) | Always |
| `prohibition-of-processing` | 32(2)(a) | All | Always |
| `prohibition-of-disclosure` | 32(2)(b) | All | Always |
| `human-intervention` | 21(2) | Those of a [decision](#automated-decisions) that is not on `explicit-consent` | When it reaches one |
| `complaint` | 49, to the FDPIC | All | Always |

There is no right to restriction, but `restrict` serves two of these: on `accuracy-contested` it holds
data whose accuracy is disputed. Adding the note is yours.

## What stays yours

- Everything [the GDPR leaves to you](/reference/gdpr/#how-to-read-an-entry).
- What allows keeping [`storage` itself](#every-country-is-named) outside Switzerland, and telling the
  person where it is.
- Stopping the disclosure to one recipient alone, for a person who prohibits it: Bounda has no call for
  it.
- The logs article 4 of the DPO asks for, a representative in Switzerland (article 14) and an impact
  assessment (article 22).
- Whether you are exempt from keeping the record, as a company of fewer than 250 employees can be
  (article 24 of the DPO). Bounda prints it all the same.
- Refusing, limiting or deferring access, case by case (articles 26 and 27).
- The law of the cantons, and the rules for federal bodies.
- Changes to the act, the ordinance or its annexes after this version.
