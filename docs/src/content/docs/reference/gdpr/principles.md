---
title: Principles and lawful basis (articles 5 to 10)
description: What Bounda does for the principles of the GDPR, the legal bases, consent, and special and criminal data.
---

Articles 5 to 10 say how personal data may be processed, and on what grounds. Most of Bounda's
answer is what `bounda.personal-data.ts` declares of each [category](/personal-data/categories/) of
data.

## Principles (article 5)

Article 5(1) sets six principles, and 5(2) asks the controller to show that it keeps them.

### Lawfulness, fairness and transparency, 5(1)(a)

Data is processed on a legal basis, fairly, and in a way the person can see.

**What Bounda does**

- Every [category](/personal-data/categories/) in `bounda.personal-data.ts` declares its legal
  basis, its purposes and its sources.
- The person's [export](/personal-data/exporting/) and the [record of processing
  activities](/personal-data/processing-record/) repeat them.

**What stays yours**

- Whether the basis holds.
- Saying so to the person: see [the information to
  give](/reference/gdpr/access/#the-information-to-give-articles-13-and-14).

### Purpose limitation, 5(1)(b)

Data is collected for stated purposes, and not used for others.

**What Bounda does**

- Each category names its purposes.
- It does not check that the code keeps to them. A handler reads every field its event holds,
  whatever the purpose it serves.

**What stays yours**

- Using the data for those purposes alone.

### Data minimisation, 5(1)(c)

Only the data the purpose needs is collected.

**What Bounda does**

- No field that can hold text compiles without a decision: `personal`, `person` or
  [`notPersonal`](/personal-data/marking/#fields-that-hold-no-personal-data).
- `bounda personal-data inventory` flags an unmarked field whose name says personal data.
- The record of processing lists every field, personal or not, marked or not.

**What stays yours**

- Judging, from that list, what each purpose needs.

### Accuracy, 5(1)(d)

Data is correct, and wrong data is corrected or erased.

**What Bounda does**

- [`redact`](/personal-data/correcting/) seals a wrong value for good in the events that hold it and
  in its copies, and tells the recipients that received it.

**What stays yours**

- Recording the right value: see [rectification](/reference/gdpr/rights/#rectification-article-16).

### Storage limitation, 5(1)(e)

Data is kept no longer than its purposes need.

**What Bounda does**

- **By category.** Each category is [forgotten after its
  retention](/personal-data/retention/#each-category-for-its-own-time), counted from the person's
  last activity. One without a retention does not compile.
- **By person.** `runtime.personalData.retention` forgets the person as a whole after
  [inactivity](/personal-data/retention/#inactivity). It has no default.
- **By purpose.** A process forgets the person when a [purpose of the domain
  ends](/personal-data/retention/#end-of-purpose).
- **The default category** takes the app's setting as its retention. The record of processing flags
  each field left in it, by name.
- **A category no longer used** is
  [retired](/personal-data/changing-the-declaration/#retiring-a-category), never dropped. It keeps
  its declaration, so what it holds still goes after its retention. The app refuses to start on a
  store that recorded a category it neither declares nor retires.

What the runtime keeps of its own work, and of the forgetting itself, goes too:

| What | Until |
| --- | --- |
| A remembered answer | `runtime.commands.idempotencyKeyLifetime` has passed |
| A subscriber's last failure | [`runtime.subscriberFailures.retention`](/reference/configuration/runtime/#subscriberfailuresretention), 30 days by default, after it is resolved or its subscriber is gone. Longer only while a person its text is sealed under is restricted |
| A dead letter retried or discarded | [`runtime.deadLetters.retention`](/guides/dead-letters/#keeping-resolved-letters), 30 days by default. Longer only while a person whose data it holds is restricted |
| A `failed` dead letter | An operator settles it, since only they know whether the work it dropped is still owed. `bounda status` counts those whose handler the app no longer runs, so none is kept unseen |
| An entry of the [forget ledger](/personal-data/forget-ledger/), the one record of a forgotten person meant to outlive their data | Its `keepFor` has passed. Without one, its tenant is forgotten |
| The ledger's entries of a [forgotten tenant](/personal-data/forgetting-a-tenant/) | Every recipient of the tenant's data is told. No copy of its database needs them any longer |

**What stays yours**

- Choosing each retention. It counts from [any event that names the
  person](/personal-data/retention/#what-counts-as-activity), whoever caused it.
- Data that must go [on a date of its own](/personal-data/retention/#data-that-expires-on-a-date-of-its-own),
  as an invoice whose legal term is over while its customer stays. A category does not age each record.
- Accepting a shorter one promptly. A declaration edited to keep less destroys nothing until you
  [accept it](/personal-data/changing-the-declaration/), so until then the data is kept for the
  longer one.

### Integrity and confidentiality, 5(1)(f)

Data is kept secure.

**What Bounda does**

- Personal fields are encrypted at rest under a key per person and category: in events, process
  states, stored commands, dead letters and read models.
- Snapshots are encrypted under the database's key.
- All of it stands under a [hierarchy of keys](/personal-data/keys/#three-keys-deep) that no copy of
  the database opens on its own.
- The one exception is a read-model column you keep [in the
  clear](/personal-data/read-models/#in-the-clear) with `.personal({ clear: true })`. Its read model
  must then project the forgetting, and the record of processing names the column.

**What stays yours**

- What [article 32](/reference/gdpr/controller/#security-article-32) leaves to you.

### Accountability, 5(2)

The controller can show that it keeps the principles above.

**What Bounda does**

- **Reads.** The [access log](/personal-data/access-log/) records every call that hands a person's
  data out in the clear, and every call that asks for it and is refused before it reads.
- **Changes.** The same log records every call that [erases, restricts or
  redacts](/personal-data/access-log-changes/), however it ends, and
  every such change the runtime makes on its own. Each record carries the id of the event the store
  keeps of the change, never the person's.
- **A change your hook fails to record** is logged whole at `error` and counted in
  [`bounda.access_log.unrecorded`](/reference/observability/#who-opened-personal-data). The change
  is done, and the retention goes on.
- **Refused requests.** The [host log](/personal-data/host-log/) records every
  request refused before it reaches the app.
- **Who acted.** The event store records [who
  acted](/concepts/ids-causation-and-correlation/#who-acts) on every command, forgetting,
  restriction and redaction. One committed after its call, or again after a restore, still names who
  asked for it, as the [forget ledger](/personal-data/forget-ledger/) keeps them.
- **Proof in CI.** `expectForgotten`, `expectRedacted` and `expectRestricted` [check in a
  test](/personal-data/testing/) that a right was honoured everywhere the runtime keeps something.

**What stays yours**

- The policies, the training and the paperwork.

## Lawful basis (article 6)

Every processing rests on one of the six bases of article 6(1).

**What Bounda does**

- Every declared category names one: `consent`, `contract`, `legal-obligation`, `vital-interests`,
  `public-task` or `legitimate-interests`. A category without one, or with another, does not
  compile, and the app refuses to start on it. A field marked without a category has no basis: the app
  compiles, and the record of processing flags it.
- The basis decides what a forgetting does. A category on `legal-obligation` or `public-task`
  [outlives it](/personal-data/categories/) while its retention runs. One on `consent` never does.
- The rights the export lists follow the bases.

**What stays yours**

- Whether the basis is the right one.
- The balancing test behind `legitimate-interests`.
- Whether a new purpose is compatible with the one the data was collected for, 6(4).

## Consent (article 7)

Consent can be shown, is asked for clearly, and is withdrawn as easily as it is given.

**What Bounda does**

- Withdrawing consent is [`forget(person, { categories })`](/personal-data/categories/), on the
  categories processed on `consent` or whose special data rests on `explicit-consent`. From a
  terminal, it is `bounda forget <person> --category <name>`.
- The keys of those categories go, so their fields read as `null` everywhere. The recipients that
  received them are told. The rest of the person's data stays.
- The export lists the withdrawal among the person's `rights` for those categories.
- It keeps no record of the consents given.

**What stays yours**

- Showing a consent, 7(1): record it as an event of your own, which carries its time and its
  [actor](/concepts/ids-causation-and-correlation/#who-acts) like any other.
- The form and its wording, 7(2).
- Making withdrawal as easy as giving, 7(3).
- Not filling the category again. A forgetting [does not remember the
  withdrawal](/personal-data/forgetting/#after-a-withdrawn-consent), so record it as an event of your own.

## A child's consent (article 8)

For a child, consent may have to come from whoever holds parental responsibility.

**What Bounda does**

- Nothing. It knows neither a person's age nor who holds parental responsibility.

**What stays yours**

- All of it.

## Special categories of data (article 9)

Article 9(1) forbids processing some kinds of data, such as health data, unless a condition of 9(2)
holds.

**What Bounda does**

- Every category says in [`holds`](/personal-data/categories/#what-a-category-holds) which kinds of data it
  contains. One that holds [special data](#kinds-and-conditions) gives in
  [`special`](/personal-data/categories/#special-categories-and-criminal-data) the condition it is
  processed on. It still needs its basis of article 6.
- A category that holds special data without a condition, gives one without holding any, or names a kind
  or a condition Bounda does not know, does not compile. The app refuses to start on it.
- The export and the record of processing state each category's kinds and condition.
- Data on `explicit-consent` can be withdrawn, 7(3), and is portable, 20(1)(a), whatever the basis.
  The export's `rights` say so.

**What stays yours**

- Whether the condition is the right one, and what it asks of you in the table below.
- The further conditions a Member State sets for genetic, biometric or health data, 9(4).

### Kinds and conditions

Bounda reads these kinds as article 9(1): `ethnicity`, `beliefs`, `political-views`,
`union-membership`, `health`, `health-ids`, `genetic`, `biometric` and `sexuality`.

- `health-ids`, a patient's or a health insurance's number, is among them by recital 35.
- `biometric` is data that identifies a person, which `biometric-not-identifying` is not.

| Condition | Article 9(2) | What it asks of you |
| --- | --- | --- |
| `explicit-consent` | (a) | |
| `employment-and-social-protection` | (b) | The law it rests on |
| `vital-interests` | (c) | |
| `not-for-profit-body` | (d) | Keeping the data within the body |
| `made-public` | (e) | |
| `legal-claims` | (f) | |
| `substantial-public-interest` | (g) | The law it rests on |
| `health-or-social-care` | (h) | The law it rests on, and the professional secrecy of 9(3) |
| `public-health` | (i) | The law it rests on |
| `archiving-research-or-statistics` | (j) | The law it rests on |

Two combinations have a rule of their own:

- **`explicit-consent` in a category a forgetting keeps** is refused, by the types and at the start.
  An exemption of 17(3) keeps the data past a forgetting, as on `legal-obligation` or `public-task`,
  while a withdrawn consent leaves no condition to keep it on.
- **`archiving-research-or-statistics`** names in
  [`processedFor`](/personal-data/categories/#purposes-and-exemptions) the purpose of article 89(1)
  it serves: archiving, research or statistics. The objections of [article
  21](/reference/gdpr/rights/#objection-article-21) tell them apart.

### Special data nobody declared

`bounda personal-data inventory` flags, by its name:

- an unmarked field that points at a special category or a criminal record, such as `health` or
  `religion`;
- a field marked personal that does, such as `allergies` or `politicalParty`, in a category that
  does not say it holds it, unless the field's own mark says its [name
  misleads](/personal-data/processing-record/#a-name-that-says-what-the-field-does-not-hold).

## Criminal convictions and offences (article 10)

Data on criminal convictions and offences, or on related security measures, is processed only under
official authority or under a law.

**What Bounda does**

- A category that holds such data names `criminal-records` in its `holds`, accusations and proceedings
  included (C-136/17). It gives in
  [`criminal`](/personal-data/categories/#special-categories-and-criminal-data) its authority: the control of an `official-authority`, or a `law` that provides appropriate
  safeguards.
- The export and the record of processing state it.

**What stays yours**

- Which law, and its safeguards.
- Keeping a comprehensive register of criminal convictions only under official authority.
