---
title: Where data is kept
description: Declare where each store keeps its data, and what allows one that keeps it in another country.
---

Keeping personal data in another country is a transfer, and the GDPR asks what allows it (articles
44 to 49), as [the UK GDPR](/reference/uk-gdpr/#transfers), [the Swiss
FADP](/reference/fadp/#transfers) and [the Brazilian LGPD](/reference/lgpd/#transfers) do with words and countries of their own. [The Californian CCPA](/reference/ccpa/#recipients) has no such rule. So every store says where it keeps its data, in **`location`**, and the app refuses to
start on one kept where nothing allows it:

```ts
const location = "eu";

export default defineConfig({
  storage: postgresql({ url: process.env.DATABASE_URL!, location }),
  readModels: { search: sqlite({ url: process.env.SEARCH_URL!, location }) },
  runtime: {
    personalData: {
      keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY", location }),
      tenantKeys: postgresql({ url: process.env.TENANT_KEYS_URL!, location }),
      forgetLedger: { store: postgresql({ url: process.env.FORGET_LEDGER_URL!, location }) },
    },
  },
});
```

This page is about stores. Whoever a port sends data to is a [recipient](/personal-data/recipients/),
and declares its `country` instead.

## Declaring it

| What | Where `location` goes |
|---|---|
| Every adapter | With its other options |
| `cloudflare()`, `durableObjectTenantKeys` and `durableObjectForgetLedger` | Their [`jurisdiction`](/adapters/cloudflare/data-location/) takes its place |
| `masterKey` | Beside `from` |
| `defineKeyWrapper`, `defineTenantKeyStore`, `defineForgetLedger` | In the second argument |

None by default; `create-bounda` writes `"eu"`.

The `location` of `storage` is the app's, and the rest are judged against it. Each of the others
carries the persons' data, or the key that opens it: encryption protects data from a transfer only
while its keys stay behind.

| `storage` declares | What the others must declare |
|---|---|
| Nothing | Nothing: each says its own, if any |
| A location | One each: the read models of `readModels`, `keyWrapper`, `tenantKeys` and `forgetLedger.store` |

`formerTenantKeys` and `formerForgetLedgers` are not checked, since a store named to be emptied must
open wherever it is.

## What a location can be

| `location` | Where |
|---|---|
| `"de"`, `"ch"`, `"us"` and the rest | A country, by its ISO 3166-1 alpha-2 code in lower case |
| `"eu"` | The European Union |
| `"eea"` | The European Economic Area |
| `"fedramp"`, `"fedramp-high"` | The Durable Object jurisdictions of FedRAMP data centres in the United States |
| `"global"` | Anywhere in the world, as Workers KV keeps what it holds. `storage` cannot be there: it places the app's data in no jurisdiction to judge the rest against |

The type is `DataLocation`. The app refuses to start on any other value, `"DE"`, `"EU"` and `"uk"`
included, rather than guess where it is: a wrong guess would hide a transfer.

## When it is a transfer

Two locations are compared by the legal regime each is under, which `regimeOf` answers:

| Regime | Locations |
|---|---|
| The European Economic Area | `"eu"`, `"eea"` and every country in it: the member states of the European Union, Iceland, Liechtenstein and Norway. The Åland Islands (`"ax"`) and the outermost regions of France (`"gf"`, `"gp"`, `"mf"`, `"mq"`, `"re"`, `"yt"`) too, which have ISO codes of their own |
| The United States | `"us"`, `"fedramp"` and `"fedramp-high"` |
| Its own | Each other country |
| None | `"global"` |

| Data kept in | Under a `storage` in | |
|---|---|---|
| `"de"` | `"eu"` | No transfer: the same regime |
| `"fedramp"` | `"us"` | No transfer: the same regime |
| `"eu"` | `"us"` | No transfer: the GDPR asks for nothing on the way into the European Economic Area |
| `"ch"` | `"eu"` | A transfer |

## In another jurisdiction

A store kept under another regime than `storage`'s may need a **`safeguard`**, beside its
`location`:

| Where the store is kept | `safeguard` |
|---|---|
| In the European Economic Area | None: it is no transfer out of it |
| In a country an adequacy decision covers whole (`ADEQUATE_COUNTRIES`) | None: [the decision](#countries-a-decision-covers-whole) allows it (article 45) |
| In a country a decision covers for some recipients alone (`PARTIAL_ADEQUACY`) | [The one that names the decision](#partial-adequacy-decisions), such as `"data-privacy-framework"`, once you verified that the provider is one of them; or one of the next row |
| Anywhere else, `"global"` included | `"standard-contractual-clauses"` (article 46(2)(c)), `"binding-corporate-rules"` (47), `"code-of-conduct"` (46(2)(e)) or `"certification"` (46(2)(f)) |

Here the keys are in Switzerland, which a decision covers whole, a read model is in the United States
under standard contractual clauses, and the rest is in the EU:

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
      tenantKeys: postgresql({ url: process.env.TENANT_KEYS_URL!, location: "ch" }),
      forgetLedger: { store: postgresql({ url: process.env.FORGET_LEDGER_URL!, location: "eu" }) },
    },
  },
});
```

On Cloudflare, a keeper takes a `jurisdiction` and a `safeguard` of its own: see [keepers in another
jurisdiction](/adapters/cloudflare/data-location/#keepers-in-another-jurisdiction).

### Under several laws

A store's `safeguard` is a law's word, as a
[recipient's](/personal-data/recipients/#under-several-laws) is. An app under one law gives it alone,
as above. An app under two laws or more always gives one per law, under each law's name, never alone
nor under `otherwise`: it is a contract, or a decision, of [one
law](/personal-data/categories/#what-rests-on-a-rule-of-one-law), and clauses signed for one are none
under another. In the United States, where the GDPR and the UK GDPR each take one:

```ts
search: postgresql({
  url: process.env.SEARCH_URL!,
  location: "us",
  safeguard: { gdpr: "data-privacy-framework", "uk-gdpr": "uk-us-data-bridge" },
}),
```

Each law says for itself whether keeping the store there takes a safeguard:

- **A law answers only where it takes one.** A law that takes none there is not named, and every law
  that takes one is.
- **Where no law takes one, the store declares none.** Where one does and none is declared, the
  refusal names the laws that take it.
- **Under one law the form per law is refused**, since alone the value says the same.

The compiler goes by the store's `location`. The app's start knows where `storage` is too, and
refuses the rest by the store's name.

## What is refused

The app does not start, with a `ConfigurationError` that names the store and says what to write, on:

- a store that declares no `location` under a `storage` that does;
- a store under another regime without the `safeguard` it takes, or with another country's. The error
  lists those it may declare, and names the [partial decision](#partial-adequacy-decisions) of that
  country, when there is one, and what to verify first;
- a `safeguard` where none is taken: under `storage`'s own regime, in the European Economic Area, or
  in a country a decision covers whole;
- a `safeguard` on `storage` itself;
- a `safeguard` without a `location` beside it;
- a `safeguard` under a `storage` that declares no `location`, which leaves nothing to tell a transfer
  by;
- a `derogation`: article 49 allows one for occasional transfers alone, never for data kept somewhere
  as long as the app runs.

The types refuse a `safeguard` its `location` does not take too.

Whether keeping a store somewhere is a transfer, and what it then rests on, is for the privacy laws
the app is under to say, and the app's declaration names them. Everything that reads the
configuration judges it under those laws, and writes nothing to a store they refuse: the app's
start, [`bounda personal-data inventory`](/reference/cli/declaration/#bounda-personal-data-inventory),
which refuses to draw the record on the same, a rebuild, and every other command.

A command that loads the project's registry reads the laws there. `bounda migrate`, `bounda rekey`,
`bounda tenant-key rewrap-master` and `bounda tenant-key status` do not load it, so that they run
even while a module of the app does not import: they read `bounda.personal-data.ts` alone, and stop
when its `laws` is refused or the file does not import. The functions
[they call](/reference/cli/in-code/#the-laws-a-function-judges-under) take the `registry`, or the
laws by name. Given neither, they judge under the GDPR alone, as an app without a
`bounda.personal-data.ts` is.

Where the app is under several laws, each judges every store, and a refusal names the law it is
under: `readModels.search, under gdpr, keeps its data in "us" without a safeguard`. A tenant
[under fewer laws](/personal-data/laws-per-tenant/#what-it-changes) is judged under its own.

## Countries a decision covers whole

A country an adequacy decision covers whole (Andorra, Argentina, Brazil, the Faroe Islands,
Guernsey, Israel, the Isle of Man, Jersey, New Zealand, Switzerland, the United Kingdom and
Uruguay, as of December 2026) takes no `safeguard`. Nothing about the provider has to be verified,
so the location alone says it, and the record and the exports give the transfer's `safeguard` as
`adequacy`.

### What a decision for a whole country leaves out

Three of those decisions do not cover everything in their country. What they leave out is a kind of
recipient or of transfer an app seldom has, so Bounda asks for nothing there. If yours is one of
these, do not send the data on the decision:

| Country | What its decision does not cover |
|---|---|
| Faroe Islands (`"fo"`) | The authorities of the Kingdom of Denmark there, such as the High Commissioner, the court, the police, the prison service and the Chief Medical Officer, which are not subject to the Faroese act (Commission Decision 2010/146/EU, article 1 and recital 6) |
| Brazil (`"br"`) | Whoever is not subject to the General Data Protection Law, LGPD (Commission Implementing Decision (EU) 2026/179, article 1), which applies only in part to processing done exclusively for public safety, national defence, State security or criminal investigation, for academic research, or for journalism or art (recitals 30 to 35) |
| Israel (`"il"`) | A transfer that is not automated, when what follows in Israel is not automated either (Commission Decision 2011/61/EU, article 1(1) and recital 12) |

## Partial adequacy decisions

The decisions for Canada, Japan, the Republic of Korea and the United States cover some recipients
alone. A store kept there, or a recipient there, rests on the decision when its `safeguard` names
it, which says you verified the condition:

```ts
readModels: {
  search: postgresql({
    url: process.env.SEARCH_URL!,
    location: "us",
    safeguard: "data-privacy-framework",
  }),
},
```

| Country | `safeguard` | Decision | Covers | Leaves out |
|---|---|---|---|---|
| Canada (`"ca"`) | `"pipeda"` | Commission Decision 2002/2/EC | Recipients subject to the Personal Information Protection and Electronic Documents Act, PIPEDA (article 1) | Whoever is not subject to it for the data: it applies to private-sector organisations for what they handle in the course of commercial activities (recital 5) |
| Japan (`"jp"`) | `"appi"` | Commission Implementing Decision (EU) 2019/419 | Business operators subject to the Act on the Protection of Personal Information, APPI (article 1(1)) | Government bodies, central and local (recital 32). Press organisations, professional writers, universities and other academic bodies, religious bodies and political bodies, when any part of the purpose is, respectively, the press, writing for it, academic study, religious or political activity (article 1(2)). What such a body processes for another purpose, such as its payroll, is covered (recital 37) |
| Republic of Korea (`"kr"`) | `"pipa"` | Commission Implementing Decision (EU) 2022/254 | Entities subject to the Personal Information Protection Act, PIPA (article 1(1)) | Religious organisations for missionary activities, political parties for the nomination of candidates, and, for personal credit information, the entities the Financial Services Commission oversees (article 1(2)) |
| United States (`"us"`, `"fedramp"`, `"fedramp-high"`) | `"data-privacy-framework"` | Commission Implementing Decision (EU) 2023/1795 | Organisations on the Data Privacy Framework List (article 1) | Every organisation off the list. Human resources data, unless the organisation's certification covers it (annex I). Journalistic material, always (recital 10) |

`PARTIAL_ADEQUACY` carries each as data: the `safeguard`, the `decision`, its `celex` number on
EUR-Lex, whom it `covers`, and the `condition` the provider must meet.

- **Why you state it.** Article 45(1) lets a decision cover "one or more specified sectors" of a
  country, and whether the provider is in scope is a fact Bounda cannot see. So the types and the
  app ask you, under articles 5(2) and 24, rather than read it into a country's name.
- **Out of scope**, there is no adequacy decision for the transfer. Article 44 then allows it only on
  a safeguard of article 46, such as standard contractual clauses, with the transfer impact
  assessment they come with.
- **Staying in scope** is yours to verify while the transfer lasts: a Data Privacy Framework
  certification is renewed every year (recital 9).

## When the decisions change

Bounda checks its lists every week, against
[the Commission's own](https://commission.europa.eu/law/law-topic/data-protection/international-dimension-data-protection/adequacy-decisions_en)
and against EUR-Lex. A new decision or a revocation reaches them in the next release:

| What changed | What you see with that release |
|---|---|
| A new decision covers a whole country | The `safeguard` you declared there is no longer needed: the app neither type-checks nor starts until you remove it |
| A decision was revoked | The app does not start until each store and recipient there declares the safeguard the transfer rests on from then on. A recipient's does not type-check either |

On EUR-Lex the check looks at each decision itself. It fails on one repealed, annulled or expired,
even before the Commission's page says so, and on an act in force that reads as a decision Bounda
does not know: a new one, a renewal, an amendment. A decision whose validity ends within six months
warns. It fails too when the words the Commission's list writes after a country's name change, since
that list does not always say that a decision is partial: it qualifies Canada and the United States,
and not Japan nor the Republic of Korea.

## On the record

- The [record of processing](/personal-data/processing-record/) states each store's location next to
  everything kept there, the master key's included. A transfer says the regime it goes to, what it
  rests on and its article, as article 30(1)(e) asks: `in ch, transferred to CH under adequacy
  (article 45)`. One on a partial decision names the decision and what to verify, so a review of the
  record asks it again.
- Every store of personal data, and the key wrapper, that declares no location is a finding there,
  which makes the command exit with `1`.
- Each person's [export](/personal-data/exporting/), and the tenant's when it is [handed
  back](/personal-data/handing-back-a-tenant/), list each transfer in `stores`, as article 15(2)
  asks: its `location` and, in `laws.gdpr.transfer`, its `safeguard`, `article`, `regime` and
  `partialAdequacy`. The regime is the one `regimeOf` names, `"US"` for a store in `"fedramp"`.
  `partialAdequacy` is the decision as `PARTIAL_ADEQUACY` has it, or `null`.
- A store in a country a decision covers whole is listed too, though it declares no safeguard: it is
  a transfer, which the decision allows.

See [transfers out of the EEA](/reference/gdpr/transfers/#transfers-out-of-the-eea-articles-44-to-49).

## What Bounda cannot see

- **Where a server, a file or a process is.** A location is taken at its word. On Cloudflare an
  object checks its own jurisdiction, but not where a Worker's secrets are kept. A local file,
  `memory()` and `masterKey` declare where the host runs, and the app's processes run where its
  storage is.
- **The safeguard itself.** The clauses signed and the transfer impact assessment are yours: Bounda
  states what you declare.
