---
title: Personal data in read models
description: Columns sealed at rest, columns in the clear, and what a projection does when a person is forgotten.
---

A read model that projects an event with personal fields has copies of them in its rows. Its
view marks them, as an event's payload does, with two methods of the field builder:

```ts
// app/read/customer-directory/view.ts
import type { View } from "./+types/view";

export const fields = ({ f }: View.FieldsArgs) => ({
  customerId: f.string().primaryKey().person(),
  email: f.string().personal().unique(),
  plan: f.string().notPersonal(),
});
```

`.person()` marks the column that holds the id of the person the row is about, a `string`
column, at most one per read model. A person who appears in many rows, such as a customer in an
order summary, is marked on that foreign column (`customerId: f.string().index().person()`), with
its own index if the export of a person with many rows must be fast. `.personal()` marks a column
that holds their personal data, in the default [category](/personal-data/categories/) or the one it names
(`.personal({ category: "invoices" })`). The person's [export](/personal-data/exporting/) includes
the rows that name them, and a [query](/personal-data/access-log/) of a read model with personal fields is
recorded in the access log.

A value derived from a person's data is their data too, a hash of their email as much as the email,
so a read model that projects an event with personal fields says whose each row is with `.person()`,
which lets a [redaction](/personal-data/correcting/) hide the person's values at once, or states in
its view that it keeps nothing of anyone's data, nor anything derived from it:

```ts
// app/read/orders-per-day/view.ts
import type { View } from "./+types/view";

export const fields = ({ f }: View.FieldsArgs) => ({
  day: f.string().primaryKey().notPersonal(),
  orders: f.number(),
  total: f.number(),
});

// Counts and totals: nothing of the address or the note on an order.
export const holdsPersonalData = false;
```

A read model that does neither does not compile in `.bounda/types.ts`, and the app refuses to start
with `ConfigurationError`, naming the events. One that states it marks no field `.personal()` or
`.person()`, a redaction neither hides nor rebuilds it and a forgetting leaves it as it is: the
statement is the app's, and so is anything it keeps that the statement leaves out.

## Sealed at rest

A column marked `.personal()` is sealed: the runtime encrypts each value under the key of the
row's person in the column's category, as it does an event's field, and the table holds only the
envelope. Projections write the value and read it back as it was; queries read it opened. Whatever
goes around them sees ciphertext: a statement run on the database, a copy or a backup of it,
`client.raw`. Beside it the table keeps `<column>__key`, the fingerprint of the key the value went
in under, which says nothing of the value.

A value opens only [in its row and column, for its person](/personal-data/keys/#a-value-opens-only-where-it-was-sealed).
So an update that changes the primary key or names another person in the `.person()` field writes
every personal field the row holds a value in, and is refused with `ConfigurationError` if it leaves
one out: that value was sealed for the row, or for the person, before.

Once the person's category is forgotten its key is gone, so the column reads as `null` from then
on, in every copy of the table ever made: forgetting does not depend on what the read model's
projections do, and a read model needs no projection of `PersonalDataForgotten` for a sealed
column. The row type says so: a sealed column reads `T | null`. A read model that would rather drop
the rows of a forgotten person still projects the event and deletes them.

Which key a value goes in under is the runtime's to say: the one the event being projected was
opened under for that person and category, so a rebuild puts every row under the key it was first
written under; else the one the person holds; else the last a forgetting kept. A forgetting
recorded after the event comes before the last two: once one has forgotten the column's category
the value is written under a key no one keeps, and once one has kept it, under the key it kept,
whatever key the person has been given since. So a column in another category than the field it
copies stays forgotten, or restricted, through a rebuild after the person is back, though the
event still opens. One that copies a field of another category goes with that one [as
well](#copied-from-another-category). A projection that reads a kept value may write it back, so there [where the
value comes from](#written-back-by-a-projection) decides. A row with a personal value and no person in its `person` column is refused
with `ConfigurationError`. A value of a person who holds no key in its category, because the event
carried no personal data of theirs in it, is written under a key no one keeps and reads as `null`:
mark the event's field too, in the same category.

A sealed column is never sorted (`orderBy` refuses it) nor filtered by range. `.index()` or
`.unique()` gives it a blind index instead, `<column>__index`: an HMAC-SHA256 of the value under
the database's index key, apart for each read model and column, so `where` matches it by equality,
`ne` or `in`, and `.unique()` holds on it. A value written under a key no one keeps has none:
nothing finds it by a value it no longer reads, and it holds no place among unique ones.

```ts
// app/read/customer-directory/queries/by-email.ts
export const repository = ({ table, email }: Query.RepositoryArgs) => table.findOne({ email });
```

Hand-written SQL compares the index column to what `client.blindIndex(field, value)` computes:

```ts
export const repository = async ({ client, email }: Query.RepositoryArgs) =>
  client.get(
    `SELECT * FROM "bounda_rm_customer_directory" AS c
     WHERE ${client.unrestricted("c", { matching: ["email"] })} AND c."email__index" = ?`,
    [await client.blindIndex("email", email)],
  );
```

`matching` names the sealed fields the statement mentions ([why](#in-sql-you-write)).

While a [reseal](/personal-data/rotating-keys/#recovering-from-a-full-compromise) moves the table under the database's new key,
a value has two indexes, one under each key, and the table holds one of them. `where` matches both;
a statement of your own stays right through it by comparing with `client.blindIndexes(field,
value)`, every index the value may have, with `IN`.

The index key is one random key per database, created when the first read model with a blind
index starts and kept wrapped under the [key wrapper](/personal-data/keys/) as the persons' keys are,
rewrapped with them when the master key rotates: a copy of the database computes no index without
it. Forgetting empties the index of each value whose key it destroyed, so a forgotten email no
longer matches anything, nor tells two forgotten rows apart, and its key field then reads
`forgotten`.

## In the clear

A column that SQL must sort or filter by range is kept in the clear with
`.personal({ clear: true })`. It is stored as it is, so the read model must project
`PersonalDataForgotten`, from `projections/bounda/personal-data-forgotten.ts` or from another
projection of `projections/bounda/` whose `on` names it, or `.bounda/types.ts` does not compile and
the app does not start:

```ts
// app/read/customer-directory/projections/bounda/personal-data-forgotten.ts
import type { Projection } from "./+types/personal-data-forgotten";

export const project = async ({ event, table }: Projection.Args) => {
  await table.delete({ customerId: event.payload.personId });
};
```

A read model that marks a column `.person()` and none `.personal()` while it projects an event
with personal fields projects `PersonalDataForgotten` too, on the same terms: what it derives from
them, the length of a note or a hash of an email, is kept in the clear.

What it does is the read model's business: delete the row, as here, keep it without the personal
columns by upserting it again without them, or keep a count. Its payload says which
[categories](/personal-data/categories/) went: `categories`, every one but those an exemption kept when the
person was forgotten as a whole, and only those named when a consent was withdrawn (`whole:
false`). A read model clears what it holds of those categories alone, so a newsletter's subscribers,
all of them `marketing`, go when that category does, and stay when only an invoice is at stake:

```ts
// app/read/newsletter/projections/bounda/personal-data-forgotten.ts
import type { Projection } from "./+types/personal-data-forgotten";

export const project = async ({ event, table }: Projection.Args) => {
  const { personId, categories } = event.payload;
  if (categories.includes("marketing")) await table.delete({ subscriberId: personId });
};
```

A column in the clear is read as it is by a direct read of the table, a copy and `client.raw`, and
the access log records a query that takes `client.raw` on such a read model as unattributed. A
projection of a personal event handles `null` as well, since a rebuild replays every event, the
forgotten ones included: a column in the clear that is `NOT NULL` takes a `null` email badly, so
make it optional and leave it out. A sealed one takes it: `null` is sealed like any value.

A copy keeps a column in the clear as it was, a forgotten person's included: that is what `clear`
costs. Once the tenant is forgotten, how long a copy keeps it depends on the engine. SQLite through
libSQL [encrypts the file](/personal-data/keys/#encrypted-database-files) under the tenant's key, so no copy opens.
PostgreSQL has no encryption of its own under a key per tenant ([PostgreSQL
wiki](https://wiki.postgresql.org/wiki/Transparent_Data_Encryption)), so a copy keeps the column
for as long as you keep the copy. A Durable Object empties its storage, but Cloudflare keeps its
[point-in-time history](https://developers.cloudflare.com/durable-objects/api/storage-api/) for 30
days, encrypted under [keys of its
own](https://developers.cloudflare.com/durable-objects/reference/data-security/), not the
tenant's. Wherever a copy is restored under the app, the tenant is forgotten in it again before it
serves anything, and an app names, once as it starts, the fields kept in the clear in a database not
encrypted under the tenant's key. To keep a column readable in no copy, seal it: `.personal()`
without `clear`, found by equality through its blind index, never sorted or filtered by range.

## What a forgetting kept

A category an exemption of article 17(3) keeps past `forget(person)` is restricted until its
retention ends (see [Categories](/personal-data/categories/)). The runtime marks the key field of each value written
under the key it kept, and the export marks those fields restricted. A person who comes back gets a
new key: what is written of them from then on goes under it and reads as any other value. When the
kept key's retention ends the key goes, and the old values read as `null`, while the new ones still
read: the key, not the text, tells them apart.

Until then, a query on the `erasure-exemption` basis or one of article 18(2) reads the kept values.
One on no basis never does, and whether it reads the rest of the row depends on what the row holds:

| Beside the kept value, the row holds | A query on no basis |
| --- | --- |
| A personal value in force: the email of a person who is back, or one of a category not forgotten | Reads the row, the kept value as `null` |
| No other personal value, or only forgotten ones | Leaves the row out |
| Anything, when the kept value is [in the clear](#in-the-clear) | Leaves the row out. Seal the column, unless SQL has to sort it or filter it by range |
| Anything, when the person asked for a [restriction](/personal-data/restricting/) that covers it | Leaves the row out |

A filter sees what the query reads: `where: { email }` does not find a row by an email that was kept,
and `where: { email: null }` finds it. A kept value still holds its place in a `.unique()` column, so
no other row takes it until its retention ends.

**Writing to an old row brings it back.** A projection that sets the new email of a person who is back
on every row of theirs returns the orders the law keeps to lists, counts and totals, with their
columns that are not personal, such as a date and an amount. To keep those out of sight, do not write
to those rows, or mark those columns `.personal()` in the category that is kept, so they read as
`null` too.

An event can hold both at once in one category, once a field [moved](/personal-data/changing-the-declaration/#changing-a-category)
there already kept. Each value [the event gives](#written-back-by-a-projection) then follows the field that holds it, and one
a projection makes out of them, or one both hold alike, counts as kept.

### In SQL you write

`client.get` and `client.all` open each sealed field a statement selects under its own name, by `*`
too. A value opens only in its row, so select the primary key and the `.person()` field beside it,
and rename or combine fields in code, once the query has read them. `SELECT previous AS address` and
`COALESCE(previous, address) AS address` are refused with `ConfigurationError`, as is a statement
without the key or the person. One of another read model's table does not open: query that read model.

Your SQL sees what is stored, so it would match a row by the value that was kept. `client.unrestricted()`
therefore leaves out every row that holds one, whatever else is in it, and a page, a count or a total
of the statement lacks rows that `table` reads. To read them, name in `matching` every sealed field the
statement mentions, its `__index`, `__key` and `__from` columns included. Only selecting the field itself, under
its own name or through `*`, needs no name; a column under another name or inside an expression does.
Through `client.raw` every sealed field it selects does, by `*` too, since nothing filters what the
driver answers. `[]` is for a statement that mentions none otherwise:

```ts
// app/read/customer-orders/queries/spent.ts
export const repository = ({ client }: Query.RepositoryArgs) =>
  client.get(
    `SELECT SUM(o.total) AS spent FROM bounda_rm_customer_orders AS o
     WHERE ${client.unrestricted("o", { matching: [] })}`,
  );
```

It then reads the rows `table` does, except those whose kept value is in a field you name. A field
you mention and do not name may tell of its kept value
([what is not covered](/reference/limitations/#restricted-rows)).

### Written back by a projection

A projection that reads a row and writes it back keeps each value under the key it was read under.
What it has read of the person while it handles one event decides for each personal value of theirs it
writes, by the first of these that holds:

| The value written is | It goes |
| --- | --- |
| The event's: equal to a field of its payload or to a whole element of one, such as `address.city`, or the same text trimmed or in another case | Under the key the event gives, so what a person who is back gives reads as any other. A kept value read in the column's category is an exception: only the same person's field of that category gives it again |
| Equal to one read in the column's category | Under the key that one was read under, the one in force when it was read under both |
| Equal to one read in another category | Under the key the event gives, if it was in force there; if it was kept, as the forgetting left the column's category: restricted when it kept that one too, forgotten when it did not. Either way it [goes with the category it was read in](#copied-from-another-category) too |
| Anything else, a kept value of the column's category having been read | Under that kept key, as it may derive from it; of several, the one whose retention ends first |
| Anything else | Under the key the event gives; of an event that [holds both](#what-a-forgetting-kept) in the category, the kept one ([a limit](/reference/limitations/#restricted-rows)) |

A country or a yes is often the same text in two fields that have nothing to do with each other. So an
event that says `Spain` in a field of another category, or in one that is not personal, leaves
restricted the `Spain` a forgetting kept. Keep a column in the category of the event's field it copies:
in another one, what a person who is back gives [stays restricted](/reference/limitations/#restricted-rows)
if it is the same as before.

So composing or transforming what the event gives, as `` `Lives at ${event.payload.address}` `` does, in
a projection that read a kept value of that category, restricts the result. It does not lift by
itself: a projection that composes it in the row it reads finds the restricted one at the next event
and restricts it again, for as long as the kept key lasts. To keep it in force, or to bring it back,
store the event's value as it is and compose it in the query, or write it without reading the row
first, with `table.update`:

```ts
// app/read/customer-card/projections/customer/address-changed.ts
import type { Projection } from "./+types/address-changed";

export const project = async ({ event, table }: Projection.Args) => {
  await table.update(
    { customerId: event.aggregateId },
    { label: `Lives at ${event.payload.address}` },
  );
};
```

A column has one key. One that gathers values, a list of every address in a `f.json()`, goes whole
under the kept key once it holds a kept value. A query on no basis reads the column as `null`, what
was given since with it, and still reads the rest of the row. So does every query once that key's
retention ends, and a rebuild then brings back what the events still give. Keep one row per element
instead, and each goes by its own key.

Version 0.7.0 and earlier wrote a kept value back under the key in force: those rows, and what is
copied from them, are read on no basis until the read model is [rebuilt](/guides/rebuilding/). They
also marked as in force what was written in a category already forgotten: until then too, a count on
no basis includes a row that holds such a value beside a kept one, though no query reads it.

## Copied from another category

A column may be in another category than the value a projection writes in it: an invoice, kept by law
for six years, with the email the customer gave on consent. That value is of both categories, and goes
with whichever is forgotten first:

| When the category it comes from is | The copy |
| --- | --- |
| Forgotten, alone or with the person | Reads as `null`, though the column's category is kept |
| [Kept](#what-a-forgetting-kept) by a forgetting | Is restricted, and ends with that retention |

It is what a rebuild leaves, since the event no longer gives the value. **To keep a value for as long as
the column's category, mark the event's field in that category**: the address an invoice must keep is
`invoices` in the event, and the one the customer can take back is a field of its own.

The value is sealed under the keys of both, and told as a copy [between
persons](#copied-from-another-person) is: by what the projection read through `table`, or the event
gives in a field marked personal, while it handles one event. One the person also gives in the column's
category is no copy. A column [in the clear](#in-the-clear) is emptied, or its row deleted when the
column is not optional, before your own projection of `PersonalDataForgotten` runs.

After a deploy [moves a field to another category](/personal-data/changing-the-declaration/#changing-a-category),
[rebuild](/guides/rebuilding/) the read models that copy it into a column of a third one: until then
their rows go with the category it left, not with the one it is in. Rows [written before
0.9.0](#rows-from-before-090) do not say which category they were copied from.

## Copied from another person

A projection may write into one person's row what it read of another: a referral's row with the name
of whoever made it, a shared basket's with everyone in it. That value is of both, and goes with
whichever is forgotten first:

```ts
// app/read/customer-directory/projections/customer/referred.ts
import type { Projection } from "./+types/referred";

export const project = async ({ event, table }: Projection.Args) => {
  const { referredBy } = event.payload;
  const referrer = await table.findOne({ customerId: referredBy });
  await table.update({ customerId: event.aggregateId }, { referrerName: referrer?.name ?? null });
};
```

The value is sealed under the key of the person it was read of, then under that of the row's person,
so without either key it reads as `null`, in every copy of the table. Beside it the table keeps
`<column>__from`, which names the other person and their key. When that person is forgotten, a
[column in the clear](#in-the-clear) that holds such a copy is emptied, or its row deleted when the
column is not optional, before your own projection of `PersonalDataForgotten` runs. What the
forgetting [kept](#what-a-forgetting-kept) of them is kept in the copy too, and ends with its
retention.

The runtime tells a copy by what the projection read through `table` or was given by a field of the
event marked personal of someone else, while it handles one event: a value equal to one of those, or
a text or a list that holds it. So:

- **What the row's person gives too is theirs.** Two people who live in the same city each keep their
  own, alone or in an address that names it.
- **A value made of several persons' goes whole**, a list of everyone in a basket, with the first of
  them forgotten. A rebuild makes it again of those left. Keep one row per person to lose one alone.
- **A value transformed is not told**: the initials of a name, or a hash of it
  ([a limit](/reference/limitations/#a-copy-in-someone-elses-row)).

To show the value while it exists without keeping a copy, store the other person's id and read their
row in the query.

### A column marked later

A copy written while its column was `.notPersonal()` does not say whom it came from, so a forgetting would
miss it. The first start of the code that marks the column finds such values and has the read model
rebuilt, by itself:

- **Until the rebuild is done, a query or export of it is refused** with
  [`READ_MODEL_RESTORING`](/reference/errors/#read_model_restoring). The rest of the app serves. A small
  read model is back within a read or two; a large one takes as long as projecting its events.
- **It waits for the events.** When the same deploy marks a field of an event, the rebuild starts once
  [what was written before is sealed](/personal-data/marking-later/), which in a rolling deploy is about a
  minute after the last instance of the previous code stops. A
  [rebuild you run](/guides/rebuilding/) before then does not spare the app its own.
- **It rebuilds nothing** when the column is new, or held no value.
- **In a rolling deploy**, the previous code goes on projecting into the table without the mark. The new
  code then rebuilds it again, as it does when it projects an event the previous code wrote before the
  event's field was marked, so the read model may be refused more than once until the last instance of the
  previous code stops. The previous code goes on serving, and may show in the column what the new one
  sealed. That takes both on this version of Bounda: when you upgrade, mark columns in a later deploy, or
  stop the previous code first.
- **Rows your own SQL wrote** into a read model with projections go, as in any
  [rebuild](/guides/rebuilding/). One that projects no event of your app keeps its rows, and its values
  are sealed where they are, as the row's person's.

Code that marks a column and starts on a [frozen tenant](/personal-data/freezing-a-tenant/) serves the
read model, with `null` in the column unless it is `clear`, and rebuilds it once the tenant is unfrozen.

### Rows from before 0.9.0

Rows written by 0.8.0 and earlier do not say whom, or which category, a value was copied from, so a
forgetting would miss the copy. The first start on a database those versions wrote, upgraded or
restored from a backup, finds such tables and has them rebuilt:

- **It rebuilds every read model with a sealed column or one in the clear**, by itself, once. The
  worker does it, and so do the reads of it. One that projects no event of your app is left as it is,
  since a rebuild would not bring its rows back.
- **[Stop every instance of the previous version first](/guides/releasing/)**, as for any upgrade: a row
  one of them writes after the rebuild does not say it either.
- **Until it is done, a query or export of it is refused** with
  [`READ_MODEL_RESTORING`](/reference/errors/#read_model_restoring). A small read model is back within
  a read or two; a large one takes as long as projecting its events, so choose when to upgrade. A
  [frozen tenant](/personal-data/freezing-a-tenant/) waits until it is unfrozen.
- **A database that 0.9.0 itself upgraded** no longer tells its old rows apart, nor does a backup of
  it. [Rebuild](/guides/rebuilding/) its read models by hand, unless you did after that upgrade.

## Written around the runtime

A projection that takes `client.raw` writes through the driver, around the runtime. Whatever it
leaves in a sealed column in the clear, or in a personal column without its key field, is sealed
before the batch commits, so nothing it wrote in the clear is ever stored. Over a value already in a
column [in the clear](#in-the-clear), set its `<column>__key` to `NULL` in the same statement, so the
runtime says anew whose the value is. It never copies an
envelope from one row or column to another, where it [would not open](/personal-data/keys/#a-value-opens-only-where-it-was-sealed):
read the value through `table` and write it there. A projection that writes
a value of another person through the driver still names the row's person in the `person` column.

## A read model renamed or deleted

A read model you rename is a new one: it fills from the events in a table of its own. The old table stays,
as it does when you delete a read model, and so does the table left behind by one you move to another
database. Nothing writes to that table any more, so a forgetting or a
[correction](/personal-data/correcting/) no longer reaches it.

**The first forgetting or correction it misses drops it**, whole, since nothing says any longer which of
its columns are personal. The worker does it in two steps:

1. When it finds the table behind the forgetting, it marks it to be dropped.
2. An hour later, it drops it if the mark still stands.

An instance whose code declares the read model takes the mark away when it starts, and every quarter of an
hour while it runs. So in a [rolling deploy](/guides/releasing/#deploying-a-change-to-events) the table stays while
the previous code runs, whose projections apply the forgetting, and it goes within two hours of its last
instance.

[Forgetting the tenant](/personal-data/forgetting-a-tenant/) drops it at once.

If the code that declares it comes back, its next start creates the table again and fills it from the
events. SQL of your own that reads `bounda_rm_<read_model>` directly finds no table after the drop: point it
at the new name when you rename. A table that a view of your own reads is emptied and stays.

A table in a database the configuration no longer names is
[out of reach](/reference/limitations/#a-read-model-in-a-database-no-longer-configured).

## Changing a column's mark

A read model whose personal columns change, a column newly sealed, kept in the clear, or given a
blind index, goes through its rows once when the app starts, before anything reads them, a page per
transaction: a value in the clear in a column now sealed is sealed, an envelope in a column now kept
in the clear is opened, a missing key field or blind index is filled. A value a forgetting kept stays
under the key it kept. A column whose stored type
changes needs a rebuild, as any such change does: on SQLite a `number` or `boolean` column newly
sealed, which becomes text, and on PostgreSQL any but a `string` one. A primary key is never
sealed, and a field whose name ends in `__key`, `__index` or `__from` is refused, since the runtime keeps
those columns.
