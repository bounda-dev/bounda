---
title: The record of processing
description: Print the record of processing activities from the code that does the processing.
---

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
`personalDataInventory({ registry, config, laws: ["gdpr"] })`, draws it for those of the [laws the app is
under](/personal-data/categories/#the-laws-the-app-is-under) it names, `--law` once for each, and fails for what is not one or
more of them, each once, as [an export's `laws`](/personal-data/exporting/#the-laws-it-is-asked-under) are; without it, it says what each of
them asks: in a terminal and as Markdown one whole record per law, one after the other in the order
`laws` names them, each in that law's words and with the findings that keep its own from being
complete, and as JSON one record that says it under each law's name. Version 2 adds the
fields left unmarked and what an export holds back of each record, and names each field without a
basis in a finding of its own. Version 3 says of each category whether it is
[`retired`](/personal-data/changing-the-declaration/#retiring-a-category). Version 4 says what each category [`holds`](/personal-data/categories/#what-a-category-holds)
and which kinds each field [was found not to](#a-name-that-says-what-the-field-does-not-hold), `isNot`, names
the `implementation` that declares each recipient, and whether it is the one `chosen`, and says in `laws`, as the export does, what each law says of
the record and of each thing it lists, and in each finding's `askedBy` whose record it keeps from
being complete. The record is the whole app's; `--tenant`, or `tenant` in code, draws the one of a tenant
[under fewer laws](/personal-data/laws-per-tenant/). The record lists:

- each [category](/personal-data/categories/), with the kinds of data it [holds](/personal-data/categories/#what-a-category-holds), its basis,
  the [special categories of data and the criminal
  data](/personal-data/categories/#special-categories-and-criminal-data) among them, with their condition or authority, its
  purposes and those the GDPR has [rules for](/personal-data/categories/#purposes-and-exemptions), its sources, the ports
  whose calls [return its data](/guides/calling-the-outside-world/#personal-data-a-port-returns),
  how long after the person's last activity it is kept, the exemptions of article 17(3) that keep it
  past erasure, and how many fields are in it, a [retired](/personal-data/changing-the-declaration/#retiring-a-category) one marked so;
- each [automated decision](/personal-data/categories/) the app declares, with its categories, logic,
  significance, consequences, whether it profiles, its ground, the special data it decides on and
  its measures;
- each event, command, process state and read model with a field marked `personal` or `person`:
  whose the data is (the field marked `person`, else the aggregate's or the instance's id), each
  personal field with its category and how it is kept (sealed under the person's key, sealed with a
  [blind index](/personal-data/read-models/#sealed-at-rest), or [in the clear](/personal-data/read-models/#in-the-clear)), and where its copies go: the
  event store, the aggregate's [snapshots](/concepts/long-streams/#snapshots) when it takes them,
  scheduled commands and dead letters for a command, the read model's table, each in the database
  its adapter names, and the jurisdiction that database keeps it in, as its
  [`location`](/personal-data/transfers/) declares it, or
  [a Durable Object jurisdiction](/adapters/cloudflare/data-location/), with the transfer when it
  is kept out of `storage`'s: the legal regime it goes to, its safeguard and the article it rests
  on, and on a [partial adequacy decision](/personal-data/transfers/#partial-adequacy-decisions),
  the decision, whom it covers and what to verify of the provider;
- each [recipient](/personal-data/recipients/) an implementation declares, the one the configuration chooses for each
  port first and the others apart, since data may have gone through them while they were chosen: its
  port, implementation, name, kind, country, the transfer when it is out of the European Economic Area, with the regime, the safeguard and its article, and on a partial adequacy
  decision, the decision, whom it covers and what to verify of the recipient, and the categories it
  receives;
- what the runtime keeps about persons besides those fields: their keys, their activity and
  restrictions, its own events about them, [remembered answers](/personal-data/forgetting/#remembered-answers) for as long as
  `runtime.commands.idempotencyKeyLifetime` keeps them, dead letters until an operator resolves
  them and then for as long as
  [`runtime.deadLetters.retention`](/guides/dead-letters/#keeping-resolved-letters) keeps resolved
  ones, longer while a person whose data they hold is restricted, the last failure of each subscriber until its next one replaces it or
  [`runtime.subscriberFailures.retention`](/reference/configuration/runtime/#subscriberfailuresretention) has passed
  since the subscriber got past it or the app stopped running it, each with the error
  text encrypted under everyone whose data the work read and [held back](/personal-data/exporting/#someone-elses-data) from
  an export when that is more than one person, which each record's `withheld` names as the export
  does, what went to each recipient, the
  [master key](/personal-data/keys/#a-master-key), the [tenant key store](/personal-data/keys/#the-tenant-key-store) and each
  [former one](/personal-data/rotating-keys/#moving-a-tenants-key-to-another-store), the [forget ledger](/personal-data/forget-ledger/) for its
  `keepFor` and no longer than until its tenant is [forgotten](/personal-data/forgetting-a-tenant/) and every
  recipient told, and each [former one](/personal-data/moving-the-ledger/), as `former-forget-ledgers`, the same,
  and the [access log](/personal-data/access-log/) and the [host
  log](/personal-data/host-log/) when `bounda.audit.ts` exists, each with where it is kept and, out of
  `storage`'s jurisdiction, the transfer, its regime, safeguard and article;
- whether a [master key](/personal-data/keys/#a-master-key), a [tenant key store](/personal-data/keys/#the-tenant-key-store) and a forget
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

- a field that can hold text and is [marked](/personal-data/marking/#fields-that-hold-no-personal-data) neither
  `personal`, `person` nor `notPersonal`, which only a project that skipped the type check can
  have;
- a field of any type, marked none of them, whose name says personal data;
- a field marked `personal`, or `.personal()` in a read model, whose name says a kind of data its
  category does not say it [`holds`](/personal-data/categories/#what-a-category-holds), unless its own mark says it
  [is not](#a-name-that-says-what-the-field-does-not-hold);
- text no mark reaches: a payload or a state that is not an object, or an object that keeps keys it
  does not declare, as `z.looseObject` and `.catchall()` do, which does not compile either;
- each personal field in the default category, which declares no legal basis, purpose or source,
  so a person's export cannot tell it, named with what holds it: declare
  [categories](/personal-data/categories/) and give each field one;
- [`runtime.telemetry.errorText: "include"`](/reference/observability/#error-text), which puts the
  text of errors, personal data included, in logs no forgetting reaches;
- a store of personal data, the storage, a read model in `readModels`, the tenant key store or the
  forget ledger, or the key wrapper, that declares no
  [location](/personal-data/transfers/), so the record cannot say whether keeping it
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

### A name that says what the field does not hold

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
