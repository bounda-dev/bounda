---
title: What the app declares
description: The record of processing, what a changed declaration would destroy, and who receives the data.
---

Three commands that read what the project declares about personal data. The first opens no database;
the other two compare the declaration with what the store holds.

## `bounda personal-data inventory`

Prints the record of processing activities each law the app is under asks for, article 30 of the GDPR and
of the UK GDPR, article 12 of the Swiss FADP or article 37 of the Brazilian LGPD, or what [the Californian CCPA](/reference/ccpa/#for-your-privacy-policy) has a privacy policy say, as far as the modules and the
configuration say it ([The record of processing activities](/personal-data/processing-record/)).

```bash
bounda personal-data inventory
bounda personal-data inventory --json
bounda personal-data inventory --markdown > record-of-processing.md
bounda personal-data inventory --law gdpr
```

```
Personal data inventory (GDPR article 30)

Categories
  default  no basis declared  kept until forgotten  0 fields
    holds: not declared
    for: no purpose declared
    from: no source declared
  account  contract  forgotten 2y after last activity  14 fields
    holds: identifiers
    for: Run the user's account
    from: the person
  newsletter  consent  forgotten 2y after last activity  1 field
    holds: identifiers
    for: Send the newsletter they signed up for
    from: the person
    processed for: direct-marketing
  loyalty (retired)  consent  forgotten 2y after last activity  0 fields
    holds: identifiers, purchases
    for: Run the loyalty programme
    from: the person
  invoices  legal-obligation  forgotten 6y after last activity  3 fields
    holds: identifiers, purchases
    for: Keep the invoices tax law requires
    from: the person
    kept past erasure: legal-obligation (article 17(3)(b))

Automated decisions
  none declared

Personal data
  event user.UserRegistered, of the aggregate's id
    email  account  sealed under the person's key
    name  account  sealed under the person's key
    kept in: event store (sqlite, in eu)
  read model usersDirectory, of the person in userId
    email  account  sealed under the person's key, found by a blind index
    name  account  sealed under the person's key
    kept in: read-model table (sqlite, in eu)
…
Complete: every field is classified
```

| Flag | What it does |
| --- | --- |
| `--law <law>` | A law to print the record of, among the [laws the app is under](/personal-data/categories/#the-laws-the-app-is-under), instead of every one: `gdpr`, `uk-gdpr`, `fadp`, `lgpd` or `ccpa`. Give it once for each law |
| `--tenant <name>` | Print the record of this tenant, under [its own laws](/personal-data/laws-per-tenant/). Without it, or `BOUNDA_TENANT`, the record is the whole app's |
| `--json` | Print it as JSON, as `personalDataInventory` from `@bounda-dev/core` returns it: one record, which says what each law asks under the law's name |
| `--markdown` | Print it as a Markdown document, for the controller to complete and keep. Not with `--json` |

Takes the [project flags](/reference/cli/shared/#project-flags). It opens no database.

Under two laws or more, without `--law`, it prints one whole record per law, one after the other in
the order `bounda.personal-data.ts` names them. Each is in its law's words and ends with the
findings that keep that law's record from being complete. `--markdown` writes one document per law
the same way, each naming its law's record in its heading. `--law`, given once for each, prints the
records of those laws alone, in that same order whatever order they are given in.

| Exit code | When |
| --- | --- |
| `0` | The record is complete |
| `1` | The record has [findings](#findings-of-the-inventory), printed with it. Or the command line is wrong |
| `2` | The project could not be loaded; `--law` names a law the app, or the tenant named, is not under, or one twice; or the app would refuse to start on its configuration, as on a read model kept in another [location](/personal-data/transfers/) than `storage` without the [safeguard](/personal-data/transfers/#in-another-jurisdiction) it takes |

**On Cloudflare** it runs as anywhere: it reads the modules that import the Workers runtime without
running them.

### What the record holds

- **Categories**: the [kinds of data](/personal-data/categories/#what-a-category-holds) they hold; their
  basis; the special categories of data and the criminal data among them, with their condition or
  authority; their purposes, and those the GDPR has rules for; their sources; the
  ports whose calls return their data; their retention; and the exemptions of article 17(3) that keep
  them past erasure. A [retired](/personal-data/changing-the-declaration/#retiring-a-category) one is
  printed as `name (retired)`.
- **Automated decisions**, with the special data they decide on and their measures.
- **Every event, command, process state and read model that holds personal data**, whose it is and
  where it is kept.
- **The recipient** each implementation of a port declares. Those of implementations the configuration
  does not choose are listed apart.
- **What the runtime keeps about persons** and for how long, with what a person's export holds back
  of it.
- **The fields marked `notPersonal`**, and every field left unmarked.

**Where each thing is kept** names the database's adapter, and the jurisdiction it declares:
`postgresql, in eu`, or `cloudflare, in eu` for
[Durable Objects in the EU](/adapters/cloudflare/data-location/). One kept out of `storage`'s
jurisdiction adds the transfer: the legal regime it goes to, its safeguard and the safeguard's
article. A recipient out of the European Economic Area says the same.

```
tenant-keys, in fedramp, transferred to US under binding-corporate-rules (article 47)
customer.mailer.mailchimp  Mailchimp, processor in US, transferred to US under standard-contractual-clauses (article 46(2)(c))
```

### Findings of the inventory

What keeps the record from being complete, one a line:

- a field that can hold text and is marked neither `personal`, `person` nor `notPersonal`;
- a field whose name says personal data and is not marked;
- a personal field whose name says a kind of data its category does not say it holds, unless its mark
  [rules it out](/personal-data/processing-record/#a-name-that-says-what-the-field-does-not-hold);
- text no mark reaches;
- a personal field in the default category, which declares no legal basis;
- logs that carry the [text of errors](/reference/observability/#error-text);
- a store of personal data that declares no location, so the record cannot say whether it is a
  transfer;
- an erasure exemption claimed under one of the tenant's laws that [keeps
  nothing](/personal-data/laws-per-tenant/#an-exemption-that-comes-to-nothing), since another of them erases
  the category.

## `bounda personal-data changes`

Prints what the project declares that keeps personal data for less than the tenant's database
[accepted](/personal-data/changing-the-declaration/), and what accepting it would destroy. Nothing is
destroyed for what waits until `--apply` accepts it. Meanwhile the app goes on destroying what both
declarations allow.

```bash
bounda personal-data changes
bounda personal-data changes --all-tenants
bounda personal-data changes --apply --actor ops-ana
```

```
declared to keep less than the database accepted; nothing is destroyed for it until bounda personal-data changes --apply
  invoices  kept 30d instead of 6y (in force since 2026-03-01T00:00:00.000Z)
    once accepted, destroys the data of 12 persons now, telling customer.billing.stripe of 9; that of 2 restricted persons once their restriction is lifted
```

It lists:

- a shorter retention;
- an erasure exemption dropped;
- a `legal-obligation` basis left;
- a field [moved to a category](/personal-data/changing-the-declaration/#changing-a-category) that
  keeps less;
- first, under `+` and the name of each law added to
  [`laws`](/personal-data/categories/#the-laws-the-app-is-under) that the database has not accepted,
  after a line `kept data that <law> does not let you keep`, the categories that law ends the keeping
  of.

Under each comes how many persons' data goes now, how many of them each recipient is told of, and how
many more are [restricted](/personal-data/restricting/), whose data goes once the restriction is
lifted. When the worker has yet to record when each person was last active, a last line says how many
events behind it is. Counting reads every person the database holds.

| Flag | What it does |
| --- | --- |
| `--apply` | Accept what waits: the worker then destroys, for good, what is no longer kept. Run it once the new declaration runs on every instance |
| `--all-tenants` | Go through every tenant that holds personal data, each through its own configuration. Each line starts with the tenant |

Takes the [project flags](/reference/cli/shared/#project-flags) and
[`--actor`](/reference/cli/shared/#who-runs-a-command). It boots the project, so it accepts what any
start accepts by itself.

| What happened | Prints |
| --- | --- |
| Nothing waits | `nothing waits: the database accepted the personal data declared` |
| `--apply` accepted it | `accepted; the worker destroys what is no longer kept from now on, for good`, then each change. The [access log](/personal-data/access-log-changes/) records it as `acceptPersonalDataChanges` |

With `--all-tenants`, a tenant that fails is named on standard error and the rest go on. The tenants
are those whose key the [tenant key store](/personal-data/keys/#the-tenant-key-store) of their own
configuration holds. One that has not started since its key
[moved to another store](/personal-data/rotating-keys/#moving-a-tenants-key-to-another-store) is left
out, and so is a forgotten one.

| Exit code | When |
| --- | --- |
| `0` | Printed or accepted, whether something waited or not |
| `1` | The command line is wrong |
| `2` | The project could not be loaded, a tenant could not be reached, or the call was refused or failed |

**On Cloudflare** it exits with `2`: call `previewPersonalDataChanges` and `acceptPersonalDataChanges`
[from a Worker](/reference/cli/shared/#on-cloudflare).

## `bounda recipients`

Lists who receives personal data, through every implementation of the ports that send some. With a
person, it prints who received theirs ([Recipients](/personal-data/recipients/)).

```bash
bounda recipients
bounda recipients --json
bounda recipients c-42 --actor ops-ana
```

```
recipients
  customer.crm.brevo (chosen)  Brevo, third-party, FR: contact, invoices; 37 persons disclosed through it
    being told what was recorded before it was declared
  customer.mailer.mailchimp (chosen)  Mailchimp, processor, US, transferred to US under standard-contractual-clauses (article 46(2)(c)): contact; 812 persons disclosed through it
    2 notices failed: bounda dead-letters list --kind recipient --handler customer.mailer.mailchimp
  customer.mailer.memory  nothing leaves the app through it: contact; 0 persons disclosed through it
  order.sms.twilio  no longer in the app, 4 persons disclosed through it
```

Each line says:

1. The port and the implementation, with `(chosen)` on the one the configuration chooses.
2. Its recipient as it declares it now: name, kind, country and, out of the European Economic Area,
   the transfer, with the legal regime it goes to, its safeguard and the article it rests on. Under
   two laws or more, the name and the country, then in brackets what each law says of it, by the
   law's name: its kind and the transfer sending it data is under that law.
3. The categories the port sends.
4. How many persons the store recorded as disclosed through it, each once however many transfers.

Under it, whether the worker is still telling it what was recorded before it was declared, presumed
disclosed to it, and how many of its notices wait as failed
[dead letters](/reference/cli/operations/#bounda-dead-letters-list).

**`no longer in the app`** is an implementation the store remembers and the app lacks. Its notices
wait as dead letters until one of these:

- its file is added again;
- it is named in the [`formerly`](/personal-data/recipients-over-time/#a-port-declared-late)
  of what took it over;
- an operator tells its recipient and discards them.

With no port that sends any, it prints `recipients: no port sends personal data`.

**With a person** it prints, as JSON, what `app.recipientsOf` answers: the recipients of their data, as
they may ask for them (article 19), a recipient once under each implementation and transfer their data
went to it under (article 15(2)). The access log records it as `recipientsOf`, by `--actor`.

| Flag | What it does |
| --- | --- |
| `--json` | Print every implementation as JSON, as `app.status()` lists them under `recipients` |

Takes the [project flags](/reference/cli/shared/#project-flags) and
[`--actor`](/reference/cli/shared/#who-runs-a-command).

| Exit code | When |
| --- | --- |
| `0` | Listed |
| `1` | The command line is wrong |
| `2` | The project could not be loaded, or the recipients could not be read, which standard error and the logs say |

**On Cloudflare** it exits with `2`: call `status()` or `recipientsOf(person)`
[from a Worker](/reference/cli/shared/#on-cloudflare).
