# @bounda-dev/cloudflare

## 0.10.0

### Patch Changes

- 02cd140: **Marking a read model's column `.personal()` in a later deploy no longer leaves what it held of someone you then forget.** When a projection had copied one person's name into another person's row while the column was `.notPersonal()`, forgetting them left the copy there until you ran `bounda rebuild`. Now the app rebuilds that read model by itself, and refuses its queries and exports with `READ_MODEL_RESTORING` until it is done. The rest of the app serves.
  
  - **How long it takes**: as long as projecting its events. A small read model is back within a read or two. When the same deploy marks a field of an event, the rebuild waits until the events written before are sealed.
  - **In a rolling deploy**, the read model is rebuilt again for what the previous code projects into it meanwhile.
  - **Upgrade first, mark later**: an earlier version of Bounda does not say what it projects without the mark. Mark the column in a deploy after the one that upgrades, or stop the previous code before it.
  - **Nothing is rebuilt** when the column is new or held no value, or when the read model projects no event of your app.
  - **A copy from before the mark**, restored under the app or before a start, gets the same.
  - **If you already marked a column later** with an earlier version, nothing is rebuilt for you: that database no longer tells. Run `bounda rebuild <read-model>` for it once.
- 7f730d4: **A backup taken with 0.8.0 or earlier no longer shows someone you forgot, inside another person's row.** When a projection writes into one person's row what it read of another, such as the name of whoever referred them, a read model says whom the value came from since 0.9.0. A backup from before lacks that, so restoring it showed the name of a forgotten person in that row until you ran `bounda rebuild`. Now the app rebuilds those read models by itself, and refuses reads of them with `READ_MODEL_RESTORING` until each is done.
  
  - **Upgrading straight from 0.8.0 or earlier** does the same once, with every read model that has personal fields besides the person's id. A small one is rebuilt within its first read or two. A large one refuses reads until it is done, which takes as long as projecting its events: upgrade when that is acceptable. As for any upgrade, stop every instance of the previous version first.
  - **A frozen tenant** is not rebuilt until it is unfrozen, and its reads and exports are refused with `TENANT_FROZEN` until then: upgrade before you freeze one.
  - **On Cloudflare**, a read refused this way arms the object's alarm, which goes on with the rebuild.
  - **If you already run 0.9.0**, nothing is rebuilt for you: that database no longer tells which rows are from before. If you upgraded it from an earlier version and never rebuilt its read models, run `bounda rebuild <read-model>` for each. A backup you took of it between the upgrade and that rebuild needs it too after a restore.
  - **If you wrote your own adapter**, its `createReadModel` sets the checkpoint `unsourcedMark(name)`, from `@bounda-dev/core/adapter`, to 1 in the transaction that adds a `<field>__from` to a table that already had the `<field>__key`. `restoreContract` checks it. Its `rebuildReadModel` starts afresh when the shadow a paused rebuild left has other fields, which `readModelRebuildContract` checks.
- c4097a7: `@bounda-dev/core/host` holds what a package that ties Bounda to a web framework needs, whatever the framework:
  
  - `createHostedApps`, the apps a process serves its requests from, one for all or one per tenant. With `takeover: false`, a call serves the apps an earlier one under the same key runs instead of stopping them: for a framework that evaluates a module more than once per process.
  - `tenantOfRequest` and `actorOfRequest`, which tenant a request reaches and who makes it, and `actAs`, the client it is served with, acting as who the host names. A request whose tenant or actor cannot be named is recorded in the host log and refused.
  - `keyedClient`, whose commands carry a request's idempotency key, and `refusalOf`, the HTTP status that answers each refusal.
  - `personalDataExportResponse` and `tenantExportResponse`.
  - `nextWake`, when to run an app again on a host with no background loop, from what `runUntilIdle`, `nextDueAt` and the app's lag report, and `wakeLagOf`, which reads that lag.
  
  `@bounda-dev/react-router` and `@bounda-dev/cloudflare` now stand on it, and export and do what they did, but for one error: when `tenant` gives something that is no name, such as a whole session, it says its type and no longer quotes it.
- b919028: **Marking an event's field `personal()` in a later deploy no longer leaves the copies a read model made of it in other people's rows.** When a projection had copied one person's name into another person's row while the event's field was not marked, forgetting them left the copy there until you ran `bounda rebuild`. Now the app rebuilds that read model by itself, once the events written before the mark are sealed.
  
  - **It goes on serving meanwhile.** Only if someone is forgotten before the rebuild is done are its queries and exports refused, with `READ_MODEL_RESTORING`, until it is.
  - **In a rolling deploy**, what the previous code writes gets the same once that code has stopped.
  - **Nothing is rebuilt** when the events named their person already and only gave their values to that person's rows.
  - **Upgrade first, mark later**: an earlier version of Bounda leaves no word of what it sealed, projected or forgot. Mark the field in a deploy after the one that upgrades, or stop the previous code before it.
  - **If you already marked an event's field later** with an earlier version, nothing is rebuilt for you: that database does not tell. Run `bounda rebuild <read-model>` once for each read model that copies from it.
- Updated dependencies [3a1c4e8]
- Updated dependencies [02cd140]
- Updated dependencies [2f5a200]
- Updated dependencies [7f730d4]
- Updated dependencies [66114a4]
- Updated dependencies [e60f6bf]
- Updated dependencies [9c62697]
- Updated dependencies [8be6074]
- Updated dependencies [cb7061f]
- Updated dependencies [587d066]
- Updated dependencies [c4097a7]
- Updated dependencies [516ea6b]
- Updated dependencies [4876ad9]
- Updated dependencies [724e6c4]
- Updated dependencies [fb7f873]
- Updated dependencies [b919028]
- Updated dependencies [096796b]
- Updated dependencies [6f44582]
- Updated dependencies [92ead6e]
- Updated dependencies [08fcf26]
- Updated dependencies [1c70999]
- Updated dependencies [031512a]
- Updated dependencies [ae051da]
- Updated dependencies [94169f3]
- Updated dependencies [9df6697]
- Updated dependencies [4a38ea5]
- Updated dependencies [505fd0e]
- Updated dependencies [4b16552]
- Updated dependencies [b159a18]
- Updated dependencies [a16d6fe]
- Updated dependencies [21f2446]
- Updated dependencies [6805802]
- Updated dependencies [82cac43]
- Updated dependencies [cb1007a]
- Updated dependencies [28203b0]
- Updated dependencies [25c0004]
- Updated dependencies [ef743b3]
- Updated dependencies [2cf0a39]
- Updated dependencies [89664a1]
- Updated dependencies [e39d778]
- Updated dependencies [1a00afe]
  - @bounda-dev/core@0.10.0

## 0.9.0

### Minor Changes

- a125891: **Forgetting a person now reaches what a projection copied of them into someone else's row.** Bob's row in a directory holds the name of Ana, who referred him. `app.forget("ana")` destroyed Ana's key, but the copy was sealed under Bob's alone: queries went on answering it, and so did every backup. Now a copy is sealed under the keys of both, so it reads as `null` once either is forgotten, in the live database and in any copy of it. A column kept in the clear is emptied, or its row deleted when the column is not optional. What the law keeps of Ana is kept in the copy too, and ends with its retention.
  
  - **Rebuild the read models whose projections read one person's row and write another's** (`bounda rebuild <read-model>`): rows written before this version do not say whom they were copied from.
  - **A value made of several persons'**, such as a list of names, goes whole with the first of them forgotten, until a rebuild makes it of those left.
  - Each personal column gets one more beside it, `<column>__from`, added when the app starts. **An app with a read model's field whose name ends in `__from` does not start**: rename the field, then rebuild that read model. On Cloudflare an object whose table still has the old column does not start, so it cannot rebuild it. There:
    1. Give the read model a new name too.
    2. The old table goes by itself an hour after the first forgetting it misses. Until then it keeps the copies of whoever you forgot before this version, so delete it now if you forgot anyone: in the constructor of your object's class, before `super(ctx, env)`, run `ctx.storage.sql.exec("DROP TABLE IF EXISTS bounda_rm_<old_name>")`, and the same for `bounda_rm_<old_name>__rebuild`, which a rebuild left halfway keeps. The name goes in snake case, and your `tablePrefix`, if you set one, takes the place of `bounda_`.
    3. Call `rebuildReadModel("<newName>")` on each object. Until then, or until its next alarm, queries of the new read model find nothing.
  - **A projection of yours that writes over a personal column kept in the clear through `client.raw`** sets its `<column>__key` to `NULL` in the same statement. Without it the new value still counts as copied from whoever the old one was, and goes when they are forgotten.
  
  [Copied from another person](https://docs.bounda.dev/personal-data/read-models/#copied-from-another-person) says what the runtime tells as a copy and what it does not.
- 8e419e5: **The table of a read model you renamed or deleted no longer keeps the data of someone forgotten.** The old table stays in the database when its read model goes, and no forgetting reached it: a column marked `.personal({ clear: true })` went on holding the name of whoever was forgotten later. Now the table is dropped an hour after the first forgetting or correction it misses. While an instance of the code that declares it still runs, it stays, and it goes within two hours of the last one stopping. Tables left by renames from before this version go the same way. `forgetTenant` drops them at once.
  
  - **SQL of yours that reads the table of a read model that is gone stops finding it.** Point it at the new name. Your app loses nothing: if the read model comes back, it fills again from the events.
  - **An adapter of your own needs one more method, `dropReadModel`**, which `readModelRebuildContract` covers. One built with `createSqliteAdapter` has it already.
  
  [A read model renamed or deleted](https://docs.bounda.dev/personal-data/read-models/#a-read-model-renamed-or-deleted) says when it goes. [Limitations](https://docs.bounda.dev/reference/limitations/#a-read-model-in-a-database-no-longer-configured) lists the tables it leaves for you to drop.

### Patch Changes

- 1aac004: Every package says on npm what it is: a description that names event sourcing and CQRS, and keywords to find it by.
- 68b2f96: **A failure inside a Durable Object becomes a test too.** `captureReproduction(stub, letterId)` has the object capture a dead letter, with every value marked `personal` replaced. What you did not mark stays as it is stored, except the copies of those values it can tell. Read what it answers before you commit it. Save it, and `bounda reproduce --from <file>` writes the test that fails the same, with the Worker's `env` in it.
  
  [Reproducing a failure in a test](https://docs.bounda.dev/guides/reproducing-a-failure/#on-cloudflare) has the route to copy.
- Updated dependencies [08d3b21]
- Updated dependencies [ffe0143]
- Updated dependencies [5da9ee3]
- Updated dependencies [a125891]
- Updated dependencies [be74f0b]
- Updated dependencies [3cc4337]
- Updated dependencies [cbe12ae]
- Updated dependencies [22e5db7]
- Updated dependencies [aafa63c]
- Updated dependencies [1b4ea60]
- Updated dependencies [f71e76e]
- Updated dependencies [965a1ea]
- Updated dependencies [026f637]
- Updated dependencies [1aac004]
- Updated dependencies [7adf0e3]
- Updated dependencies [4f886ae]
- Updated dependencies [cd5bb1c]
- Updated dependencies [7661c35]
- Updated dependencies [7538696]
- Updated dependencies [04d4fe8]
- Updated dependencies [3d1a20d]
- Updated dependencies [8e419e5]
  - @bounda-dev/core@0.9.0

## 0.8.0

### Minor Changes

- 8d7f732: **An app can name `"ccpa"`, the California Consumer Privacy Act, among its laws, alone or beside the others.** `laws: ["gdpr", "ccpa"]` in `bounda.personal-data.ts` has every category, automated decision and recipient judged by it too, and the exports, `recipientsOf`, `status()` and the record of processing tell under `laws.ccpa` what it says. No lawyer has reviewed how Bounda reads it. An app that does not name it changes nothing.
  
  - An export asked under it never shows a value of `government-ids`, `bank-or-card-numbers`, `health-ids`, `credentials` or `biometric`: it tells the category and reads `null`, with `never-disclosed` in `withheld`. A category that holds one of them holds no other kind. Such an export is asked under `ccpa` alone.
  - It asks for no `basis`, and takes `legal-obligation` alone. `erasureExemption` takes `legal-claims` and `consented-research`.
  - An automated decision says what it is `about`: `financial-services`, `housing`, `education`, `employment`, `healthcare` or `other`.
  - A recipient is a `service-provider`, a `contractor` or a `third-party`. One the data is sold to or shared with is refused, since Bounda has no way yet for a person to opt out of it.
  - `processedFor` takes `inferring-characteristics`, which is refused under this law for sensitive data. No other law reads it.
  - It has no rule on other countries, so nothing under it takes a `safeguard`.
  - Adding it can end what a category under the GDPR kept past a forgetting. `bounda personal-data changes` says which and whose data would go, and nothing is destroyed until it is accepted.
  - `bounda personal-data inventory --law ccpa` prints what the declaration says of what a privacy policy must describe, with each category in the terms of the act.
  
  Before you add it to an app that keeps one of those values beside other data, start 0.8.0 once with the declaration as it is, and split the category in a later deploy: a value is held back by the categories it was ever in, and Bounda knows what each held only from its first start.
- 154cf60: **An app says which privacy laws it is under, and what each law says of its data is told apart from what the app declares.** `bounda.personal-data.ts` exports `laws`, as `["gdpr"]`. What the exports, the record of processing, `recipientsOf` and `status` tell of a law, a basis, a right, an exemption, a transfer, is now in `laws.gdpr` of the thing it is said of.
  
  What to change in an app:
  
  1. Add `export const laws = ["gdpr"] satisfies PersonalData.Laws;` to `bounda.personal-data.ts`, then run `bounda generate`. Without it the file does not compile and the app does not start. An app without that file is under the GDPR and changes nothing.
  2. Where code reads what Bounda tells, read it from its new place:
  
  | Of | Before | Now |
  | --- | --- | --- |
  | a person's export, and its stream's header | `rights` | `laws.gdpr.rights` |
  | a category, in the exports and the record | `basis`, `special`, `criminal`, `erasureExemptions` | `laws.gdpr`, under the same names |
  | an automated decision | `ground` | `laws.gdpr.ground` |
  | a recipient, in `recipientsOf`, the exports, the record and `status` | `kind`, `transfer` | `laws.gdpr.kind`, `laws.gdpr.transfer` |
  | a category of a recipient | `basis` | `laws.gdpr.basis` |
  | a store kept in another jurisdiction, in the exports | `transfers`, each with its safeguard | `stores`, each with its `laws.gdpr.transfer` |
  | a holder or a record of the inventory | `transfer` | `laws.gdpr.transfer` |
  | what an export held back | each `withheld`'s `article` | `laws.gdpr.withheld` of the export or the record, by `reason` |
  
  3. A `PersonalDataAccess` written by hand for an export, as a test of `onPersonalDataAccess` may have, takes the laws it was asked under: add `laws: ["gdpr"]` to its `detail`.
  4. `PersonRecipient`, what `recipientsOf` and the exports list, is now a union told apart by `status`: `DisclosedPersonRecipient` or `UndisclosedPersonRecipient`. Code that reads one goes on as it was. `interface Mine extends PersonRecipient` becomes `type Mine = PersonRecipient & { … }`, and one written by hand as `presumed` or `declared` has `null` dates and says what each law says in `laws`.
  
  - `bounda personal-data inventory --law gdpr`, and `personalDataInventory`'s `laws`, draw the record for the laws they name; each finding says in `askedBy` which laws it matters to.
  - A disclosure is stored with what each law said of its recipient then, so one recorded before the app declared a law is told without that law. A custom `RecipientStore` and a forget ledger of your own keep `laws` where they kept `kind` and `transfer`.
  - New types: `PrivacyLaw`, `PersonalDataLaws`, `RecipientLaws`, `LawStatements` and those of what the GDPR says (`GdprCategory`, `GdprRecipient`, `GdprStore`, `GdprExport`, `GdprRecord` and the rest), with `PRIVACY_LAWS`. `ExportedStore` takes the place of `ExportedTransfer`, and `StoreTransfer` that of `InventoryTransfer`.
- 1ebe4d4: **An app can name `"fadp"`, the Swiss Federal Act on Data Protection, among its laws, alone or beside the others.** `laws: ["gdpr", "fadp"]` in `bounda.personal-data.ts` has every category, automated decision, recipient and store judged by it too, and the exports, `recipientsOf`, `status()` and the record of processing tell under `laws.fadp` what it says. No lawyer has reviewed how Bounda reads it. An app that does not name it changes nothing.
  
  - A category's `basis` and a decision's `ground` are optional under it, and it has no `special` nor `criminal`: what is sensitive follows from what the category `holds`.
  - `erasureExemption` takes `legal-claims`, `public-interest` or `archiving-research-or-statistics`, each kept for its retention. The first two are words of this law alone: `{ fadp: "legal-claims" }` is enough beside a law that keeps the category itself, and refused beside one that would erase it.
  - Adding it can end what a category under the GDPR kept past a forgetting. `bounda personal-data changes` says which and whose data would go, and nothing is destroyed until it is accepted.
  - Transfers are measured from Switzerland, with its own adequate countries and safeguards, such as `swiss-us-data-privacy-framework` and `recognised-standard-clauses`, and each names its `country`, one in the European Economic Area included.
  - An export has the rights the act gives, such as `note-of-dispute` and `prohibition-of-disclosure`.
  - `bounda personal-data inventory --law fadp` and `bounda personal-data export --law fadp` print them for that law alone.
- f7cdd5e: **Each tenant under the laws of its own country.** `runtime.personalData.laws` says which of the laws `bounda.personal-data.ts` declares a tenant is under: a list, or a function of the tenant, the same on Node and on Cloudflare. Without it, every tenant is under all of them.
  
  ```ts
  const LAWS: Record<string, TenantLaws> = { "acme-es": ["gdpr"], "acme-br": ["lgpd"] };
  
  export default defineConfig({
    storage,
    runtime: { personalData: { laws: ({ tenant }) => LAWS[tenant] } },
  });
  ```
  
  - The laws of a tenant decide what a forgetting keeps of its data, which laws an export can be asked under, what its exports, its record of processing, `recipientsOf` and `app.status()` say, and which places a store needs a safeguard for. A law the app does not declare, an empty list and a law named twice do not compile, nor start.
  - `await app.getLaws()`, on every client, says which laws the tenant is under: `app.exportPersonalData(id, { laws: await app.getLaws() })`.
  - The declaration is still checked against every law of the app.
  - Taking a law from a tenant, or giving it one, waits as any change of the declaration does: nothing is destroyed until you accept it, with `bounda personal-data changes --tenant`.
  - Every command with `--tenant` or `--all-tenants` acts under each tenant's laws. `bounda personal-data inventory --tenant` prints the tenant's record, and `personalDataInventory` takes a `tenant`; without one, the record is the whole app's.
  - On Cloudflare every tenant shares one configuration, so its key wrapper and its read models on other adapters are judged under every law of the app.
  - An erasure exemption that keeps nothing for a tenant, since another of its laws erases the category, is stated neither in its exports nor in its record, which reports it as `void-exemption`.
  
  In an app under two laws or more, what each law says is optional in the types where no law was asked for, in `app.status()`, `recipientsOf`, a tenant's export and the record of processing, because a tenant may not be under it: write `laws.gdpr?.basis` there. An export asked under a law has it.
  
  See [laws per tenant](https://docs.bounda.dev/personal-data/laws-per-tenant/).
- e05f01c: **An app can name `"lgpd"`, the General Data Protection Law of Brazil, among its laws, alone or beside the others.** `laws: ["gdpr", "lgpd"]` in `bounda.personal-data.ts` has every category, automated decision, recipient and store judged by it too, and the exports, `recipientsOf`, `status()` and the record of processing tell under `laws.lgpd` what it says. No lawyer has reviewed how Bounda reads it. An app that does not name it changes nothing.
  
  - `basis` takes the ten of article 7, such as `credit-protection`, `health-care` and `research-body`. Where a category holds sensitive data, `special: { condition }`, one of article 11, takes the place of its basis under this law. `biometric-not-identifying` is sensitive under it. Article 11(II)(d) is two words: `legal-claims`, for proceedings, which keeps the data past a forgetting, and `contract-rights`, for a contract with the person, which does not.
  - It reads no `criminal` and no `ground`, and an app under it alone is refused either.
  - A `legal-obligation` requires a category kept, and `research-body`, `legal-claims` and `public-policy` let it be, as its basis or its condition. `erasureExemption` takes `research-body`.
  - Adding it can end what a category under the GDPR kept past a forgetting. `bounda personal-data changes` says which and whose data would go, and nothing is destroyed until it is accepted.
  - Transfers are measured from Brazil, with the European Economic Area alone adequate and its own safeguards, such as `brazilian-standard-clauses`, and each names its `country`, one in the European Economic Area included. The European standard contractual clauses are none of them.
  - An export has the rights the law gives, such as `confirmation`, `decision-review` and `complaint-to-consumer-body`.
  - `bounda personal-data inventory --law lgpd` and `bounda personal-data export --law lgpd` print them for that law alone.
- 6c934fe: **Editing how you keep personal data destroys nothing until you accept it.** A shorter retention, an erasure exemption dropped or a field moved to a category kept for less applied at once to everyone, so a typo in `bounda.personal-data.ts` destroyed data for good at the next pass of the worker. Now each database keeps the declaration it accepted. While the code declares something else, data goes only when both let it: in the retention, in a `forget`, and in what a restore forgets again.
  
  ```bash
  bounda personal-data changes          # what waits, and how many persons' data accepting it destroys
  bounda personal-data changes --apply  # accept it
  ```
  
  **If you relied on a shorter retention applying as it was deployed, run the second one after the deploy**, once the new code runs on every instance. What keeps data for as long or longer needs nothing.
  
  - `app.personalDataChanges()`, `app.previewPersonalDataChanges()` and `app.acceptPersonalDataChanges()` do the same from code, on every client, a Worker's included. The preview also counts whom each recipient would be told of, and who is restricted, whose data goes once the restriction is lifted. Each database accepts on its own: `--tenant` and `--all-tenants` go through tenants, which `listTenants` lists for code of your own.
  - `runtime.personalData.retention` waits like the retention of a category. `bounda status` shows what waits, and the access log records who accepted it.
  - `forgetTenant` refuses while a category that left `legal-obligation` waits, as it does before the change, unless `despiteLegalObligations` says otherwise.
  - The `keptUntil` and `restrictedUntil` of an export say when the runtime forgets the data, under both declarations.
  
  **Moving a field to another category no longer loses what the law keeps.** After such a deploy, a value stays sealed in the old category until the worker gets to it. Forgetting the old category meanwhile destroyed it, though the new one keeps it; and what an earlier forgetting had kept was lost by the move itself. Now:
  
  - A value goes by the category its field is in, whether or not the worker got to it, also when an upcast renamed the field in the same deploy, and in scheduled commands and dead letters too.
  - What a forgetting had kept stays kept, and what was in force stays in force.
  - A value already past its retention in the old category ends there, instead of starting the new one's.
  - `redact` refuses, with a `ValidationError` that names the move, a field of an older event that would take along one whose move waits. Accept the move, or redact both.
  - The worker no longer writes the same dead letter again without end, when it holds a value of a person forgotten before its field was marked and the field has moved since.
  
  An adapter of your own gives `Storage` and its transactions an `acceptedDeclaration` store, which `acceptedDeclarationStoreContract` checks, and its `personalKeys` a `keep`, which stores a key as one a forgetting already kept. See [changing the declaration](https://docs.bounda.dev/personal-data/changing-the-declaration/).
- 27db942: **Whoever writes an adapter, or calls Bounda's functions on a configuration, says which privacy laws judge where its data is kept.** Those laws, and no longer the GDPR alone, say whether keeping a store somewhere is a transfer and what it rests on. An app that only declares its stores changes nothing.
  
  - **Breaking:** `checkPlacement`, in `@bounda-dev/core/adapter`, takes `laws`, required: the names of the laws the app is under. Add `laws: ["gdpr"]` to keep what it refused. An empty list is refused.
  - **Breaking:** an adapter definition's `check` is handed those names as its second argument, `check(config, laws)`: one that calls `checkPlacement` passes them on.
  - `AppDataLocationOptions`, in `@bounda-dev/core/adapter`, is `DataLocationOptions` for the laws of the project. An adapter of your own takes it to serve an app under several laws; under the GDPR alone, one typed with `DataLocationOptions` compiles as before.
  - `migrateTables`, `withEncryptedFiles`, `rewrapTenantKeys`, `listTenantsUnderPreviousMaster`, `listTenantsWithKeyCopies`, `listForgetLedgerTenants`, `inspectTenantKeys`, `listTenants` and `removeStaleTenantKeys` take `laws`, optional, and judge under the GDPR alone without it. `withEncryptedFiles` also takes the project's `registry`, as `removeStaleTenantKeys` did, and both read the laws there.
  - `privacyLawsOf`, in `@bounda-dev/core`, gives those names from a registry; `loadPrivacyLaws`, in `@bounda-dev/core/node`, from the project's `bounda.personal-data.ts`.
  - On Cloudflare, `boundaNamespace`, `tenantStub` and `createWorker` take `laws`, optional. `createWorker`, and `createBounda` from `@bounda-dev/react-router/cloudflare`, read them from their `registry` when they are given one.
  - A `bounda.personal-data.ts` without a valid `laws` stops every command that reads it: `bounda migrate`, `bounda rekey`, `bounda restore`, `bounda forgotten`, and those of `bounda tenant-key` and `bounda forget-ledger`.
- 7b231e3: **Each implementation of a port says who receives the personal data the port sends.** A port declared its recipient itself, so an app with an in-memory mailer and two providers named the same one whichever it ran: the record of processing and the export said Mailchimp while the data went to Brevo, or nowhere. The port now says what it sends and each implementation who receives it, or `null` when nothing leaves the app through it. Choosing another implementation in `bounda.config.ts` changes the recipient with it.
  
  What to change in an app, for each port that exports `recipient`:
  
  1. In the port's module, `recipient` becomes `export const sendsPersonalData = { categories: [...] } satisfies Port.SendsPersonalData`, with `formerly` if it had one. The six handlers stay as they are.
  2. In every file of `infrastructure/<port>/`, add `export const recipient = { name, kind, country, safeguard } satisfies Port.Recipient`, with `import type { Port } from "../../+types/<port>"`, or `export const recipient = null`.
  3. Run `bounda generate`, which names each file that lacks one.
  4. In tests, a double is nobody's recipient: `standInFor("mailchimp", double)`, from `@bounda-dev/core/testing`, makes it stand in for an implementation where a test checks what was disclosed.
  
  **After a change of provider, the earlier one is still told.** Once an app moved from Mailchimp to Brevo, a forgetting, a restriction or a redaction was told through Brevo alone. Now each event names every implementation the person's data went through, and the port's handler receives that one, built the first time a notice needs it. Keep an implementation's file, and the credentials its `create` reads, until `bounda status` shows no person's data went through it and no failed notice; without the file, what its recipient should be told of waits as a dead letter.
  
  - `recipientsOf`, the exports, the forget ledger's entries, the counts of forgotten persons and the `recipients` of the runtime's events gain `implementation`, the name of its file. What went through an earlier one stays listed as its own.
  - An implementation's file can be renamed: `recipient.formerly: ["mailchimp"]` lists the names it had, as `sendsPersonalData.formerly` lists the port's.
  - Only the recipient of the implementation chosen when a port is first declared is presumed to hold what the store held before. One chosen later is told of what it is sent.
  - The record of processing lists the recipient of every implementation, with `implementation` and `chosen`, and `bounda personal-data inventory` prints those the configuration does not choose apart.
  - `app.status().recipients`, `bounda status`, `bounda recipients` and the preview of `bounda personal-data changes` list one entry per implementation, with who receives what it sends under `declared.recipient`, `null` for nobody, and `declared.chosen`.
  - The access log's `disclosure` and `recipientNotice`, a dead letter of kind `recipient`, its `--handler` and the `bounda.recipient` span name the implementation too: `customer.mailer.mailchimp`.
  - A test gives a port doubles for several implementations as a list, the first the one the app sends through: `mailer: [standInFor("brevo", brevo), standInFor("mailchimp", mailchimp)]`. A test app never builds one it was not given: telling it is a dead letter that says which `standInFor` to pass.
  - The export is in version 4, the tenant's export in version 12, which is the one `readTenantExport` reads, and the record in version 4.
  
  In a database you keep, the tables of recipients, of disclosures and of counts of forgotten persons start again empty, since what they held cannot say which implementation it went through, and so go the forget ledger's entries of disclosures written before; a ledger of your own removes them itself. The first start then tells the recipient of the implementation it chooses again, `presumed` and under a new `idempotencyKey`, of every forgetting, restriction, lift and redaction the store holds, those it was told of before included: make that start with the implementation that received the data chosen. A custom `Storage` implements `RecipientStore` by port and implementation, and a tenant key store keeps the new shape of `pendingRecipients`.
- d3d557b: **A transfer out of the European Economic Area is declared as the GDPR tells them apart: by country when an adequacy decision covers it whole, and by the decision's own name when it covers some recipients alone.** An app had to write `safeguard: "adequacy"` for Switzerland, where the decision leaves nothing to state, and could write it for Japan and the Republic of Korea, whose decisions leave recipients out. Now `country`, or a store's `location`, says which safeguard is taken, and the types and the start refuse any other, saying what to write.
  
  What to change in an app, in each `recipient` and each store, `masterKey`, `defineKeyWrapper`, `defineTenantKeyStore`, `defineForgetLedger` or keeper that declares a `safeguard`:
  
  1. In Andorra, Argentina, Brazil, the Faroe Islands, Guernsey, Israel, the Isle of Man, Jersey, New Zealand, Switzerland, the United Kingdom or Uruguay, remove `safeguard`, whichever it is. The transfer is still in the record of processing and the exports, as `adequacy`.
  2. In the United States, `safeguard: "adequacy"` with `adequacyScope: "data-privacy-framework"` becomes `safeguard: "data-privacy-framework"`.
  3. In Canada, `safeguard: "adequacy"` with `adequacyScope: "pipeda"` becomes `safeguard: "pipeda"`.
  4. In Japan, `safeguard: "adequacy"` becomes `safeguard: "appi"` once you verified that the recipient is a business operator subject to the APPI and that its purposes are none of those article 1(2) of Implementing Decision (EU) 2019/419 leaves out; otherwise, a safeguard of articles 46 to 49.
  5. In the Republic of Korea, `safeguard: "adequacy"` becomes `safeguard: "pipa"` once you verified the same of article 1(2) of Implementing Decision (EU) 2022/254; otherwise, a safeguard of articles 46 to 49.
  6. On a store in the European Economic Area under a `storage` outside it, remove `safeguard`: it is no transfer out of the area, and the record and the exports no longer list one.
  
  Standard contractual clauses and the other safeguards of articles 46 to 49 stay as they are in the United States, Canada, Japan, the Republic of Korea and every country without a decision.
  
  - `ADEQUATE_COUNTRIES` holds the countries a decision covers whole, and `PARTIAL_ADEQUACY` the other four, each with the `safeguard` that names it in place of `scope`. `TransferSafeguard` and `StoreSafeguard` gain `data-privacy-framework`, `pipeda`, `appi` and `pipa`, and lose `adequacy`, which only a recorded transfer has.
  - The types `AdequacyScope` and `AdequacyScopeOf` are gone; `PartialSafeguard` and `PartialAdequacyDecision` are new. `AdequateLocation` is every location that takes no safeguard, and no longer those of the four countries.
  - The `partialAdequacy` of a transfer has no `scope`: its `safeguard` says it.
  - The reference says what each partial decision leaves out, with its article or recital, and what the decisions for the Faroe Islands, Brazil and Israel do not cover.
- 1f289b5: **An app can name `"uk-gdpr"` among its laws, alone or beside `"gdpr"`.** `laws: ["gdpr", "uk-gdpr"]` in `bounda.personal-data.ts` has every category, automated decision, recipient and store judged by the UK GDPR and the Data Protection Act 2018 too, and the exports, `recipientsOf`, `status()` and the record of processing tell under `laws["uk-gdpr"]` what it says. No lawyer has reviewed how Bounda reads it. An app that does not name it changes nothing.
  
  - A `basis` can be one of the five recognised legitimate interests, such as `recognised-crime`. `special` takes each condition of Part 2 of Schedule 1, such as `insurance`, in place of `substantial-public-interest`, and refuses one its paragraph keeps for other data. `criminal` takes `official-authority` or a condition of that schedule.
  - Criminal data on `legal-claims` outlive a forgetting for their retention, restricted, as special data on it do.
  - The record and the exports say which paragraph of Schedule 1 a category rests on, and whether it asks for an appropriate policy document.
  - An automated decision gives a `ground` for it only when it decides on special categories of data.
  - Transfers are measured from the United Kingdom, with its own adequate countries and safeguards: `idta`, `addendum`, `uk-us-data-bridge`.
  - An export has two rights to complain, `complaint-to-controller` and `complaint`.
  - `bounda personal-data inventory --law uk-gdpr` and `bounda personal-data export --law uk-gdpr` print them for that law alone.
- 8233084: **An app under two privacy laws or more says what differs between them, and Bounda keeps to all of them at once.** Name them in `laws`, as `["gdpr", "lgpd"]`. An app under one law writes each value alone, and needs none of this.
  
  ```ts
  invoices: {
    basis: { gdpr: "legal-obligation", otherwise: "contract" },
    retention: "6y",
    purposes: ["Keep the invoices tax law requires"],
    holds: ["identifiers", "purchases"],
    sources: ["data-subject"],
  },
  ```
  
  - **A value alone, or one per law.** A category's `basis`, `special`, `criminal` and `erasureExemption`, a decision's `ground`, and the `kind` and `safeguard` of a recipient or a store can be given under each law's name, with `otherwise` for those not named. What rests on a rule or a contract of one law, such as `legal-obligation`, an exemption or a safeguard, is always given under its name. The types and the start refuse the rest, and say what to write.
  - **Forgetting.** What one law requires kept is kept. Anything else outlives a forgetting only when every law lets it. A category one law requires kept while another has it end is refused: declare two.
  - **Adding a law** can end what the app kept past a forgetting. That waits until you accept it, as any change that destroys data.
  - **Exports.** `exportPersonalData`, `streamPersonalData`, `personalDataExportResponse` and `expectRestricted` take `laws`, required under two laws or more: `app.exportPersonalData(id, { laws: ["lgpd"] })`. The document says nothing of a law not asked. So does `bounda personal-data export --law lgpd`.
  - **On the command line,** `bounda personal-data inventory` prints one whole record per law, and `bounda status` and `bounda recipients` say what each law says of a recipient. `--law` picks some.
  - **Where a store is kept** is judged under every law of the app, and a refusal names the law: `readModels.search, under gdpr, keeps its data in "us" without a safeguard`.
  
  See [the laws the app is under](https://docs.bounda.dev/personal-data/categories/#the-laws-the-app-is-under).

### Patch Changes

- Updated dependencies [925847e]
- Updated dependencies [ec02d53]
- Updated dependencies [fe9f5fb]
- Updated dependencies [8d7f732]
- Updated dependencies [62eaab0]
- Updated dependencies [154cf60]
- Updated dependencies [6d1cbc6]
- Updated dependencies [1ebe4d4]
- Updated dependencies [87e59e4]
- Updated dependencies [8101b5a]
- Updated dependencies [9e16196]
- Updated dependencies [d0c103e]
- Updated dependencies [f7cdd5e]
- Updated dependencies [e05f01c]
- Updated dependencies [b26bd92]
- Updated dependencies [6c934fe]
- Updated dependencies [27db942]
- Updated dependencies [7b231e3]
- Updated dependencies [ee0391c]
- Updated dependencies [e4a2700]
- Updated dependencies [7e4157a]
- Updated dependencies [ea0222b]
- Updated dependencies [5d4513a]
- Updated dependencies [d3d557b]
- Updated dependencies [1f289b5]
- Updated dependencies [8233084]
  - @bounda-dev/core@0.8.0

## 0.7.0

### Patch Changes

- Updated dependencies [d64f990]
- Updated dependencies [ebf175e]
- Updated dependencies [4787c0b]
- Updated dependencies [5de0436]
- Updated dependencies [0b3fd5f]
- Updated dependencies [62dcf39]
- Updated dependencies [86be267]
- Updated dependencies [b9dab19]
- Updated dependencies [63cd365]
- Updated dependencies [39a1cb3]
- Updated dependencies [2561663]
- Updated dependencies [8ef4f85]
- Updated dependencies [bf8ee04]
- Updated dependencies [fc00851]
- Updated dependencies [540f7ce]
- Updated dependencies [ec4e78a]
- Updated dependencies [be343b1]
- Updated dependencies [aa32b27]
- Updated dependencies [32b015b]
- Updated dependencies [d7edb58]
- Updated dependencies [df6d95d]
- Updated dependencies [bb7c36c]
- Updated dependencies [b981e09]
  - @bounda-dev/core@0.7.0

## 0.6.1

### Patch Changes

- @bounda-dev/core@0.6.1

## 0.6.0

### Minor Changes

- db9e13f: A command keeps its history in `commands/<command>.upcast.ts`, next to it: `upcasts`, the functions that bring a payload stored at an earlier schema version, by a scheduled command or a scheduled dead letter, to the payload as the command's caller gives it now, oldest version first; `formerly`, the names it was stored under, oldest first; or both. An upcaster takes the payload and a `CommandUpcastContext`: the type the command was stored under, its aggregate id and when it was scheduled. `bounda generate` reads the module, types every command's `Command.Upcasts`, and `Command.UpcastsCheck` checks the chain link by link; it refuses `merged` and `retired`, which commands do not have, `export *`, a module that exports neither, a `formerly` it cannot read as a literal and a module without its command. A `formerly` that is not a non-empty array of command types, or names one twice, a command of the app or a name another command's `formerly` lists, is refused by `bounda generate` and at start with `ConfigurationError`, in the same words. The store records each command's names, with the identity they share, in `bounda_lineage_names` under the kind `command`, as it does an event's, and a start refuses code that gives a recorded name to another command, saying what to do; a command the code no longer declares does not keep the app from starting. A scheduled command keeps the schema version its payload was written in, part of the command when it is scheduled again, and a scheduled dead letter keeps it with when its command was scheduled: a storage migration adds them, version 1 for a command stored before, none for a letter filed before. `ScheduledCommand` gains `schemaVersion`, `ScheduleArgs` an optional `schemaVersion`, and `NewDeadLetter` and `StoredDeadLetter` an optional `schemaVersion` and `scheduledAt`, which an adapter of your own stores as the scheduler and dead letter store contracts check. **Breaking:** an adapter of your own returns `schemaVersion` on every `ScheduledCommand`, and code from before a command's rename no longer starts once an instance of the new code has started: roll forward.
  
  The scheduler, and `deadLetters.retry` of a scheduled command's letter, run a command stored under a former name or at an earlier schema version as the command it became: its payload goes through the upcasts from the version it was stored in, each told the name it was stored under, its aggregate id and when it was scheduled (when it was dead-lettered, for a letter filed before Bounda kept that), and the current schema validates the result: a payload it refuses ends in a dead letter with `VALIDATION_FAILED`, as before. During a rolling deploy, a command newer code scheduled, at a schema version past this code's, under a name the store records for one of this code's commands, or under a name recorded since this instance started, rejects with the new `CommandAheadError` (`SCHEMA_AHEAD`, with `command`, `schemaVersion` and `known`): the scheduler leaves it waiting, with no attempt counted and no dead letter, `deadLetters.retry` rejects and leaves the letter `failed`, a person's or a tenant's export fails whole, and a host answers 503. A command no code declares any longer still ends in a dead letter with `NOT_FOUND`. A renamed command keeps the identity of its lineage: a key's remembered answer is returned under the new name, a rename alone is not a change of what the app marks personal, and a reaction retried across it gives its commands the same ids, so a handler's `idempotencyKey` and a delayed command's place in the scheduler stay the same; nothing changes for a command never renamed. Dead letters, `ScheduledCommandFailed` and the commands `PersonalDataForgotten` and `PersonalDataRedacted` name are handed out under the command's current name, a letter with its payload as stored and its `schemaVersion`, and `deadLetters.list` and `count`, as `bounda dead-letters list --handler`, take for a command's name the letters filed under any of its names. A `CommandAheadError` thrown inside a Durable Object reaches the Worker as itself.
  
  What reads personal data judges a scheduled command or its letter stored under a former name or at an earlier schema version in the shape its command takes now: its upcasts bring the payload there, the current marks name its personal fields, and a field a sealed value feeds keeps that value's person and category, a field the values of several persons feed counting as each one's. A person's export and a tenant's give the command under its current name and in its current shape, each sealed field in the category its envelope names; a redaction cancels a command, and removes a letter, that holds a redacted value in a field so judged; where the upcasts throw, or cannot tell which fields a sealed value feeds, every field is taken as personal. The backfill writes a command or a letter stored at an earlier version of a marked command in its current shape, sealed, at the current version, once no instance on other marks runs, keeping each value sealed under the person it was sealed for and an envelope the upcasts pass along unopened; one whose upcasts throw stays as stored, with a warning, and ends in a dead letter when it runs; one with a field the values of several persons feed stays as stored, with a warning, since no one person's key may seal it, and runs as stored. A new upcast of a marked command starts a new backfill walk, as an event's does. `Scheduler.reseal` takes an optional `schemaVersion`, `{ from, to }`, which an adapter of your own writes only while the entry still holds `from`, and `DeadLetterStore.reseal` an optional `schemaVersion`, which it writes when given and keeps otherwise, as the scheduler and dead letter store contracts check.
- 6e7e0e2: `bounda generate` reads `formerly`, `merged` and `on` as literals declared alone in a top-level `const` statement of the module, `export const on = […]` or a `const` an export list names, in parentheses or after a type assertion such as `<const>` too, by a scanner that skips strings, comments, templates and regular expressions, ends a statement where TypeScript does, without semicolons too, and reads in time linear in the module's length, and refuses a declaration of one of them whose value is not such a literal, saying what it reads: a destructuring, a later declarator, a `let`, a `declare`d `const`, which exports nothing at run time, a local imported as a value, a re-export from another module, or an expression after `as` or `satisfies`; a type-only import or namespace of the name binds nothing, and nor does a destructuring that holds it as a key or in a default beside its declaration. What the module does with the literal after declaring it is not read, since the start holds the module to what the generator read, as below. `export * as helpers` exports `helpers` alone and is no longer read as hiding them. It takes an `<event>.upcast.ts` that exports `formerly` or `merged` without `upcasts`, next to an event or a retired one, lists a retired event's in the registry, and writes `UpcastsCheck` only for a module that exports `upcasts`. It holds `formerly` and `merged` to the rules the start holds them to, in the same words, and refuses one that is not written as an array of string literals, an upcast module that exports none of `upcasts`, `formerly` and `merged`, and an upcast module, a policy or a projection that re-exports with `export *`, which hides what it reads. A policy, a projection or a process handler named after a name in `merged` is refused, in the start's words, unless a policy or a projection exports `on`, and so is an `on` that names one: naming the type it was merged into instead would react to its every event, so the refusal says to fold the reaction into the one to that type when there is one, a process handler into the process's handler of it, or to make it tell the events apart by their payload and then name the type, which a process handler does by taking its name, never just to name it. A policy, a projection or a process handler named after a former name is typed with the event it became, and a process handler, a policy or a projection named after a former name of a retired event is refused, as is a second handler of one process for one event under another of its names. The handler of a policy or a projection that exports `on` is typed with each event `on` names, a union told apart by `type`, and the generated `<ReadModel>Forgetting` check goes by what each projection is handed: the events its `on` names, and for `bounda`, a projection handed `PersonalDataForgotten` by its `on` handles forgetting, while `personal-data-forgotten.ts` whose `on` leaves it out does not. `.bounda/types.ts` declares `ForgettingReadModel`, the read models one of whose projections is handed `PersonalDataForgotten` by the values of `on` the generator read, and `.bounda/register.d.ts` registers it as `forgettingReadModels`, so `defineConfig` asks for a forget ledger when the start does, for an `on` written without `as const` too. Two projections of one read model, or two policies of one aggregate differing only in the event their names end with, named after two names of one event and exporting no `on`, are refused, as two handlers of one process already are. **Breaking:** an `on` that is not written as a string literal or an array of them is refused, and so is one that names no event, an event more than once, or an event its aggregate, or the runtime for `bounda`, does not have, has retired, or had under that name before, saying the current one; a projection that exports `on` was typed by its file name, and a policy that exports `on` with every event of its aggregate, and both are now typed with what `on` names. `.bounda/registry.ts` records what the generator read of each `on`, `formerly` and `merged` beside the module, as `literals` on every aggregate and read model, `{}` where there is nothing to record, and the app refuses to start, with `ConfigurationError`, while a module exports anything else, saying `exports on = [...] but bounda generate read [...]: run bounda generate again if the module changed since it ran; otherwise declare on alone, as a literal of what the module exports, and change it nowhere`: a module changed since the generator ran, or that changes what it declares, no longer runs as nothing typed it. Once the start has compared them, the app builds its policies, projections and lineage, rebuilds included, from a frozen copy of what it compared, whatever the modules hold later. **Breaking:** every start, `boot()`, `createApp`, `createTestApp`, `rebuildReadModel`, the commands of the CLI, the React Router hosts and `createBoundaObject`, refuses a registry an older `bounda generate` wrote, without `literals` on every aggregate and read model, saying `.bounda/ was written by an older bounda generate: run bounda generate`; `checkGeneratedRegistry` from `@bounda-dev/core` is that check. A registry built by hand gives each aggregate and read model `literals: {}`, which the `Registry` type requires. The `bounda()` Vite plugin has Vite read the modules under `app/domain` and `app/read` and the registry as the last regeneration read and wrote them, and regenerates before Vite reloads a changed module, so `vite dev` never starts the app on an edit to `on`, `formerly` or `merged` the registry does not hold yet, even one saved while the generator runs; while a layout breaks a convention, the dev server keeps the modules and the registry of the last regeneration that succeeded; beside `node --watch`, the start such an edit refuses before `bounda generate --watch` catches up is followed by one that succeeds, with nothing to do.
- 8317557: A tenant's keeper wakes the tenant's Durable Object once the oldest entry of its forget ledger is as old as `forgetLedgerCarryAge` gives for the app's `keepFor` and `reconcileEvery`, which `durableObjectForgetLedger` now tells the keeper together, and again while one is, each half of what `keepFor` leaves past that age, through the binding `cloudflare()` names, so an object asleep that long still copies an entry its reconciliation leaves to apply later before the keeper's alarm removes it. The next wake is reckoned under the `keepFor` the keeper is told last, so lowering it never lets the alarm remove an entry before the object is woken for it. A wake that fails, or a Worker without that binding, is logged through the keeper's `logger` and tried again within the hour.
- 84d5258: The store keeps a catalogue of the personal-data categories a key was ever given in, `bounda_personal_categories`, which `personalKeys.add` records in its own transaction and a storage migration fills from the keys already there; `PersonalKeyStore` gains `recordedCategories()`, which an adapter of your own implements, and inspection lists it as the `personalCategories` store. An app reads it at start, so a category newer code adds while a deploy rolls is never forgotten by an instance of the older code, which cannot tell whether that code keeps it: a forget of a person as a whole, and `forgetTenant` whatever `despiteLegalObligations` says, fail with the new transient `CategoryAheadError` (`SCHEMA_AHEAD`, naming the category), forgetting nothing, which `@bounda-dev/react-router` and `@bounda-dev/cloudflare` answer with 503; a reaction's `forget` tries again every `dispatcher.backoff.baseDelay` and the retention holds the person to try again later, neither spending an attempt; the retention keeps what a forgetting kept in that category. The forget ledger's reconciliation waits to forget such a category again, a forget of other categories goes ahead, and a category the store held at start that the app no longer declares is forgotten as before. A `CategoryAheadError` thrown inside a Durable Object reaches the Worker as itself. Roll forward: once the newer code runs on every instance, the forget goes through.
- fe2864c: A redaction its transaction refuses, an event the store no longer holds or a field it can no longer reach between the check and the commit, is never applied later: its intention was in the forget ledger already, and a reconciliation, on this instance or another, applied what it reached after `redact` had told the refusal. The refusing transaction now commits the refusal in the database in place of the redaction, and transactions run one at a time, so no reconciliation applies the intention after it while the database stands; one that applied it first makes `redact` answer with what it applied, not a refusal. The periodic round after the prune removes that refusal once no ledger the database reads, in force or former, holds the intention. The refusal then withdraws the intention in the ledger before it is told, with an entry that redacts no event, a millisecond after the intention's time, under its id followed by `:refused`: the reconciliation, `applyAgain`, `bounda forget-ledger prune` and `bounda forget-ledger stranded` apply nothing of a withdrawn intention, after a restore either, in a database without Bounda's tables too, and neither the prune nor a ledger that expires each entry on its own by its time lets the withdrawal go before the intention: a ledger of your own without `prune` must never expire an entry before one of an earlier `forgottenAt`. `applyAgain` (`bounda forget-ledger apply`, which now reads a withdrawal's line) also applies nothing of an intention whose withdrawal its list or a store the configuration names before its ledger holds. Since an entry of no event under such an id is a withdrawal and nothing else, the app refuses with `ConfigurationError` an id that the `ids` given to `createApp` ends with `:refused`. When the ledger took the intention but does not take its withdrawal, offered a few times a short and growing wait apart, `redact` throws `ForgetLedgerUnavailableError` with a message of its own and `refusal`, a new property, set to why it was refused (`null` on its other variants), which a Durable Object carries back to its caller: the redaction stays refused while the database stands, a reconciliation after a restore from a backup taken before it may apply it, and calling `redact` again does not withdraw it. Its constructor takes `"refusal"` and that reason.
- 84d5258: The store keeps a catalogue of the kinds of event it holds, `bounda_event_types` (aggregate type, type and schema version), which every append records in its own transaction and a storage migration fills from the events already there. An app checks it at start and refuses, with a `ConfigurationError` naming each, a store holding an event newer code wrote: a schema version past the one its module reads, or an event of the runtime's own a newer Bounda wrote. An event newer code writes while the app runs is refused by every read with the new transient `SchemaAheadError` (`SCHEMA_AHEAD`), naming the event and the version this code reads, and never read in a shape it was not written in: a command on its stream fails with it, which `@bounda-dev/react-router` and `@bounda-dev/cloudflare` answer with 503; a policy, process, recipient notice or scheduled command tries again every `dispatcher.backoff.baseDelay`, spending none of its attempts, and is never dead-lettered, whatever its retry says; each subscriber stops right before the event on its own, its lag naming it; a rebuild pauses, to go on once that code runs; `app.exportPersonalData`, a redaction, a restriction and `bounda forgotten` refuse it. An event of a kind no module reads that the catalogue held at start is read as stored, as before; one no Bounda writer recorded fails with a `ConfigurationError`. `EventStore` gains `types()`, which an adapter of your own implements, as `InboxLedger` gains `release()`, which settles a claim as failed and takes back the attempt it counted; `EventStore.reseal` takes, for each event, `from`, what the caller read it as, writes the event only while it still holds that, and resolves to the positions it left, so the backfill of personal data written before its marks never writes back an event another instance wrote again while it read it, in a newer shape or sealed, and reads it again on its next pass; inspection lists the catalogue as the `eventTypes` store. `RUNTIME_SCHEMA_VERSION` and `SCHEDULED_COMMAND_FAILED_EVENT` are exported, and an event named `ScheduledCommandFailed` is refused by validation and by `bounda generate`, since the catalogue could not tell it from the runtime's. A `SchemaAheadError` thrown inside a Durable Object reaches the Worker as itself, with every field. Deploy a change to an event's schema by rolling forward: an instance running the older code waits for the newer one instead of misreading what it wrote.
- 6e7e0e2: A tenant's freezes and unfreezes hold across instances: in any interleaving of `freezeTenant` and `unfreezeTenant` on any number of instances, as `bounda freeze-tenant` beside an admin route or a call tried again on another node, and whatever stops or stalls between two of their steps, the database's fence is never raised while the forget ledger's is open. Before, a freeze whose drain rejected could lower the ledger's fence after another instance froze the database, and an unfreeze beside a freeze could end with the database frozen and the ledger open, both callers told they succeeded. Each now sets both fences by a compare-and-set, under a token of its own: a freeze raises the database's fence only over the one it read before it raised the ledger's, and a freeze or an unfreeze lowers the ledger's fence only from the one it read before it set the database's open, reading both again when another call changed one meanwhile. The tenant key record follows them: a freeze writes it frozen only while it stands as the freeze read it before the database's fence, and an unfreeze lifts it before it opens the database's fence and again after, going round again when a freeze froze the database in between, so an unfreeze beside a freeze no longer leaves the record frozen for the keeper to freeze the tenant again. A freeze that resolves leaves both frozen and the record frozen, and an unfreeze both open and the record lifted, unless a later call changed them; a call that stops between two steps leaves at most a freeze cut short, which the next one finishes, or the record behind the database's fence, which the next call, or the keeper of a freeze the record holds, settles. `unfreezeTenant` runs one at a time with `freezeTenant` on an instance, and the keeper of a freeze the tenant key record holds raises the ledger's fence before a database's it finds open.
  
  `TenantFenceStore.set` takes `{ expected }` (`TenantFenceSetOptions`): it sets the fence asked for only while the fence stands as expected, compared and set in one atomic step, and `TenantFence` carries the `token` the set that wrote it gave. Every adapter's database and forget ledger implement it, and `nextFence(current, asked, { expected })` says what such a set leaves; an adapter of your own adds it, and `tenantFenceContract` and `forgetLedgerContract` check it. The fence's tables, `<prefix>tenant_fence` and `<prefix>forget_ledger_fence`, take a nullable `token` column in the sixth version of the checkpoints' scope and the sixteenth of the forget ledger's (`tenantFenceTokenStatement`), and an open fence set under a token is a row too. A read model's fence follows the database's: each freeze, unfreeze or lowering sets it to the fence it gave the database, by the same compare-and-set, only while the database still holds that fence.

### Patch Changes

- c6de8bb: A Durable Object captures samples of its own store: `captureStoredSamples(stub, { perVersion })` from `@bounda-dev/cloudflare` resolves to the text of the file `bounda samples capture` writes, redacted the same way, for `checkStoredSamples`. Call it from a route of your own Worker behind your own authentication; `createWorker` serves no operator route. `bounda samples capture` on a Cloudflare project now says so instead of failing to load it.
- Updated dependencies [d8faacf]
- Updated dependencies [7a44a09]
- Updated dependencies [e75c592]
- Updated dependencies [b10951d]
- Updated dependencies [8317557]
- Updated dependencies [909b802]
- Updated dependencies [fe2864c]
- Updated dependencies [db9e13f]
- Updated dependencies [67c39f5]
- Updated dependencies [6e7e0e2]
- Updated dependencies [6e7e0e2]
- Updated dependencies [09986ae]
- Updated dependencies [6d38595]
- Updated dependencies [47d3caa]
- Updated dependencies [82fbb3d]
- Updated dependencies [4313cc8]
- Updated dependencies [3a35f24]
- Updated dependencies [56ce4a5]
- Updated dependencies [5ef6475]
- Updated dependencies [85215c4]
- Updated dependencies [84d5258]
- Updated dependencies [50d5538]
- Updated dependencies [1db5e7b]
- Updated dependencies [d9ef93a]
- Updated dependencies [02e925f]
- Updated dependencies [8317557]
- Updated dependencies [6e7e0e2]
- Updated dependencies [e3ca44d]
- Updated dependencies [e52ab8c]
- Updated dependencies [fe2864c]
- Updated dependencies [156f1e9]
- Updated dependencies [071adff]
- Updated dependencies [bfac588]
- Updated dependencies [4d60056]
- Updated dependencies [857f1f1]
- Updated dependencies [295ecdf]
- Updated dependencies [30ac470]
- Updated dependencies [2bb7316]
- Updated dependencies [4d2eb44]
- Updated dependencies [b58f525]
- Updated dependencies [8317557]
- Updated dependencies [02e925f]
- Updated dependencies [02e925f]
- Updated dependencies [3d6ccb1]
- Updated dependencies [07c383b]
- Updated dependencies [7767857]
- Updated dependencies [8317557]
- Updated dependencies [b71b8be]
- Updated dependencies [8528602]
- Updated dependencies [bad3231]
- Updated dependencies [84d5258]
- Updated dependencies [5f8f348]
- Updated dependencies [b1fd97d]
- Updated dependencies [55486d0]
- Updated dependencies [fe2864c]
- Updated dependencies [6e7e0e2]
- Updated dependencies [6e7e0e2]
- Updated dependencies [c17bc17]
- Updated dependencies [5bb559d]
- Updated dependencies [fe2864c]
- Updated dependencies [c0d2b2f]
- Updated dependencies [cc0678c]
- Updated dependencies [773ed05]
- Updated dependencies [8317557]
  - @bounda-dev/core@0.6.0

## 0.5.0

### Minor Changes

- 3df9cf9: `app/personal-data.ts` becomes `bounda.personal-data.ts` and `app/audit.ts` becomes `bounda.audit.ts`, both at the project root beside `bounda.config.ts`, so `app/` holds only your code. Their exports and checks do not change. They have no `+types` folder: `bounda generate` writes their contracts into `.bounda/types.ts` as the `PersonalData` (`Categories`, `AutomatedDecisions`) and `Audit` (`OnPersonalDataAccess`, `OnHostRejection`) namespaces, imported with `import type { PersonalData } from "./.bounda/types"`, so the audit module gets a generated contract too. The generator no longer reads either file under `app/`: move them to the root. `bounda generate --watch` and the `bounda()` Vite plugin regenerate when either root file is added, changed or removed, and `create-bounda` scaffolds `bounda.personal-data.ts` at the root, with `bounda.*.ts` in `tsconfig.json`.

### Patch Changes

- Updated dependencies [2f318f2]
- Updated dependencies [3df9cf9]
  - @bounda-dev/core@0.5.0

## 0.4.0

### Minor Changes

- 5174c9c: Record in the access log every erasure the runtime and an operator make: each prune of the forget ledger past `keepFor` (`pruneForgetLedger`: `pruneTenantForgetLedger` and `bounda forget-ledger prune`, now with `--actor`, the app's periodic reconciliation and the Cloudflare keeper's alarm), each pass of the retention of dead letters (`purgeDeadLetters`) and of subscriber failures (`purgeSubscriberFailures`) that removed any, `retireTenantKeys`, and the keys a reseal destroys (`reseal`). A tenant's forgetting is recorded once whatever process dies: the tenant key store keeps its record until the access log took it, and when the call that asked for it dies before recording it, the first instance that settles the forgetting once the call's claim ran out records it as that call's actor, `takenOver: true`. `ForgetLedger.prune` resolves to how many entries it removed; `pruneTenantForgetLedger` takes `logger`, `errorText` and `actor`, and resolves `entries`; `createBoundaKeeper` takes the app's `registry`; `forgetLedgerPruneLogOf` records the prunes of a store that prunes itself. The entries of a forget ledger that erases them on its own, as Workers KV does, are recorded as they are written, with when they go (`expireForgetLedger`), and so is what `bounda forget-ledger expire` (now with `--config`, `--registry` and `--actor`) and `expireKvForgetLedger` (now taking the app's `registry` and `env`) give each tenant's entries; `forgetLedgerExpiryLogOf` records it for a host of its own. The `registry` of `hostLogOf`, `removeStaleTenantKeys` and React Router's `createBounda` is typed `Registry`, so a generated registry without `app/audit.ts` is taken.
- 440b59c: Who did what, recorded on every event. `as(actor)` on every `BoundaClient`, the app, `createTestApp`'s app, the Durable Object through `connect` and the `bounda` context of React Router, answers the same client acting as that id: its commands carry it in `command.metadata.actor`, where the handler reads it, and every event they write carries it in `metadata.actor`, so the event store is an audit trail of who changed what. Reactions inherit it: the commands a policy or process dispatches from an event keep that event's actor, a scheduled command and a process deadline keep the one they were set with, and a dead letter's `retry` acts as whoever retries, or as the failed run without one; the retries `unrestrict` starts act as whoever lifted the restriction. `forget`, `restrict` and `unrestrict` record it on the events they append; forgetting after a retention names nobody. The actor is an id, never a name or an email: `as` takes a string of 1 to `MAX_ACTOR_LENGTH` (255) characters and throws `ValidationError` otherwise, and `checkActor` checks one ahead. Command spans carry it as `bounda.actor`. On Cloudflare every RPC method that acts takes the actor as its last argument, and `createWorker` takes `actorOf(request)` beside `tenantOf`. React Router binds the client from an optional `app/actor.ts` that exports `actor`, a function of the request (`ActorFunction`), and `createBounda` on Node and on Cloudflare takes the same function as `actor`; a client bound again with `as` keeps the request's idempotency key and reads its own writes.
- 348f3a9: Every adapter declares where it keeps its data (articles 30(1)(e) and 44 to 49). `sqlite()`, `postgresql()` and `memory()` take `location`, the jurisdiction their database keeps its data in, such as `"eu"` (`DataLocationOptions`, from `@bounda-dev/core/adapter`); `cloudflare({ jurisdiction })` declares its jurisdiction as its location, now written `"eu"` rather than `"jurisdiction eu"`, as `defineTenantKeyStore` and `defineForgetLedger` take it too, and `masterKey({ from, location })` and `defineKeyWrapper(create, { location })` declare where the master key is kept. The location `storage` declares is the app's: the app refuses to start, and `bounda personal-data inventory` to run, on a read model, tenant key store, forget ledger or key wrapper that declares another or none, whatever its adapter, since encryption protects data from a transfer only while its keys stay behind, so a read model on PostgreSQL or Turso is now held to a Cloudflare app's jurisdiction too; a location that is not a non-empty name is refused anywhere. The record of processing states the location of every holder and record, lists the master key (`master-key`) and the tenant key store (`tenant-keys`) as records of their own, and reports each store of personal data, and the key wrapper, that declares no location as a `no-location` finding, which makes the command exit `1`; the CLI prints a location as `postgresql, in eu`. Projects from `create-bounda` on Node declare `location: "eu"` on their storage, tenant key store and master key, and those on Cloudflare on their master key.
- 7e13ed5: No runtime record keeps the text of an application error in the clear, since the message of an error a handler throws may quote the personal data it read, which `forget` could then never reach. A dead letter now names the `person` its work is about, the one the event names for a policy or process letter and the one the payload names for a scheduled command, `null` for a deadline or work that names nobody, and keeps `errorMessage` and `errorStack` encrypted with that person's key, as a personal field is, in the clear only when `person` is `null`; a person forgotten while the work was failing is never given a key for it, so what the handler read of them stays unreadable; it names the error in the clear as `errorName` (its class) and `errorCode` (`BoundaError.code`, when it is one). `app.deadLetters` and `bounda dead-letters list` open the text, and read it as `null` once the person was forgotten: the letter stays, its name and code with it, and a process letter can still be retried, since `forget` keeps removing only the scheduled-command letters whose `persons` name the person. `ScheduledCommandFailed` and `ProcessFailed` carry `errorName` and `errorCode` instead of the error's text, and so does the last error the inbox and the scheduler keep of a claim. `DeadLetter`, the type `app.deadLetters` hands out, says `errorMessage: string | null`; the stores keep `StoredDeadLetter`, with the text as stored, in a table that gains `person` (indexed), `error_name` and `error_code`, and the storage contracts cover them.
- 84aee28: Durable Objects can be kept in a jurisdiction, such as the EU. `cloudflare({ jurisdiction: "eu" })`
  is the one place that names it: `createWorker`, React Router's Cloudflare hosts and the new
  `boundaNamespace({ config, env })` and `tenantStub({ config, env, tenant })` reach every tenant's
  object in it, and an object created in
  another jurisdiction, or in one when the configuration names none, refuses to start before it
  stores anything, so no tenant is split between two objects. A read model on `cloudflare()` names
  the same jurisdiction as `storage`. Where `workerd` runs locally, which has no jurisdictions, the
  setting is ignored.
  
  An adapter's definition can say where it keeps its data, `location`, and the record of processing
  states it for every holder and record: `cloudflare, jurisdiction eu`. It can also refuse a
  configuration it cannot serve, `check(config)`, which runs wherever a configuration is resolved,
  so the record of processing refuses what the app would refuse at start. `bounda personal-data
  inventory` now reads a Cloudflare project, whose modules import the Workers runtime, instead of
  failing to load it.
  
  Projects from `create-bounda` on Cloudflare keep their objects in the EU, and their tests reach
  them through `tenantStub`.
- bd58c11: React Router apps no longer log the text of what a request throws unless the rule of `runtime.telemetry.errorText` says so. `createBounda`, from `@bounda-dev/react-router` and from `@bounda-dev/react-router/cloudflare`, and `@bounda-dev/react-router/app` return a `handleError` to export from `app/entry.server.tsx`, which React Router calls for what a loader, an action or the render throws, and which the render's `onError` calls too: it logs the method and the error's class and `code`, and its message, its stack and the request's path only with `"include"`, where React Router's default logs every message and stack, in production too. On Node it follows the booted app's configuration, the dev server's `"include"` before the app has booted, and writes to the console as `boot()` does (`logger` and `errorText` options of `createBounda`); on Cloudflare it follows `BOUNDA_ERROR_TEXT` in the Worker's `env`, or else the configuration, and writes JSON lines (`logger` option). It skips a request the client aborted and unwraps what React Router throws itself. The `bounda()` Vite plugin warns when the dev server or the build starts if `app/entry.server.*` is missing or exports no `handleError`.
  
  The environment variable `BOUNDA_ERROR_TEXT` (`ERROR_TEXT_VARIABLE`), `"omit"` or `"include"`, overrides `runtime.telemetry.errorText`: `boot()` reads it once `.env` is loaded, the CLI reads it, below `--error-text`, and the Durable Object and the Worker of `@bounda-dev/cloudflare` read it from their `env`, so `.dev.vars` turns the text of errors on in development while a deployment keeps it out. `boot({ errorText })` and `bounda --error-text` still win; any other value fails with `ConfigurationError`. Every host resolves that one precedence, its own override, then `BOUNDA_ERROR_TEXT`, then the configuration, then its own default, then `"omit"`, through `resolveErrorText`, and `withErrorText` returns the configuration with it applied, for a host of your own. `bounda status` opens the text of the subscribers' failures under that resolved rule, `--error-text` or `BOUNDA_ERROR_TEXT=include` alike, through the call the access log records. `@bounda-dev/cloudflare` exports `workersLogger`, the logger its object and Worker default to.
  
  Projects from `create-bounda` with React Router get `app/entry.server.tsx`, React Router's default entry for their runtime wired to Bounda's `handleError`; projects on Cloudflare get `BOUNDA_ERROR_TEXT=include` in `.dev.vars`, and a note in `.dev.vars.example` that keeps it out of what Deploy to Cloudflare asks for.
- 904dab6: `expectForgotten(app, personId)` in `@bounda-dev/core/testing` checks that nothing a forgotten person had is left readable: every value the test app sealed under a key they no longer hold, and every value a read model kept for them in a `.personal()` field, is searched for in every table of the storage and of each read model, read as stored, in the forget ledger, in what the app logged and, with `recordTelemetry()`, in its spans. It rejects with `NotForgottenError`, naming the table, row and field of each value and what to do. `values`, `before` (an export taken before `forget`) and `places` add what to look for and where; given an adapter instead of the app, it searches that adapter's tables, a Durable Object's through the new `durableObjectAdapter` export of `@bounda-dev/cloudflare`.
  
  Breaking for an adapter of your own: `Adapter` gains `inspect()`, which reads every table under the adapter's prefix as stored, each named with the store it holds; `inspectionContract` from `@bounda-dev/core/adapter/testing` is the test it has to pass. Every Bounda adapter implements it.
  
  `create-bounda` projects mark the order's `customerId` with `person()` and take an optional `deliveryNote` marked `personal()`, clear it when the customer is forgotten, and test forgetting with `expectForgotten`; the Cloudflare projects check the Durable Object's own SQLite too.
- fa7f9b0: A person's export no longer hands them another person's data, as article 15(4) of the GDPR asks. The error text of a dead letter or a subscriber's last failure is now encrypted under everyone whose data the failed work read, not only the person its event or its process state names: those whose aggregates the commands a policy or process dispatched loaded, and those whose rows a projection read through its `table`. The letter names them in `readPersons`, as does the failure, so `listByPerson`, the export, a restriction, a redaction and the access log reach them, and forgetting any of them makes the text unreadable. A text or a remembered answer encrypted under someone besides the person comes out of their export as `null`, its record naming the field in `withheld` (`ExportedWithheld`: `field`, `reason: "rights-of-others"`, `article: "15(4)"`); `ExportedAnswer.idempotencyKey` and `outcome` are `null` then. `exportPersonalData(personId, { includeWithheld: true })`, and the same `PersonalDataExportOptions` on `streamPersonalData`, the Durable Object's RPC and `connect`, `personalDataExportResponse`'s `init` and `bounda personal-data export --include-withheld`, open those values, still marked, for the controller to weigh; the export's access record gains `withheld` and `includeWithheld`, and names the other persons whose data an opened value may quote. The record of processing lists the subscribers' last failures (`subscriber-failures`). Storage migration 11 adds `read_persons` to the dead letters and the subscriber failures on SQLite, libSQL, the Durable Object and PostgreSQL, indexed for `listByPerson`; the storage contracts cover it.
- e6c5c5a: The forget ledger's intention carries the categories a forgetting asks for, and the reconciliation commits again only those, never the person as a whole.
  
  - The intention names the keys in force its scope covers, every one for `forget(person)`, those of the categories named for `forget(person, { categories })`, and the key a category's retention ends; a forgetting finds a key given after it in that scope and takes a new intention, and one committed again keeps such a key.
  - `PersonalDataForgotten.fingerprints` names every key the forgetting covered, destroyed or retained.
  - A forgetting of a category's retention is committed again only while that category's retention would still end its keys, and destroys only those.
  - `bounda status` and `app.status().retention` give a line for each retention: the app's, which forgets persons as a whole, and each declared category's, with how many are past it and when the next comes due, and how many keys a forgetting kept that no legal obligation keeps any more (`RetentionStatus` becomes `{ categories, keptBeyond }`, each a `CategoryRetentionStatus`). It is `null` only when no schema marks personal data.
  - Breaking for adapters: `PersonalKeyStore` gains `countDue`, `countRetained` and `releaseDueHolds`; a restore clears the holds of the keys past their retention too. The storage migration that keys each category is now version 3, after the subscriber failures, and the ledger's categories column version 4, after its reason and keys.
  - The KV forget ledger keeps in the key's value the categories and keys of an entry too large for KV's metadata, and reads them, at once, for the entries it hands out alone; `planKvForgetLedgerExpiry` plans such a key with `value: null`, which `expireKvForgetLedger` and `bounda forget-ledger expire` read before writing it again, one at a time, leaving alone a key gone meanwhile.
  - `PersonalDataForgotten.whole` is `false`, and the category is not among `categories`, when a forgetting committed again keeps a key given to the person after it.
- a601eef: With a forget ledger, every forgetting is in the ledger before it commits. `forget`, `forgetAgain`, a policy's or process's `forget` and the retention write the forgetting's intention first, its event's id, time and reason set before the transaction, which appends the event with them; a reconciliation commits again, under the same id, time and reason, every forgetting the database does not hold whose person still holds a key it names, so an intention whose commit never happened, because the process stopped or the transaction failed, is applied at the next start, after a restore too. A `forget` that rejects after its intention was written still forgets the person then. A forgetting the retention made is committed again only while the retention would still forget the person. A reconciliation leaves an entry younger than `FORGET_LEDGER_GRACE_MS` to a later one, due once it is old enough, but for the one a restore found, which the copy cannot be committing.
  
  Ledger entries and `PersonalDataForgotten` name the keys a forgetting destroys by their fingerprint: `ForgetLedgerEntry` gains `reason` and `fingerprints`, the payload gains `fingerprints`, and a reconciliation leaves a key the entry does not name, given to the person after it. The reason `"restored"` is gone: a forgetting committed again keeps its own. The SQL ledger table gains `reason` and `fingerprints` in version 2 of its `forget-ledger` scope, and the KV ledger keeps them in each key's metadata; an entry written before reads as a request that names no keys.
  
  `forgetLedger.strict` now also means nothing is forgotten that the ledger has not recorded: a forgetting whose intention the ledger does not take fails with `ForgetLedgerUnavailableError` (`FORGET_LEDGER_UNAVAILABLE`) and forgets nobody, so trying again is safe. `forgetLedger.timeout` (`DEFAULT_FORGET_LEDGER_TIMEOUT_MS`, ten seconds) bounds each call to the ledger, given up with `ForgetLedgerTimeoutError` (`FORGET_LEDGER_TIMEOUT`), and how long a start that is not strict waits for the reconciliation; a strict start fails once a read runs past it. `parseDuration` is exported, and `isAdapter` from `@bounda-dev/core/adapter`.
  
  `bounda forgotten` reads the event store without starting the app, so a strict ledger that is down does not stop it, and prints each forgetting's reason and fingerprints; `bounda forget --from` commits each whole line again under its own id, time and reason. `bounda forget-ledger expire --binding <name> --keep-for <duration>` gives every key of a Workers KV ledger the expiration `keepFor` sets, those written before it was set included, through the project's wrangler; `expireKvForgetLedger` and `planKvForgetLedgerExpiry` from `@bounda-dev/cloudflare`, and its new `./forget-ledger` subpath, do the same in code.
  
  `sqlite()` closes its libSQL connection only once the statements and transactions it started have settled, so closing an app or a ledger under a call still running, as one given up for its timeout, no longer frees what libSQL's native code is using.
- 61eda1d: The forget ledger is harder to lose and to fall behind. `runtime.personalData.forgetLedger` is now an object: the ledger goes under `store`, with three options beside it (`ForgetLedgerConfig` and `ResolvedForgetLedgerConfig` in `@bounda-dev/core/config`).
  
  - Every transaction that forgets someone appends the forgetting to the ledger as soon as it commits, before `forget` resolves, whatever forgot them; the `forget-ledger` subscriber still copies every `PersonalDataForgotten` from the stream behind it, and the ledger keeps one entry per event. A forgetting is now lost only when the process stops between its commit and that append. A ledger that refuses it, or does not answer within ten seconds, is logged as a warning and the call resolves.
  - `reconcileEvery` (default five minutes, `DEFAULT_FORGET_LEDGER_RECONCILE_EVERY_MS`): the running app reads the ledger again that often, so a database restored while the app runs forgets again without a restart. One instance takes each round, kept in the `forget-ledger:last-run` row of `bounda_checkpoints`, which a restore takes back; a failure's hold makes every instance wait. `nextDueAt` leaves the round out, so a Durable Object never wakes for it alone.
  - `strict`: the app does not start until it has read the ledger through, waiting however long it takes; a ledger it cannot read fails the start with the new `ForgetLedgerUnreconciledError` (`FORGET_LEDGER_UNRECONCILED`), the ledger's error as its `cause`.
  - `keepFor`: entries older than it are pruned after each periodic round through the ledger's new optional `prune({ before })`, which the SQLite and PostgreSQL ledgers implement, and forgettings older than it are not appended. `kvForgetLedger` expires each key in KV instead, from the new `keepForMs` that `defineForgetLedger` and `Adapter.createForgetLedger` receive. `forgetLedgerContract` gains a case for `prune`, skipped by a ledger without it.
- a921e02: The forget ledger is required for every app that declares personal data, and it is always strict.
  
  - An app that marks a field `personal()` or `person()`, has a read model that projects `PersonalDataForgotten`, or declares a category in `app/personal-data.ts`, does not start without `runtime.personalData.forgetLedger`: `createApp`, and so `boot`, the CLI commands that start the app, the React Router host and a Durable Object, fail with a `ConfigurationError` that names what declares personal data. `formerForgetLedgers` alone is refused the same way. With the generated `.bounda/register.d.ts`, `defineConfig` makes it a type error too (`WithForgetLedger`, `AppDeclaresPersonalData`, `RegistryDeclaresPersonalData`). An app that declares none needs no ledger.
  - `memory()`, and SQLite in memory, bring a forget ledger of their own in memory (`Adapter.ephemeralForgetLedger`), as they bring their keys, and their types say so (`BringsForgetLedger`), so `defineConfig` asks them for none. `createTestApp` keeps one in memory for every app over one adapter, so tests configure none.
  - `runtime.personalData.forgetLedger.strict` is gone: a configuration that still names it fails with a `ConfigurationError` that says so. Every app with a ledger forgets, restricts, redacts and discloses nothing the ledger has not taken (`FORGET_LEDGER_UNAVAILABLE`), its start waits for the reconciliation however long it takes and fails when the ledger cannot be read (`FORGET_LEDGER_UNRECONCILED`), and a read that finds the database restored under it is refused until the ledger is reconciled with it (`RESTORE_UNRECONCILED`). `forgetLedger.timeout` now bounds each call to the ledger, never the start. The non-strict paths, which logged a forgetting the ledger did not take and committed it all the same, and reconciled behind a start that stopped waiting, are removed.
  - `app.restored()` settles the restore it counts, reconciled and projected, before it resolves, and so do the worker's passes and a `web` instance's watch once the ledger is reconciled with it, read through, and the read models have delivered what that committed: the reads after them are served.
  - A disclosure the ledger kept under a port's key from before a rename is recorded again under the key the port has now, so its recipient is not told twice.
  - The error messages of `ForgetLedgerUnavailableError`, `ForgetLedgerUnreconciledError` and `RestoreUnreconciledError` no longer name `strict`.
- 695fd86: Restoring a backup no longer brings back the people forgotten after it was taken, when the app keeps a forget ledger: a record of every forgetting outside the database, by person's id, event id and time only, a suppression list. `runtime.personalData.forgetLedger.store` takes an adapter pointed at another database, such as `sqlite({ path: "./ledger/forget-ledger.db" })` or `postgresql({ url })`, which creates a `bounda_forget_ledger` table there on first use (every `Adapter` gains `createForgetLedger`), `kvForgetLedger({ binding })` from `@bounda-dev/cloudflare` for a Workers KV namespace, or a ledger of your own through `defineForgetLedger` in `@bounda-dev/core/config` (`ForgetLedger` with `append`, `read` in the order of `byForgetLedgerOrder`, and optional `visibilityDelayMs` and `close`; `forgetLedgerContract` in `@bounda-dev/core/adapter/testing`). A dispatcher subscriber, `forget-ledger` (a new `SubscriberKind`), copies every `PersonalDataForgotten` to the ledger in batches, delivering a refused batch again. When the app starts, and on every cold start of a Durable Object, it reads the ledger past a cursor kept in the database and forgets again, with the new `reason: "restored"`, each person whose forgetting the database does not hold and who still holds a key, in one transaction, so instances starting together forget once; the read models catch up before the start resolves. An adapter pointing at the storage's own database fails the start with `ConfigurationError`, as does a KV ledger in a Durable Object reached through an id without a name. A ledger that cannot be read, or does not answer within ten seconds, does not fail the start: the app logs an error, the worker retries with a back-off, `nextDueAt` wakes a Durable Object for it, and `getLag()` reports `forgetLedger: { reconciled: false }` (`null` without a ledger). A KV ledger is read again a minute after the start, as KV lists new keys late. `app.forgetAgain(entries)` applies a list by hand, and the CLI gains `bounda forgotten --since <date|position>`, which prints the forgettings as JSON lines, and `bounda forget --from <file>`, which forgets them again, for an app without a ledger.
- ce25fcb: A forgotten tenant's forget ledger goes once nothing can need it (articles 5(1)(e) and 17). Once every recipient of the tenant's data is told, the instance that told them clears the tenant's entries and marks from the ledger, the ids of the persons it forgot, restricted, redacted and disclosed to, before it empties the database, and logs `tenant forgotten: its recipients are told, and its forget ledger cleared`; until then it prunes the ledger past `keepFor` as a running tenant's reconciliation does, and a ledger whose reads lag its writes, Workers KV's, is cleared once its `visibilityDelayMs` has passed since the forgetting, which a Durable Object wakes for. A forgotten tenant's app raises no mark in the ledger. Breaking: `ForgetLedger` requires `clear()`, which removes the entries and marks of the ledger's store, leaves other stores' as they were, and resolves `false` when it removed part only, to be called again; a ledger of your own from `defineForgetLedger` implements it, and `forgetLedgerContract` checks it. `createKvForgetLedger` lists every key of its object, then deletes a batch of them a call, within the operations one invocation may make; `read` on it now fills a page past an entry whose value is gone, so a short page means the ledger ends, which the reconciliation and the tenant export page by; the keeper answers `clearLedger(tenant)`, which removes the ledger's alarm with its entries and keeps how long it keeps them.
  
  `TenantForgotten` now tells the recipients of disclosures a restored copy of the database lost: before it is appended, the disclosures the forget ledger holds past what the database applied are recorded again, as a reconciliation would, so a copy restored before the forgetting, or a database not yet reconciled, tells everyone who received data of the tenant. Without a ledger, or with one that cannot be read then, a copy restored before the forgetting presumes every recipient the app declares holds the tenant's data, and tells each `presumed`, logging an error when the ledger failed. A pass of the forgotten app that finds the database restored under it runs the discharge again. `bounda personal-data inventory` says what the forget ledger holds, restrictions, redactions and disclosures included, and that it is kept no longer than until its tenant is forgotten and told.
  
  `app.status().forgottenTenant` (`ForgottenTenantStatus`, `null` while the tenant is not forgotten) says whether every recipient of a forgotten tenant was told, whether the forget ledger holds nothing of it any more (`null` without one), and whether the keys of its encrypted database files are destroyed: the point from which its database may be deleted, which `bounda status` prints as a `forgotten tenant` line. `expectTenantForgotten` now also checks, once every recipient was told, that the forget ledger holds no entry and no mark of the tenant.
- d6fcfcf: Move a tenant's only key record out of a former tenant key store instead of leaving it there. While the store in force holds no record of the tenant, an app's start reads the stores `formerTenantKeys` names and moves the whole record into the store in force before anything reads it, a forgetting before any other copy, else a copy holding every key the others hold; it refuses to start, rather than make a key anew, while a former store cannot be read or the copies hold different keys, and a tool that opens the database's encrypted files without the app refuses the same way. `removeStaleTenantKeys`, `bounda tenant-key remove-stale` and `removeKeyCopies` move such a record on the same terms before they remove the copy, each copy's record in the access log saying `moved`, and `RemovedStaleTenantKeys.removed` entries and `RefusedStaleTenantKey` carry `moved`. `createWorker`'s `scheduled` now calls `removeKeyCopies` on the objects of those tenants too, logging how many it reached as `only`. `bounda tenant-key status` exits with `2` while a tenant's only record is in a store its configuration does not name, and takes `--json`. A copy holding a tenant's forgetting while the store in force holds a live record of it, the tenant made anew, is judged `anew`: neither removed as a copy of the same key nor moved over the live record, named by `status` with exit `2`, and removed only with `despiteForgetting` (`bounda tenant-key remove-stale --despite-forgetting`), its access-log record saying so. `BoundaApp.removeKeyCopies` and the Durable Object's `removeKeyCopies` take `{ despiteForgetting }` for the same, the way to it from a store only the tenant's own writer writes, as KV is. `RefusedStaleTenantKey` carries `named`, what the store in force held against the copy left, which the Worker logs for each tenant whose copies stay.
- ab31398: Read every tenant key store once by what it is, reach the stores a tenant's key was kept in before, have the tenant's own app remove the copies there, on Cloudflare too, and remove a copy holding versions retired since without `--despite-lost-keys`.
  
  - `TenantKeyStore` gains `storeId`, as `ForgetLedger` has it: stores with one `storeId` are one store, whichever configuration builds them. The SQL stores give one from their adapter's kind and options, an in-memory libSQL database one of its own, memory its store, a KV store its binding and prefix, a keeper its binding and jurisdiction, and the KV and keeper forget ledgers one for every tenant's. `rewrapTenantKeys`, `inspectTenantKeys`, `removeStaleTenantKeys` and the commands over them read each store once by it, so a store a configuration defines anew for every tenant is listed once and counted once in `bounda tenant-key status`, and a copy in it is no copy. A store of your own defined anew for every tenant should give one.
  - `runtime.personalData.formerTenantKeys` names the tenant key stores a tenant's key was kept in before `tenantKeys`. Nothing else names them, since a record holds the key, not where it was kept: the app never opens one when it starts, every walk across the stores reads each, and the record of processing lists each, as `former-tenant-keys`, with its location.
  - `BoundaApp.removeKeyCopies()` removes the copies of the app's own tenant's key, on the terms `removeStaleTenantKeys` sets. The tenant's app is the one writer of its record, so it removes a copy from a store each tenant's own writer alone writes, as KV is, too. Given the project it reaches every store the project's configurations name; without it, its own configuration's, `formerTenantKeys` included. `forgetTenant` runs it in every app, so `TenantForgottenResult.keyCopies` is never `null` any more.
  - On Cloudflare, `createWorker`'s `scheduled` lists every tenant a store of `formerTenantKeys` holds a record of, with `listTenantsWithKeyCopies` from `@bounda-dev/core`, and calls the new `removeKeyCopies()` on each one's object, logging what it removed and left; its rewrap and its sweep run though the other fails. A Durable Object's `forgetTenant` removes the copies in its former stores.
  - `retireTenantKeys()` records each version it retires, by id and check value, in `retiredKeys`, and each file key it drops in `retiredFiles`; forgetting the tenant drops both. A copy holding only keys the store in force holds or retired is removed without `--despite-lost-keys`, and `StaleTenantKey` names them in `retired`. A copy's judgement and refusal also say `former`. The tenant key store's table takes a second migration on SQLite, libSQL, the keeper Durable Object and PostgreSQL, which changes no table and makes a Bounda that keeps no retired keys refuse it.
- 3b66793: Requests refused before the app serves them are audited in a host log, apart from the access log: one record per refusal, `{ at, tenant, reason, target, actor }` (`HostRejection`), with a reason from a closed set (`HostRejectionReason`): `no-route`, `method-not-allowed`, `payload-too-large` and `invalid-json` from the Worker of `createWorker`; `tenant-unresolved` and `actor-unresolved` when the host's tenant or actor function throws or names nothing; `actor-invalid` when `as` refuses the actor it named; `unknown-command` and `unknown-query` from the Durable Object; `tenant-forgotten` and `tenant-frozen` from the app itself, on every host. Ids and names alone: the route's pattern, never its path, body, headers or the error's message, and no actor once it was refused. `app/audit.ts` now exports `onHostRejection` (`OnHostRejection`) beside `onPersonalDataAccess`, and the app refuses to start without it; without `app/audit.ts` the records go to the host's logger at `info` as `request refused`. The refusal waits for the record and fails with what `onHostRejection` throws. `createBounda` in `@bounda-dev/react-router` and `@bounda-dev/react-router/cloudflare`, and `createWorker`, take the `registry` whose `app/audit.ts` receives it, which the `bounda()` Vite plugin and the `create-bounda` Worker pass; `createTestApp` takes `onHostRejection`; `app.tenant` (`BoundaApp`) names the tenant the app serves; `hostLogOf` records for a host of your own. The inventory lists the host log (`host-log`) beside the access log. The Worker now names a request's tenant and actor before it reads its body, so those refusals carry them. A Durable Object started on a forgotten tenant now refuses every command and query with `TENANT_FORGOTTEN`, where it answered `NOT_FOUND`; React Router's Cloudflare host refuses an empty tenant name, as its Node host does.
- 0ff5bb7: Tenant keys and forget ledgers in the app's jurisdiction on Cloudflare (articles 44 to 49). `createBoundaKeeper({ config })` builds a Durable Object class, the keeper, that holds each tenant's key, wrapped under the master key, and its forget ledger in a keeper object of its own, plus one that lists the tenants for a rotation of the master key; `durableObjectTenantKeys({ storage })` and `durableObjectForgetLedger({ storage })` reach it through the `KEEPER` binding (`DEFAULT_KEEPER_BINDING`, or `binding`), in the jurisdiction `storage`'s `cloudflare({ jurisdiction })` names, outside the tenant's object, so a restore of that object carries neither. Its writes compare and set, its reads see every write at once, and with `keepFor` each keeper removes its entries once past it on its own alarm, whether the tenant's object is awake or not. A keeper created in another jurisdiction, or reached for a tenant other than its own, refuses every call with `ConfigurationError`. With a jurisdiction, an app now refuses to start, and `bounda personal-data inventory` to run, on a tenant key store or a forget ledger whose `location` is not that jurisdiction: `kvTenantKeys` and `kvForgetLedger`, since Workers KV holds its pairs to no jurisdiction and caches them outside one, stay for apps that name none. `defineTenantKeyStore` and `defineForgetLedger` take `{ location }` as a second argument, which a store of your own names its place with, and the record of processing states where the forget ledger is kept. Outside a Worker, as from a terminal, the keeper's and the KV stores refuse to open, saying that each tenant's key is rewrapped in its own object, which `createWorker`'s `scheduled` wakes, so `bounda tenant-key rewrap-master` on a Cloudflare project, which now loads it, exits with `2` and that message. `runtimeText(error)`, from `@bounda-dev/core/adapter`, lets an adapter vouch that its refusal's message holds names and ids alone, so logs and the CLI print it where they print no error's text. Projects from `create-bounda` on Cloudflare export a `Keeper` class, bound as `KEEPER`, and keep their tenant keys and forget ledger there instead of in a KV namespace.
- 5bbe14a: A forget ledger whose reads lag, as Workers KV's, is read once more `visibilityDelayMs` after a restore found while the app runs, as after a start: a forgetting committed in the minute before, which the restore lost and the first read did not show, is applied then rather than at the next start, which counted it as another restore; what that read applies of entries written before the restore was counted is that restore's. It also counts a restore that lost a committed forgetting the start's reads did not show yet, though a later forgetting of the same person, or the generation's moves since, left nothing else to tell it: a committed entry written since the latest restore counted (`runtime:restore-covered`) whose event the database lacks is a restore however the database stands, and a restore an adapter counted where it put the copy back moves that time too once a start takes it, as one found while running did, so the next start does not count it again. Reading its marks no longer costs more the longer an app runs: each start lets go of the values raised more than `visibilityDelayMs` before it but the highest, once it compared them and the ledger took the generation it read, so instances that never live past the delay no longer pile up keys, and an instance that compared every mark prunes once a `visibilityDelayMs` rather than with every raise. A mark then lists the values raised in the last few delays: one for each move of the generation and each start.
- 37eadd7: A forget ledger whose reads lag, as Workers KV's, no longer misses a copy restored in the minute after its mark passed it, nor counts a restore twice when an older mark shows after it counted. Every value a mark keeps comes with the time it was raised: `ForgetLedger.readMark(name)` resolves `ForgetLedgerMark[]`, `{ value, raisedAt }` highest first (none for a mark never raised), `raiseMark(name, { value, raisedAt })` takes the time, and a new optional `pruneMarks(name, before)` removes the values raised before a time but the highest of them. A ledger whose reads show every write keeps the highest value with the time it was first raised, as the SQL ledgers, `durableObjectForgetLedger` and the memory ledger do, the SQL ones in a twelfth version of their scope, which reads a mark raised before as raised at the epoch; one with `visibilityDelayMs`, as `kvForgetLedger`, keeps every value with each time, a key of its own each. Each start raises the generation it read at the time it started, before the generation moves on, and the database keeps when the last restore was counted (`runtime:restore-covered`) and when a declaration under way was (`runtime:restore-declaring-at`, so finishing it again raises the same count): a start counts at once a restore the marks its reads show tell, and once they show every mark raised before it started, a `visibilityDelayMs` later, counts one they tell that nothing counted, however far the generation moved since and whichever instance looks next; a mark raised before the latest restore counted tells no other. A restore counted while the reads did not show one counted a moment before, which took the same number, is counted past it then, recorded under the `restore:recounted` mark. A ledger of your own implements the new signatures; `forgetLedgerContract` checks both kinds.
- e33cf5f: A Workers KV forget-ledger write still under way when its Durable Object is reset can no longer leave a forgotten tenant's entries in KV: the KV ledger's clear of a forgotten tenant leaves a key saying so, and `sweepForgottenKvForgetLedger`, which `createWorker`'s `scheduled` runs on every KV forget ledger the configuration names, removes whatever such a put lands there after the clear, recording each tenant it leaves with nothing again as `clearForgetLedger`. Give the Worker of an app on a KV ledger a cron trigger for it. `forgetLedgerClearLogOf` records such clears out of any app.
  
  Documents what such a write may otherwise cost: the object holds its writes under way in memory, so after a reset (a restore of its storage, an eviction or a deploy) one that lands below where the next object has read is never read. A strict app loses nothing by it; one that is not strict loses to a restore what KV did not take within the ledger's `timeout`, as it loses a write KV never takes.
- 952fdc4: An app that names no tenant and one that names `default` are one tenant everywhere. The forget ledger kept the first under the empty name, so `bounda export-tenant default` handed back none of its entries, and `bounda freeze-tenant default` and `bounda forget-tenant default` fenced and cleared another partition than the one the app wrote. Every store, the forget ledger included, now keys an app that names no tenant by `DEFAULT_TENANT`, and the ninth version of the SQL ledger's scope moves what an earlier release kept under the empty name there, one entry, the higher mark and the stronger fence of each.
  
  Breaking: the tenant is a `string` wherever it is handed out. `CreateForgetLedgerArgs.tenant` and the `tenant` `defineForgetLedger`'s `create` receives are required; a port implementation's `create` (`CreateArgs.tenant`) and `onPersonalDataAccess` (`OnPersonalDataAccessArgs.tenant`) receive `DEFAULT_TENANT` for an app that names none, where they received no tenant, so an app started with `default` named, as the CLI starts one, builds the same implementations. An empty tenant name is refused: by `createApp`, `boot`, `rebuildReadModel` and `bounda migrate` with `ConfigurationError`, by React Router's `app/tenant.ts` as a name that is no non-empty string, and by `createWorker`'s `tenantOf` with a logged 500 that reaches no object.
- 85df8b5: Read the forget ledger in the order it took its writes, so an entry that lands long after its time, as one whose call was given up for the ledger's timeout, is read however old it is. `ForgetLedger` gains an optional `readLanded`, which every Bounda ledger gives: SQL and Durable Object ledgers number each write as it commits, and Workers KV stamps each with when its object wrote it, read a minute back. A ledger of your own without it is still read by time. Every ledger now keeps every value of a mark with each time it was raised, so two restores counted with one number while the ledger could not be read are both counted, on SQL and Durable Object ledgers too. The SQL forget ledger takes a fourteenth version: a `landed` column, a `forget_ledger_landing` table, and marks keyed by value and time.
- 1fbc08d: No clock decides any longer what a reconciliation of the forget ledger reaches. `ForgetLedger.append` takes `{ landedAfter }`, and every ledger, SQLite, libSQL, PostgreSQL, the Durable Object keeper, Workers KV and the memory one, lands each write past it: the runtime passes the highest landing the database has read, so a write by an instance whose clock runs behind, or in a store the ledger moved to, no longer lands below the cursor, where no reconciliation read it and a restore never applied it again. The database now keeps a cursor for each store the ledger is kept in (`forget-ledger:landed@<store>`), told apart by a mark the store holds, `forget-ledger:store`, kept under a name of the configuration that names the store (an adapter's kind and options, or a definition's `storeId` as text): a store the database never read, as one a ledger moved to without its entries, or a copy the configuration names otherwise, is read from its first entry, and instances still on the configuration that names the store it left never move the new store's cursor. On Workers KV the cursor stays where it was for a minute after an instance starts and behind each of the instance's own writes until a minute after it, and a restore the instances find starts the store's cursor anew. A ledger of your own with `readLanded` lands each write past `landedAfter`.
- 91c7482: A forget ledger entry applied again by hand is kept from when it was applied. `app.applyAgain` (`bounda forget-ledger apply`) and `app.forgetAgain` of a whole entry (`bounda forget --from`) apply an entry only once the ledger the configuration names takes the record of its application: an entry of its own, made then, whose new `appliedAgain` names the entry applied, its `eventId` and `forgottenAt`. A backup taken between an entry's time and its application, restored, has read past the entry but not past the record: its reconciliation applies the entry again, and counts the restore its loss tells, with nothing to run by hand, and the prune keeps the record `keepFor` from when it was made. Both reconcile the ledger first, as a start does, on Workers KV once its reads show what was written before the app started, so what the reconciliation applies, and the restore that tells, stays its own. A ledger that cannot be reconciled, or does not take a record, now fails the call with `ForgetLedgerUnavailableError`, strict or not, having applied the entries before it, its message saying what was refused by hand (`new ForgetLedgerUnavailableError(cause, "by hand")`). A record read after the stream's copy of the entry it applied still tells the restore that lost it. In the access log, a call the ledger cannot be reconciled first for is `refused`, and what the reconciliation commits again from a record is recorded as the reconciliation's. The SQL ledgers keep it in a new `applied_again` column (the forget ledger's fifteenth version), Workers KV in each key's metadata, and `ledgerAppliedAgainOf` from `@bounda-dev/core/adapter` reads it back for a ledger of your own. `bounda forget --from` refuses the line of such a record. A tenant export carries the records among its `forgetLedgerEntry` parts, in its ninth version (`TENANT_EXPORT_VERSION`).
  
  A tenant's entries in a store its definition opens only for another tenant, as a definition that picks a store by tenant holds after the tenant moved, are listed, pruned and applied again there: a `ForgetLedger` may give `forTenant(tenant)`, a ledger over its own store for another tenant, which such a definition gives beside its `storeId`, and the walk opens the store through the ledger of the tenant whose configuration opened it. `listForgetLedgerTenants` names that tenant in each store's `through`, which `pruneTenantForgetLedger` takes beside `store`; a store whose ledger cannot reach a tenant's entries is in `unreached`, and its prune fails, rather than another store read in its place. A definition the configuration names for a tenant is the store the prune follows only when opened for that tenant itself. `bounda forget-ledger stranded` prints each line with the tenant whose entry it is, and `bounda forget-ledger apply` applies nothing from a file with a line of another tenant.
- bff6b98: Keep in the forget ledger the transfer each disclosure rested on, and number the formats of a person's export and of the record of processing.
  
  - `LedgerDisclosure` holds `transfer: RecipientTransfer | null` (`safeguard`, `article`, `regime`, `partialAdequacy`) in place of `safeguard`, recorded with the disclosure and never derived again, so a later change of the European Economic Area or of an article does not rewrite what allowed it. `ledgerDisclosureOf` from `@bounda-dev/core/adapter` reads back a stored disclosure, deriving the transfer of one written before from its country and safeguard; Workers KV reads its earlier entries through it, and a SQL ledger (SQLite, libSQL, PostgreSQL, the Durable Object keeper) rewrites them once in the thirteenth version of its tables. A SQL ledger whose disclosure it cannot read now fails the read rather than hand it on.
  - `TENANT_EXPORT_VERSION` is 7, and `readTenantExport` refuses an export of version 6: the `forgetLedgerEntry` parts carry that transfer.
  - A person's export, whole and streamed, starts with `version` (`PERSONAL_DATA_EXPORT_VERSION`, 1), and `personalDataInventory`, so `bounda personal-data inventory --json`, with `version` (`PERSONAL_DATA_INVENTORY_VERSION`, 1).
  - The adapters' page lists every table an adapter creates, `bounda_person_rows`, `bounda_superseded_keys`, `bounda_tenant_fence`, the recipients', the forget ledger's and the tenant key store's among them, and a test holds every engine to it.
- e787a49: Compare data locations by the legal regime each is under for chapter V of the GDPR, not as written. A `location` is now a `DataLocation`: a country by its ISO 3166-1 alpha-2 code in lower case, such as `"de"`, or one of `"eu"`, `"eea"`, `"fedramp"`, `"fedramp-high"` and `"global"`; any other value is refused at boot. `regimeOf` maps each to the European Economic Area, a country or, for `"global"`, none, so a store in `"de"` under a storage in `"eu"`, or in `"fedramp"` under one in `"us"`, needs no safeguard, while one under another regime does. `adequacy` is taken only where an adequacy decision covers the location (`ADEQUATE_COUNTRIES`, `AdequateLocation`), for stores and recipients alike, and recipients in the Åland Islands and the outermost regions of France count as inside the European Economic Area. `checkPlacement` in `@bounda-dev/core/adapter` judges one store as every runtime does at boot. On Cloudflare, `cloudflare({ jurisdiction })` and the keepers take only Cloudflare's Durable Object jurisdictions, and a Workers KV store's location is `"global"`, under a safeguard other than `adequacy`.
- 78c43e4: Carry the partial adequacy decisions as data, and ask for their scope. `PARTIAL_ADEQUACY` names the two decisions of `ADEQUATE_COUNTRIES` that cover some recipients alone, Canada's for recipients subject to PIPEDA and the United States' for organisations on the Data Privacy Framework List, each with its decision, CELEX number, whom it covers, the condition to verify and its `scope` (`AdequacyScope`, `PartiallyAdequateCountry`, `PartiallyAdequateLocation`, `AdequacyScopeOf`, `partialAdequacyOf`). A recipient in `CA` or `US`, and a store in `"ca"`, `"us"`, `"fedramp"` or `"fedramp-high"`, including a Cloudflare keeper's `jurisdiction`, now rests on `adequacy` only beside `adequacyScope: "pipeda"` or `adequacyScope: "data-privacy-framework"`, which states that the recipient or provider is in the decision's scope: the types and the app at boot refuse `adequacy` there without it or with another country's, and an `adequacyScope` anywhere else, naming the decision and what to verify, and so does `personalDataInventory`, which now refuses any recipient whose transfer the app would refuse, and a storage that declares an `adequacyScope`. Every transfer, in the record of processing, `recipientsOf`, the status, each person's export and a tenant's export, gains `partialAdequacy`, the decision it rests on or `null`; the tenant export's version is now 6, and a reader refuses 5. `bounda personal-data inventory` and `bounda status` name the decision and what to verify of the recipient or of the provider next to such a transfer.
- eac5efb: `forget` and the export no longer read every snapshot, remembered rejection, scheduled command and dead letter on SQLite and the Durable Object to find the ones that name a person: a new table, `bounda_person_rows`, records which row of those stores names which person, indexed by person, and triggers keep it in step with each row's `persons` in the statement that writes or removes the row, so a row's references are rewritten whenever its `persons` is. PostgreSQL already found them through the GIN index on `persons`.
  
  `runtime.deadLetters.retention` bounds how long a dead letter is kept once retried or discarded: past it, the scheduled-command worker removes it, its error text and payload with it, a batch on each pass, and `nextDueAt()` names when the next one is due, so a Durable Object wakes for it. A `failed` letter is never removed, and no retention is set by default. A letter now records when it was resolved as `resolvedAt`, which `bounda dead-letters list` prints after its status. For adapter authors, `DeadLetterStore.updateStatus` takes the time of the change, and the store gains `firstResolvedAt()` and `purge({ resolvedBy, limit })`, which the storage contracts cover; the dead-letter table gains `resolved_at`, indexed. A process instance whose letter was discarded stays given up once the letter is removed.
- e6c5c5a: Categories of personal data, each with its own key. `app/personal-data.ts` declares the categories with their legal basis (article 6 of the GDPR) and their retention, and `personal(schema, { category })` and `.personal({ category })` put a field in one; a field marked without one is in the default category, which behaves as every personal field did before. A misspelled category does not compile, and the app refuses to start on one.
  
  - A person has a key per category. `forget(person)` forgets every category but those whose basis is `legal-obligation` while their retention runs: those are kept, restricted, and forgotten on their own when it ends. `forget(person, { categories })` forgets those alone, as when a consent is withdrawn; policies and processes take the same option.
  - Each declared category is forgotten after its own retention, counted from the person's last activity; `runtime.personalData.retention` is the default category's, and forgets the person as a whole. Retentions take whole calendar months and years, `"18mo"`, `"6y"`, counted on the calendar, besides durations (`RetentionInput`); `ResolvedConfig.runtime.personalData.retentionMs` becomes `retention`.
  - A field moved to another category is sealed anew under its new category's key by the backfill, everywhere it is stored; going back to earlier marks walks the stream again. What a forgetting kept is destroyed once its category is no longer a legal obligation's.
  - `PersonalDataForgotten` gains `whole`, `categories`, `retained` and `expired`. The export names each field's category and every category's basis, retention and, for one kept, until when.
  - Breaking for adapters: `PersonalKeyStore` keys by person and category (`get(person, category)`, `find`, `list`, `add(person, category, key)`, `remove(person, fingerprint)`, `retain`, `touch`, `listDue`, `holdDue`, `nextDueHoldEnd`, `listRetained`, `nextRetainedHoldEnd`), the snapshot, idempotency, scheduler and dead-letter stores' `forget` take the fingerprints to keep, `checkAppend` takes `keyOf`, `LoadResult.fingerprints` becomes `opened`, `StoredPerson` gains `position`, and forget ledger entries gain `categories`. The SQLite, PostgreSQL and Durable Object stores migrate their tables forward on start.
  - CLI: `bounda forget <person> [--category <name>…]` and `bounda export <person>`; `bounda forgotten` lines carry `categories`.
- 65cbb11: A person's data exported with one call, for the right of access and the right to portability. `app.exportPersonalData(personId)`, on every `BoundaClient`, answers `{ personId, exportedAt, events, scheduledCommands, deadLetters }`: every event that names the person, in position order, with `data` holding the fields marked `personal` of theirs opened, `null` each once they are forgotten, and nothing else of the payload; the scheduled commands whose payload holds such fields, with the same `data`; the dead letters that name the person, with the error's message and stack opened when they are sealed under them and, for a scheduled command, the same `data`. Only what is marked comes out: a field left unmarked is not personal data to Bounda, and read models and whatever left the store are the app's to add. An empty id is refused with `ValidationError`. The Durable Object answers it over RPC and `connect` calls it; the React Router `bounda` context has it as it has `forget`.
  
  Every `StoredEvent` now carries `person`: the person it names, set by the runtime when it seals the event, whether or not its marked fields hold a value, and `personId` on the events of `bounda:<personId>`; `null` for any other event. Every store keeps it in a `person` column, indexed with the position, `EventStore` gains `readByPerson({ person, afterPosition, limit })`, which reads a person's events under the guarantees of `readAll`, and `Scheduler` and `DeadLetterStore` gain `listByPerson(person)`, the latter by a letter's `person` or its `persons`; the storage contracts cover them all. `insertEventsStatements` writes the column too, and `EVENTS_PER_INSERT` is now derived from the hundred parameters the Durable Object's SQLite binds to one statement, 11 with it.
- e5a837c: Operate the runtime's background work as one: share a lease, start over after a restore, and say where it stands.
  
  - The backfill, the key rotation, the retention and the purge of resolved dead letters each run in one instance at a time, under a lease kept in `bounda_checkpoints`; an instance that stalls past it stops at its next item.
  - A restored database is found and the background work starts over from it: the forget ledger is reconciled at once, the jobs forget what they knew, and the first instance clears the holds the copy brought back. Under the running app every instance finds it on its next pass, the `web` role through a watch of its own; restored while the app was stopped, the forget ledger's mark tells it at start, and without a ledger `bounda restored` (`app.restored()`) declares it. The generation behind it moves only after activity. `ForgetLedger.readMark`/`raiseMark` (forget-ledger migration 2), `PersonStore.releaseHolds`/`countIdle` and `PersonalKeyStore.releaseHolds`/`countWrappedUnder` are new (breaking for custom adapters and ledgers).
  - Discarding a process dead letter ends its instance with `ProcessAbandoned` in the same transaction; `ProcessStatus` gains `"abandoned"`, and the purge of resolved letters no longer decides whether an instance was given up.
  - Each subscriber's last failure is kept in `bounda_subscriber_failures` (storage migration 2), its text sealed under the person the event names whatever `runtime.telemetry.errorText` says. `app.subscriberFailures.list()`/`.get()` open it and are recorded in the access log (`subscriberFailures.list`, `subscriberFailures.get`); the export includes it as `subscriberFailures`. `Storage.subscriberFailures` is new (breaking for custom adapters), and `Delivery` failures carry the event and the error.
  - `app.status()`, also on `connect` clients, reports the tables' versions by database, the restores found, every subscriber's lag and last failure without its text, and the backfill, ledger, rotation, retention and purge. `Adapter.schemaVersions()` and `Adapter.migrate(scopes)` are new (breaking for custom adapters), and `migrateTables({ config })` migrates every database a configuration names.
  - `bounda status` prints it, with `--json`, and `--error-text` the failures' text through the recorded call; `bounda migrate` migrates the tables before a deploy, reading only the configuration; `bounda restored` declares a restore.
- 4e16bb6: Recipients, article 19 and article 15(1)(c). A port that sends personal data out declares its recipient in its own module, `export const recipient = { name, kind, country, safeguard?, categories, formerly? } satisfies Port.Recipient` (`RecipientDeclaration`, `RecipientKind`, `CountryCode`, `TransferSafeguard`): a `processor`, `joint-controller` or `third-party`, its ISO 3166-1 country, the safeguard of a transfer out of the European Economic Area (required outside it, refused inside), and the categories the port sends it. It exports five handlers, `onPersonalDataForgotten`, `onProcessingRestricted`, `onProcessingRestrictionLiftAnnounced`, `onProcessingRestrictionLifted` and `onPersonalDataRedacted`, typed by a `+types/<port>.ts` the generator writes for such a port (`RecipientForgottenArgs` and the others), each receiving the event, the categories the recipient received that it touches, `retained` for a forgetting, `presumed`, `idempotencyKey`, `signal` and the port. The registry lists the module under `recipients` (`RecipientModule`), `.bounda/types.ts` fails to compile on a missing handler or a port method that answers no promise (`<Owner>Recipients`, `NotifiesRecipient`), and the app refuses to start on either, on a malformed declaration, on a port without an implementation and on a former key that clashes.
  
  Each call a command, policy, process step or query makes to such a port first records, in its own transaction, as disclosed the person's data of the recipient's categories the run read, ids and names alone (storage migration 6: `disclosures` and `recipients` tables, `RecipientStore` on every engine, a store contract). The transaction refuses the call with a `ConcurrencyError` when the person's stream moved past what was read, a forgetting, restriction, lift or redaction the read may not reflect: every read that opens personal data takes the head of the stream first in an app with recipients, a snapshot's persons included, and a query's read is fenced by its read model's checkpoint. It refuses restricted data the run names no basis for with `ProcessingRestrictedError`. The five events of `bounda:<personId>` name in `recipients` (`NotifiedRecipient`) whom to tell, read from the disclosures in their own transaction; a forgetting removes what it forgot. The subscriber `recipients` hands each one to the handler once at least, in order, with the policies' retries and timeout of the port's aggregate, and files a dead letter of the new kind `recipient` once its attempts run out, which `deadLetters.retry` tells again; a notice a later forgetting of the person as a whole superseded is settled without running. A port no longer declared gets its notices filed at once with `ConfigurationError` and is logged at start; one renamed names its old key in `recipient.formerly`, and its disclosures move to it. A recipient declared after data existed is presumed to hold it, and the worker tells it, presumed and in order, of every forgetting, restriction, lift and redaction recorded before it; without a forget ledger, a restore found presumes every recipient holds what existed then. Memory transactions now run one at a time, as SQLite's and PostgreSQL's do.
  
  With a forget ledger, the first disclosure of each category of a person to a recipient is recorded in it before the port is called (forget-ledger migration 7, `ForgetLedgerEntry.disclosure`, `LedgerDisclosure`), and the reconciliation records it again after a restore, unless a forgetting of the category came after it. `recipientsOf(personId)` on every client, the Durable Object and React Router's context included, lists the person's recipients (`PersonRecipient`: disclosed, presumed or declared, with categories and their basis, country and transfer), as the export now does under `recipients`. The access log records `disclosure`, `recipientNotice` and `recipientsOf`, and the export's count of recipients. `app.status()` lists every recipient (`RecipientStatus`), and so do `bounda status` and the new `bounda recipients [person]`; spans `bounda.recipient <port>` carry `bounda.recipient`.
- cc94e6d: Storage limitation, the GDPR's article 5.1.e, built in. With `runtime.personalData.retention` (a duration, no default, app-wide: a person's events span aggregates, so there is no override per aggregate) the runtime forgets, as `forget` does, every person no event of the app's aggregates has named for that long. No timer is armed per person: a new subscriber of the dispatcher, `retention` (kind `"retention"`), follows the stream from its first event and records in `bounda_persons` when each person was last active and last forgotten, and every pass of the scheduled-command worker sweeps an indexed read of the persons whose last activity is older than the retention, not restricted and not forgotten since, a bounded batch of them, each forgotten in its own transaction. The deadline is worked out at sweep time, so a change of the setting applies at once; the runtime's own events on `bounda:<personId>` are not activity, a restricted person is left alone until the restriction is lifted, and a person active again after being forgotten starts a new clock. A person named by an event the subscriber has not recorded yet is left for a later pass, and one whose forget fails waits on their own, backing off, while the sweep goes on with the others. `app.nextDueAt()` names the earliest retention deadline too, so a Durable Object arms its alarm for it, while `runUntilIdle` in an app from `createTestApp` never moves its clock to one: a test reaches it by moving the clock itself.
  
  The end of a purpose is the domain's to decide: policies and processes receive `forget(personId)` in their handler arguments (`ReactionForgetFunction`), typed by the generator, which forgets inside the run's unit of work and commits with it, so a run retried forgets once; "forget 30 days after `AccountClosed` unless it reopens" is a process with `startedBy`, `completedBy`, `timeout` and an `at-timeout.ts` that calls it. The unit of work gains `atCommit`, a write that runs on the commit's transaction, and on the memory adapter a `forget` in a transaction now also removes the scheduled commands and dead letters of the person that the same transaction wrote, as the SQL adapters always did. `forget` is now a reserved port name, and `exportPersonalData` refuses an empty id with the message the other person calls use ("exportPersonalData needs the id of the person"). `PersonalDataForgotten` gains `reason: "requested" | "retention"` (`PersonalDataForgottenReason`). `PersonStore` gains `record` and `listIdle`, `StoredPerson` gains `lastActiveAt` and `forgottenAt`, and `bounda_persons` gains `position`, `last_active_at` and `forgotten_at` with a partial index for the sweep; the storage contracts cover them on memory, SQLite, PostgreSQL and the Durable Object.
- 4698b85: The whole of article 18, restriction of processing. `restrict(personId, { ground, categories? })` takes the ground of article 18(1) it rests on, `accuracy-contested`, `unlawful-processing`, `legal-claims` or `objection-pending`, and restricts the person as a whole or some categories of theirs; a person holds one restriction per ground, kept in a new `bounda_restrictions` table (storage migration 4, which takes in a restriction recorded before as `accuracy-contested` of the person as a whole, its events included). `ProcessingRestricted` carries the ground, the categories and every restriction the person has after it. What a forgetting kept under a legal obligation counts as restricted without anyone asking.
  
  Restricted data is only kept. A command that touches a person restricted as a whole, or whose aggregate's events hold data a restriction covers, is refused with `ProcessingRestrictedError` before its handler runs, and the store refuses an append that seals a field of a restricted category; a policy, process step or scheduled command on such data waits as a dead letter, retried once the restriction is lifted, and a policy on the runtime's own events still runs. Queries leave out the rows whose field marked `.person()` names a restricted person, in the statement itself for `table`, after the SQL for `client.get` and `client.all`, which refuse a row with a field marked `.personal()` and without the person field; every database holding such a read model keeps a copy of who is restricted, `bounda_restricted_persons` (checkpoints migration 2), written from the stream and only forward, by the position of each person's last event in `bounda_restricted_positions`. Dead letters and subscriber failures of a restricted person stay sealed, with `restricted: true`. A command, policy or process reads a value a forgetting kept as `null`. The export lists `restrictions` and marks on each record, in `restricted`, the fields a restriction covers.
  
  The exceptions of article 18(2) are explicit and recorded: `includeRestricted: basis` on a query, on `deadLetters.list` and `get` and on `subscriberFailures.list` and `get`; `processRestricted: basis` on a command, carried in `metadata.restrictionBasis`; `export const restricted = basis` in a policy or a process. `consent`, `legal-claims`, `protection-of-rights` and `public-interest` open every restricted value, `legal-obligation` only what a forgetting kept. Each use is in the access log, whose records gain `restricted: { basis, persons, personCount } | null`, with the new operations `command`, `policy` and `process`.
  
  `unrestrict(personId, { notice, ground?, categories? })` tells the person first, as article 18(3) asks: a `notice` duration appends `ProcessingRestrictionLiftAnnounced` with `liftsAt` and lifts it then, unless a `restrict` on the ground comes first; `notice: "given"` lifts at once. With a forget ledger every change of restrictions is recorded before it commits, as a forgetting is (forget-ledger migration 5, `ForgetLedgerEntry.restriction`), so restoring a backup restricts or lifts again whoever was since. `bounda restrict` and `bounda unrestrict` do the same from the command line, and `expectRestricted` checks in a test that nothing handed out holds a restricted person's data. On Cloudflare, `restrict` and `unrestrict` take their options as the RPC's last argument, and `query`, `listDeadLetters`, `listSubscriberFailures` and `getSubscriberFailure` take theirs.
- ca64361: Restriction of processing, the GDPR's article 18, built in. `restrict(personId)` on every `BoundaClient`, the app, the Durable Object through `connect` and the `bounda` context of React Router, writes the person's row in the new `bounda_persons` table and appends `ProcessingRestricted` to the stream `bounda:<personId>` in one transaction, resolving like a command, so `catchUpReadModels({ through })` and read-your-writes wait for the read models that handle it. From then on every command that touches the person, the one its payload marks with `person` or whose aggregate is the person, is refused with `ProcessingRestrictedError` (`PROCESSING_RESTRICTED`, `personId`) before it runs, or before it is scheduled; a `person` mark now counts on its own, without a `personal` field next to it, so an event that marks only `person` also names its person on `StoredEvent.person` and in the export, and is refused when that field is empty. A policy, process, deadline or scheduled command whose command is refused becomes a dead letter at once, with that code and the person, whether or not the event it handled names them. `unrestrict(personId)` appends `ProcessingRestrictionLifted` and schedules a run of the worker that retries those letters in order, each as `app.deadLetters.retry` would, so nothing waits on an operator; a letter that fails again for good is written again as that failure's, under the same id, and one that fails in a way worth retrying leaves the run to be retried. Restricting twice, or lifting without a restriction, appends nothing. `forget` and reading the person's data stay allowed. The generator takes `projections/bounda/processing-restricted.ts`, `processing-restriction-lifted.ts` and `policies/bounda/<action>-on-<event>.ts` for both events, typed `ProcessingRestrictedEvent` and `ProcessingRestrictionLiftedEvent`; handling them is optional. `createWorker` and `failure()` answer the refusal with a 409. The storage contracts cover the new `PersonStore` (`Storage.persons`) and `DeadLetterStore.listFailed`, on memory, SQLite, PostgreSQL and the Durable Object.
- 4d3275b: Rectification, article 16. `redact(personId, { events })` seals for good the fields named of the events named, each an event of the person's export, by `aggregateType`, `aggregateId`, `type` and `id`, with the `fields` marked `personal` to seal, typed per event type from the registry (`RedactOptions`, `RedactionTarget`, `RedactedFields`), the lifecycle events that carry a process's state included (`ProcessStateEventType`). In one transaction each value is opened under the person's key and sealed anew under a key made for the redaction and let go at once, so the field reads `null` from then on to every handler, upcaster, rebuild and the export; `PersonalDataRedacted` is appended to `bounda:<personId>` with the events, fields and categories it reached, never a value. The snapshots of those streams and the person's remembered rejections go, a scheduled command or a scheduled command's dead letter whose payload holds an old value goes, and an error text that quotes one is sealed for good. A field no key opens any more is left as it is, and nothing left to redact appends nothing. It is allowed while the person's processing is restricted. The export lists `redactions` and marks each event's `redacted` fields.
  
  A read model that projects an event type a redaction reached may hold what it derived from the old value without quoting it, so as it projects `PersonalDataRedacted` every personal field of the person's rows reads `null`, and the worker rebuilds it in the background, a few batches of `dispatcher.batchSize` events a pass, into a shadow the live table stays in place of until it catches up: a rebuild of it under way goes on, after a restart too, one that started before the redaction hiding the person's values in its shadow as well and another following it; its database keeps where the stream stood when its last rebuild started (`read-model:rebuilt:<name>`). A read model that projects an event with personal fields now says whose its rows are with `.person()`, or its view exports `holdsPersonalData = false` (`ViewModule.holdsPersonalData`) to state it keeps nothing of anyone's data, nor anything derived from it; one that does neither fails `.bounda/types.ts` (`ForgetsPersonalData`) and the app refuses to start with `ConfigurationError`, so no read model serves what it derived from a redacted value without the app having said so. One that states it is neither hidden nor rebuilt. Any other read model with personal fields writes `null` over each field of the person's rows that holds an old value, equal to it or quoting it. The old values wait for all of it, sealed under the person's keys, in a scheduler entry the worker completes once every read model and every rebuild under way has passed the redaction and every read model to rebuild was rebuilt from after it, read models on their own database included, making unreadable then what work running at the redaction wrote of an old value after it, a subscriber's last failure included. `Scheduler.get(dedupeKey)` and `SubscriberFailureStore.reseal` are new on every engine. A rebuild keeps its progress from its start, so a redaction waits for it.
  
  With a forget ledger a redaction is recorded before it commits (forget-ledger migration 6, `ForgetLedgerEntry.redaction`, `LedgerRedaction`) and redacted again by the reconciliation after a restore or a commit that never happened. `bounda redact <person> --from <file>` does it from the command line, the Durable Object and React Router's context forward it, and `expectRedacted` checks in a test that what a redaction made unreadable is read nowhere: every table as stored, every value a key still held opens, the logs, the spans and the forget ledger, rejecting too while the worker has not settled a redaction, since a read model to rebuild may still hold a copy derived from an old value.
- 73331fe: Remove the forget ledger in Workers KV. KV shows a key it has taken after no stated bound ("up to 60 seconds or more"), so a reconciliation reading it could never tell that it had read every forgetting a restore lost: an entry listed later than it reads was never applied again. On Cloudflare the forget ledger is `durableObjectForgetLedger({ storage })`, whose keeper shows every write at once; name it as `forgetLedger.store`, and a keeper you moved from among `formerForgetLedgers`. Gone from `@bounda-dev/cloudflare`: `kvForgetLedger`, `createKvForgetLedger`, `KV_LIST_DELAY_MS`, `KV_FORGET_LEDGER_ROOT`, `expireKvForgetLedger`, `planKvForgetLedgerExpiry`, `kvExpiryByTenant`, `sweepForgottenKvForgetLedger` and their types, the `./forget-ledger` subpath, and the sweep of KV forget ledgers in `createWorker`'s `scheduled`. Gone from `@bounda-dev/cli`: `bounda forget-ledger expire`, and with it its optional peer dependency on `@bounda-dev/cloudflare`. Gone from `@bounda-dev/core`: `forgetLedgerExpiryLogOf` and `forgetLedgerClearLogOf`, which only those served, and `removed` from the detail of `expireForgetLedger`, now recorded only for a ledger of your own that erases its entries on its own. `kvTenantKeys` stays.
- 2aed715: Recover from a full compromise. A rotation rewrites how keys are wrapped, never the keys that seal the data, so a leak of the database, the tenant key store and the master key at once left every person's key, and the database's key, with whoever took them. `rotateTenantKey({ reseal: true })`, `bounda tenant-key rotate --reseal`, and the Durable Object's `rotateTenantKey` through `connect`, now puts a new version of the tenant's key in force and replaces every key that seals personal data: the worker replaces each person's key, in force or kept under a legal obligation, keeping the old one superseded in `bounda_superseded_keys` while it still opens something, and the database's key, keeping the old one as the previous. Once every instance has taken the new keys (`RESEAL_SWITCH_MS`), it seals again under them everything the store holds of persons, a batch per transaction that reads what it rewrites: events and process states, stored and scheduled commands, a redaction's kept values, dead letters and their error text layered under several persons, subscribers' last failures, remembered answers, layered or sealed at rest. A value under a key no store keeps any more, forgotten or redacted, becomes `null` under a key no one keeps. Snapshots go, every read model that holds personal data is rebuilt under the new keys, and, in one transaction, the scheduled commands and dead letters are read again and the old keys destroyed, their fingerprints kept so the forget ledger names them with the keys that replaced them and a copy restored from before the reseal forgets again whoever was forgotten since. The database's previous key goes once the last idempotency key filed under it expires. It runs with the app live, crash-safe and resumed where it stood; `status().keyRotation.reseal` and `bounda status` say the step under way, `rotateTenantKey` and `retireTenantKeys` are refused until the old keys are destroyed, and another reseal until it is complete. A rotation pass that cannot rewrap the tenant's key under the master key, or the database's key, now waits before it tries again, as one that cannot hold a person's key does.
  
  For adapter authors: `PersonalKeyStore` gains `supersede`, `predecessors`, `countSuperseded` and `destroySuperseded`, `find` hands out a superseded key with its `successor`, and `remove`, `clear` and `kids` take superseded keys in; `IndexKeyStore` gains `previous`, `supersede` and `dropPrevious`, and `rewrap` reaches the previous key; `IdempotencyStore` gains `reseal`; `ReadModelRebuild.commit` takes `marks`, checkpoints set with the swap. Each read model's table records in its checkpoints which database key its blind indexes are computed under (`read-model:epoch:<name>`), so projections write under that key until a rebuild moves the table under the new one; `where` matches a sealed field under both keys meanwhile, through an operator only the runtime writes, `nin`, which both table engines take, and `client.blindIndexes(field, value)` gives a hand-written statement every index a value may have. The storage contracts cover all of it, and the restore contract reseals and restores a copy from before on every adapter.
- 5ab4c40: Restores are counted exactly in four more cases. An intention in the forget ledger now keeps where the database stood when it was written, `reached` (`LedgerReached`: the position of the newest event and the restore generation, which the ledger's mark is raised to first), in a new column of the SQL ledgers (their eleventh version) and in the KV entry's metadata: a reconciliation that reads an entry written where the database had gone further than it now stands counts a restore, though the forgetting's commit never reached the ledger, and moves the generation past the entry's, so the entry tells that restore once. A commit the ledger did not take as it returned, or while a call to it hung, is appended again before every look for a restore and at stop, ahead of the stream's copy, and a mark the ledger did not take is raised again on the next look. A restore found while the app runs moves the counter past the ledger's mark, so the next start no longer counts it a second time. The handled restore is one row of `bounda_checkpoints`, so two instances settling at once can no longer leave a mixed pair; the checkpoints' fifth version removes the old `runtime:restore-handled-at` row. `app.restored()` resolves `{ counted }` (`RestoreDeclaration`): `false` when the database stands exactly where handling the last restore left it, which a declaration made again and a copy taken at that moment share; `app.restored({ again: true })` (`RestoredOptions`) and `bounda restored --again` count that copy, and `bounda restored` says when it counted nothing; a declaration that counts nothing starts nothing over. On Workers KV an intention has a key of its own, removed once its committed copy lands, so one written in another location can no longer land over its committed copy whatever KV shows there.
- 46514e1: Restores are counted once on long runs of copies, crashes and declarations. A committed entry of the forget ledger the database lacks tells a restore only when written after the latest restore counted, on every ledger, not only one whose reads lag: one written by then is that restore's, however late the ledger shows it or takes it, so a forgetting whose write landed in the ledger after the restore that lost it was counted and reconciled no longer counts another, and one written after a restore counted that no reconciliation read through yet no longer passes as that restore's. The database keeps the time of the latest restore counted (`runtime:restore-covered`) on every ledger, a start that finds a restore counted in place keeps it at once, and `forget-ledger:reconciled` is gone. A mark raised before the latest restore counted, which that count could not read or which landed after it, is moved past, counting nothing. An instance tells a count another instance made while the ledger could not say the latest count, which took a number already counted, by that time, and no longer counts the same restore again; a copy that holds the same count, counted earlier, is a restore. A database holding fewer restores than the ledger counted since the latest restore it counted is a copy from before that count, a restore, though its generation took the same number; a count is raised to the ledger only once the database holds it. On a ledger whose reads lag, a recount counts every count that took a number already counted or a lower one, tells the ledger it is a recount before it raises its count, leaves the database where handling the last restore left it, and is restored to a copy taken before it; and `app.restored()` made before the reads show every mark raised before the start, that would count nothing, waits until they do and counts the restore they tell, or rejects when it cannot read them then. An entry written where the database had gone further tells a restore when the database stands short of it in generation or in position, not only in both, and an entry written before the instance started is also compared with where its first reconciliation found the database, since the instance may have written those positions again before the ledger showed the entry. A pass settles a restore it found once it reconciled the ledger, before its retention runs, as a restore found outside a pass is.
- 80779ce: Count restores against a model of every interleaving of copies, restores, crashes, two instances, a ledger that fails and `bounda restored`, and fix what it found:
  
  - every look reads the forget ledger's mark before the database, so a pass finds a copy another instance told the ledger of, and no move of the counter passes a mark nobody compared;
  - an instance that stops after a copy came back under it, before it looked again, raises the mark past what it saw, so the next look counts the restore;
  - the count of restores goes to the ledger as a mark too (`restore:count`), so `restoresFound` counts every restore found, one on a copy a later restore took back included;
  - a restore found while the ledger could not be read is not counted again when a later reconciliation applies what it lost (`forget-ledger:reconciled`);
  - a committed entry is applied at once, however young, and one whose event the database lacks tells a restore even when its person was forgotten again by an earlier entry, or nothing is left to apply, when it was written where the database still stands;
  - a start declares at once the restore an entry written past the database tells, though it forgets nobody;
  - on Workers KV, each raise of a mark is a key of its own, so a mark never goes down whatever the raise read, and an intention whose put landed after its committed copy is removed, behind the fence, by the next read that lists both.
- 89edf09: A read model in a database of its own is safe to restore from another moment than the stream.
  Every checkpoint there is marked with the event it stands at, and the storage keeps how far each
  reached: a read model that holds what a stream a restore undid wrote is emptied and projected again
  from the start, its database's copy of who is restricted with it, and one restored from before is
  held back until it is where it stood. Both are found at start, which waits for them, and on every
  pass; until then a query or export of such a read model is refused with `ReadModelRestoringError`
  (`READ_MODEL_RESTORING`). `RestrictedPersonsStore` gains `clear()`.
  
  A strict forget ledger now also guards the reads of a running app: after every query, export, and
  read of the dead letters and of the subscribers' failures, the app checks that the database did not
  go back to an earlier copy, and refuses with `RestoreUnreconciledError` (`RESTORE_UNRECONCILED`)
  what it read until the ledger is reconciled with a restore and the read models projected what it
  committed again. An export checks once for each page it reads, and a refused read is in the access
  log as `failed`. `createWorker` answers both codes with a 503.
  
  `bounda restore <copy>` puts a copy of a SQLite file back in place, under a running app or not, in
  one write transaction through libSQL, opening a copy encrypted under the tenant's keys, and brings
  Bounda's tables to the versions the database held. The restore is counted in that transaction,
  once: every instance finds it, running or started after, with a forget ledger or without one, so no
  `bounda restored` follows it. Adapters can offer it as `restore({ copy })`, which
  `createSqliteAdapter` builds from an `openCopy`. The libSQL adapter opens its connections afresh
  after a statement waits past the busy timeout for another process's write: libSQL left such a
  connection inside a transaction no other one saw, which lost every later write when it closed and
  held the file's lock. The restore contract restores the stream and a read model's database each
  from another moment, proves strict reads, and hands `restore` the adapter a running app opened.
- f0a47a2: Hardening and cleanup from a review of the whole code base.
  
  Security. The Worker of `createWorker` knows only the app's own commands and queries: a name such as `constructor` or `toString`, which the route admitted and a plain lookup resolved to a function of `Object.prototype`, is a 404 like any unknown one. It refuses a body over `maxPayloadBytes`, `DEFAULT_MAX_PAYLOAD_BYTES` by default, with a 413 before reading it. An event or a delayed command whose handler or caller writes a sealed envelope itself, in any field, marked or not, is refused with a `ValidationError`: what the kernel reads is opened by its shape, so such a value could only read back as `null`, or not at all under the person's current key. The React Router middleware leaves alone a form that declares a length over a mebibyte instead of reading its `idempotencyKey` field from a copy, so an upload is never held twice in memory; a route that takes uploads keys its requests with the header.
  
  Performance. An append writes its events in as few statements as the engines allow instead of one per event, which on PostgreSQL held the advisory lock for one round trip per event. The scheduled-command worker asks the store when the next command is due before claiming, so an idle pass is one indexed read rather than a write; `nextDueAt` is answered by two new partial indexes instead of a scan of the table, which the Durable Object ran after every command. The dead-letter index covers the order `list` sorts by. Events without personal fields are read without a copy or a promise each. A process instance carries the view that loaded it instead of the view keeping every stream id it ever loaded, which grew for the life of the app.
  
  API. `Adapter.createStorage` takes no arguments: the `logger` it received was read by no adapter. `@bounda-dev/core/adapter/sql` exports `createSqlCheckpointStore` and `createSqlPersonalKeyStore`, the stores SQLite and PostgreSQL shared line for line, `insertEventsStatements` and `DEFAULT_TABLE_PREFIX`. An identifier over 63 characters, which PostgreSQL would cut in silence, is refused. The `GlobalStream` JSDoc says what the guide said: a personal field comes sealed.
- 8c5db7f: Keep the waits of the background personal-data work in the database, with the row they concern: a person the retention could not forget waits on their row in `bounda_persons`, a key the rotation could not rewrap on its row in `bounda_personal_keys`, and a failed forget-ledger reconciliation beside its cursor in `bounda_checkpoints`, each with when it ends and how many attempts failed in a row. Every instance skips what another holds, a restart backs off from where it was, instances failing in the same round wait for one hold instead of adding to it, and `nextDueAt()` names the end of the earliest wait. The waits come from one module, 30 seconds at first and twice as long after each failure up to an hour; a database that cannot keep a wait pauses the job in that instance, growing the same way. The rotation marks itself complete for the configured set of master keys, so `nextDueAt()` never reads the key table while nothing is left to rewrap and the passes read it once a minute across instances; changing the master keys reads it again, and the mark of a configuration no instance runs any more goes after ten minutes. Unwrapped keys are kept five minutes at most from the moment they were unwrapped: those past their time go at the next read of any key, and by a timer that does not keep a Node process alive, which a Durable Object never arms since it would keep the object awake. A forgotten person's key is dropped once the forget commits, whichever way they were forgotten, and the rotation no longer keeps the keys it unwraps. `Clock.after` takes `{ background: true }` for such waits. The `PersonStore` and `PersonalKeyStore` contracts gain `hold` and `nextHoldEnd`, a `hold` on each row, and `releasedBy` on their lists; both schemas gain `held_until` and `attempts` columns with an index for held rows.
- a91a160: Find and remove the copies of a tenant's key that a move to another tenant key store leaves behind, and make forgetting a tenant remove them.
  
  A tenant whose configuration moved it to another tenant key store left its record, its key wrapped under the master key, in the store it left: nothing listed or removed it, and a forgetting, which reaches only the named store, left that copy able to open the tenant's data.
  
  - `TenantKeyStore` requires `remove(tenant, expected)`, which removes a record only while it is still at the revision read. A store of your own from `defineTenantKeyStore` must add it; the SQL stores, memory, KV and the keeper Durable Object have it.
  - `inspectTenantKeys({ config, env, tenant, tenants })` reads every tenant key store the configuration can name, writing nothing: the tenants whose key, in any store, is under a previous master key, every copy of a tenant's record in a store its configuration does not name, judged against the named store, and what could not be read. `bounda tenant-key status` prints it, and exits with `2` while a store cannot be read or a forgotten tenant's key has a copy left: a view across stores that watches a rotation of the master key in Node before `rewrap-master` runs.
  - `removeStaleTenantKeys({ ..., only, despiteLostKeys })` and `bounda tenant-key remove-stale [tenants...] [--despite-lost-keys]` remove those copies once the named store holds every key the copy holds, or the tenant's forgetting. The only copy of a key is never removed, one holding keys the named store lacks only when told, one in a store only each tenant's own writer writes (KV) never, and one in what proves to be the named store itself, told apart only as two definitions, never.
  - `createApp({ project })` takes the whole project, as `boot()` now passes it (`boot({ tenants })` names the tenants with a configuration given directly): `forgetTenant` then removes every copy of the tenant's key the stores reach, and resolves `keyCopies` with those removed and those left, which calling it again tries again. `bounda forget-tenant` names each and exits with `2` while one is left. `TenantForgottenResult` gains `keyCopies`, `null` in an app without `project`.
- 5f03bd5: `app.status()` no longer rejects when a store it reads cannot be read: each part that cannot be read is logged once for the call as `a part of the status could not be read`, with its `part`, and comes back as `{ unreadable: true }` (`UnreadableStatus`), while every other part still comes back. This covers `restoresFound`, `lag`, `subscriberFailures`, `personalDataBackfill`, `forgetLedger`, `tenant`, `keyRotation`, `retention` and `recipients`, as the two purges already did; a database of `schema` that cannot be read is `{ database, unreadable: true }` (`UnreadableSchemaStatus`) beside the others. Narrow a part with `isUnreadable` before reading it; `unreadableParts(status)` names every part that could not be read, empty when the status is whole. `app.status().lag` is now `StatusLag`, `app.getLag()` without `personalDataBackfill`, which is the status' own part. `SubscriberFailureStatus.current` is `null` for an unresolved failure while its subscriber's position could not be read.
  
  `app.getLag()` no longer rejects when one subscriber's checkpoint cannot be read, its read model's own database down say: that subscriber is logged as `a subscriber's checkpoint could not be read` and comes back as `{ subscriber, unreadable: true, failing? }` (`UnreadableSubscriberLag`) in `subscribers`, and `maxLag` is then `null`, so a health check never takes it for caught up; a backfill that cannot be read is logged and `personalDataBackfill` is `{ unreadable: true }`. It still rejects when the stream itself, its head or the events past a checkpoint, cannot be read. The lag gauge leaves out only the subscribers it could not read, and a Durable Object with a checkpoint it cannot read tries again after its retry interval, while still waking at once for new events of the others.
  
  `bounda status` prints what it read, says `its store could not be read, see the logs` for each other part, names them on stderr, and exits `2`, as it did when nothing could be read, so a check alerts; with `--error-text`, failing to open the failures' text does the same, and their text is not read when their store could not be. It now also lists the failures of subscribers the app no longer runs, `no longer run`, which only `--json` showed. `bounda recipients` says so on stderr and exits `2` when the recipients cannot be read, and `bounda restored` says the count of restores could not be read back instead of failing.
- a8dd5f1: Bounda versions its own tables and migrates them forward when the app starts, so a column or a table a new version needs reaches a database an earlier one created. A new table, `bounda_migrations`, records one row per migration applied, for each scope: `storage`, `checkpoints` (also where read models live in a database of their own) and `forget-ledger` (where the ledger lives). A database already at the latest version costs one read on start and takes no lock: on SQLite and the Durable Object that replaces the statements every start used to run. One that is behind is migrated under the database's lock, an advisory lock on the schema on PostgreSQL, the write transaction on SQLite and libSQL (waiting past the busy timeout while another process migrates), the object on a Durable Object, one transaction per migration that records its version as it commits: instances starting together migrate once, and a failed migration leaves the versions before it. Each table prefix and each Durable Object keeps its own versions.
  
  A database that a newer version migrated is refused with `StorageSchemaTooNewError` (`STORAGE_SCHEMA_TOO_NEW`, with `scope`, `version` and `supported`), before anything is written: Bounda never takes a schema back. Tables from before 0.2.0 are refused with `ConfigurationError`.
  
  The first migration takes in a database created before the tables were versioned, by any version from 0.2.0 on, with its rows. It adds the columns its tables lack, drops the superseded dead-letter status index and creates what is missing, and fills what the new columns would have held:
  
  - On SQLite and the Durable Object, `bounda_person_rows` gets the references of every snapshot, remembered rejection, scheduled command and dead letter written before its triggers.
  - A dead letter resolved before `resolved_at` existed counts as resolved at its last failure, the latest time known before it, so the retention never keeps it past its term.
  - A dead letter written before errors were named gets `errorName` from the first line of its stack, `Error` without one, and its message and stack encoded as the store reads them. From such a database, `ProcessFailed` and `ScheduledCommandFailed` events name the error instead of quoting its text, and the inbox and scheduled commands drop the error text they kept in the clear.
  - A `PersonalDataForgotten` event recorded before it named its person and reason names them, with `reason: "requested"`, the only one there was.
  
  The app's own backfill still seals what was written before the personal data marks and fills `bounda_events.person` and the persons' activity, as before.
  
  For adapter authors, `@bounda-dev/core/adapter/testing` gains `storageSchemaContract`, and a `SqliteConnection` may give `isBusy` so a migration waits for another process's.
- 0b8aeee: A store may be kept in another jurisdiction than `storage` under a safeguard of chapter V of the GDPR. Every adapter, `masterKey`, `defineKeyWrapper`, `defineTenantKeyStore` and `defineForgetLedger` take `safeguard` beside `location`, one of the new `StoreSafeguard`s (`STORE_SAFEGUARDS`): `adequacy` (article 45), `standard-contractual-clauses`, `code-of-conduct`, `certification` (46(2)) or `binding-corporate-rules` (47), the article of each in `TRANSFER_ARTICLES`. `DataLocationOptions`, `StoreDefinitionOptions` and `MasterKeyOptions` are now types that take a `safeguard` only beside a `location`, and `placementOf` from `@bounda-dev/core/adapter` carries both into an adapter's definition. The app refuses to start, with `ConfigurationError`, on a read model, tenant key store, forget ledger or key wrapper kept in another location without a safeguard, on a safeguard where `storage` keeps the app's data, on `storage` itself or under a `storage` that declares no location, on a safeguard without a location, and on a `derogation`, which article 49 allows for occasional transfers alone. The record of processing gives every holder and record a `transfer` (`InventoryTransfer`: the safeguard and its article), `null` where `storage` is, and `bounda personal-data inventory` prints it, `tenant-keys, in ch, transferred under adequacy (article 45)`; each person's export, whole or streamed, lists in `transfers` (`ExportedTransfer`) the read models with personal data, the master key, the tenant key store and the forget ledger kept elsewhere, with their location, safeguard and article, as article 15(2) asks. On Cloudflare, `durableObjectTenantKeys` and `durableObjectForgetLedger` take a `jurisdiction` of their own with a `safeguard`, and a keeper answers each store's calls only in that store's jurisdiction, so a tenant whose key and ledger are kept apart has a keeper in each; `kvTenantKeys` and `kvForgetLedger` take a `location` together with a `safeguard` (`KvPlacementOptions`), and a KV store that names the objects' jurisdiction is refused, since KV holds to none.
- 90242e3: Export a person's data however long their history. `streamPersonalData(personId)` on every `BoundaClient` hands out the export a part at a time as it reads it, a page of records at most held at once: the header first (everything but the records, with `position`, the head of the stream when it began, and the read models whose rows follow), then each event, scheduled command, dead letter, subscriber failure, answer and read-model row, section by section. It resolves once the header is read, so a refusal rejects before anything is handed out. `personalDataExportJson(parts)` writes the parts as a `ReadableStream` of the same JSON document `exportPersonalData` answers, reading a part only when the stream is read; `exportPersonalData` is now built on the stream, and gains `position`. The export holds one view of the person: its events stop at `position`, every other store is read in pages by a key no write changes, and an export during which the person was forgotten, restricted, lifted or redacted rejects with `ConcurrencyError` once it has read everything. The access log records a streamed export when its reading ends, with how many records of each kind it handed out by then, as `ok`, `failed` or the new `cancelled` (`AccessOutcome`); the export's `detail` is never `null` any more. On Cloudflare `connect(stub).streamPersonalData` reads the object's export over RPC as a stream of its parts, stopped when the Worker stops reading. React Router adds `personalDataExportResponse(client, personId, init?)`, a streamed, uncached response a loader returns, also from `@bounda-dev/react-router/app`. `bounda export` becomes `bounda personal-data export <person> [--output <file>]`, which streams to standard output at the pace it is read, or to a file readable by its owner alone, moved into place only once whole. Adapters: `listByPerson` on the scheduler, the dead letter store and the idempotency store takes `{ person, after?, limit? }` and pages by key (`ListByPersonArgs`), and `personalDataExportContract` in `@bounda-dev/core/adapter/testing` checks a long export on an adapter's database.
- 539df77: A subscriber rests on the events it does not handle. A read model none of whose projections handles them, a policy runner or process runner none of whose handlers do, the retention, the forget ledger's outbox and a database's copy of who is restricted write nothing for those events, and nothing wakes for them: their checkpoint moves past them with the next batch that holds an event for them, or, once a whole batch (`runtime.dispatcher.batchSize`) of them is waiting, in one write. In a Durable Object, a command whose events only some subscribers handle no longer arms an alarm to move the others' checkpoints: an event no read model projects costs its own rows and one request, where it cost a checkpoint row, a `setAlarm` and a second request.
  
  `app.getLag()` reports a subscriber at rest at the head: `position` is how far it has handled the stream, its checkpoint or, when nothing between its checkpoint and the head is for it, the head, so a lag of 0 means nothing is left for it, not that its checkpoint is at the head. The stored checkpoint may trail the head by less than one batch. The lag gauge, `bounda status`, the alarm of a Durable Object and the wait of a process deadline for the process runner all read the same position.
  
  `snapshot.every` now snapshots a stream each time its version reaches a multiple of `every`, rather than once it gathered `every` events past its last snapshot, so the snapshot subscriber is given work only by the events at those multiples and writes nothing in between. The cadence is the same; a stream whose last snapshot was written off a multiple, or under another fingerprint, gets its next one at the next multiple at the latest.
- 8bed59c: The runtime's logs and spans no longer carry the text of an error, which may quote personal data a handler read and which logs and traces keep in the clear, out of `forget`'s reach. A failed span sets `error.type` and an `exception` event with `exception.type` and `bounda.error.code`, its status says the class and code, and neither `exception.message` nor `exception.stacktrace` is recorded; a log line names the error with `errorName` and `errorCode` next to the ids of what failed, and the lines that file a dead letter (`policy dead-lettered`, `process dead-lettered`, `scheduled command dropped`) carry `letterId`, which `app.deadLetters.get` opens; the lines of a retry name the error too. `SubscriberFailing` in `app.getLag()` replaces `message` with `errorName`, `errorCode` and `errorMessage`. Errors whose message Bounda writes from names and ids alone, such as `ConcurrencyError` or a dead letter not found, keep their message, never their stack. `runtime.telemetry.errorText: "include"` (`TelemetryConfig`, `ErrorText`) adds the message and the stack everywhere; `createTestApp` and the dev server of `@bounda-dev/react-router` default to it, `boot` takes `errorText` to override it, and the logger handed to port implementations follows it. `errorFields` logs an error under the same rule from code around the app. The CLI prints the class and code of the error a command fails on, and the message with `--error-text` or a configuration that includes it; what fails while the project loads is printed in full. The Cloudflare object and Worker log their failures the same way.
- ad7a558: Hand a tenant's data back to its controller, as article 28(3)(g) of the GDPR asks of a processor at the end of its service, before `forgetTenant` deletes it or instead of it. `exportTenant(tenant)`, on every client, streams every person (restrictions, recipients, categories held), every event up to the head, every scheduled command, dead letter, subscriber failure, remembered answer, read-model row and forget-ledger entry, every value opened and nothing held back, a page at a time, with the app's categories and the ports that return each one's data in its header, and ends with the count of each kind; it fails with `ConcurrencyError` when the stream moves while it reads, and is recorded in the access log as `exportTenant`. `tenantExportJsonLines` writes it as JSON Lines, `readTenantExport` reads it back and checks it is whole. A Durable Object streams it over RPC and `connect` types it; `tenantExportResponse` from `@bounda-dev/react-router` answers a route with the file; `bounda export-tenant <tenant> [--output <file>]` writes it and `bounda check-tenant-export <file>` checks it. Adapters gain `Scheduler.scan`, `DeadLetterStore.scan`, `PersonStore.scan` and `PersonalKeyStore.persons`, which page every record by a key no write changes, and `RecipientStore.disclosuresOfMany`, the disclosures of a page of persons in one read, and `ListAllIdempotencyRecordsArgs.after` may be given as `undefined`, read as absent; the in-memory stores page by code point, as the SQL stores do. PostgreSQL's storage gains migration 12, the indexes that compare those keys, and the remembered answers' keys, by bytes, so each page is read through an index rather than a sort of the whole table.
- 54553e6: A tenant's writes go behind a fence each store checks itself, in the same transaction as the write, so no instance writes past it however long ago it last read the tenant. `freezeTenant(tenant)` holds a tenant read-only and `unfreezeTenant(tenant)` lifts it, on every client, the Durable Object's RPC and React Router's included, and as `bounda freeze-tenant` and `bounda unfreeze-tenant`: every write of the tenant, a command, a forgetting, a restriction, a redaction, a disclosure, a rebuild, a rotation of its key, what the worker would write, rejects with `TenantFrozenError` (`TENANT_FROZEN`, a 423 from `createWorker` and `failure()`) and keeps nothing of it, while reads go on. The freeze raises the forget ledger's fence first, commits what the ledger recorded and the database does not hold yet, so a forgetting, restriction or redaction whose intention landed before it resolves as committed, then the database's, the tenant key store record's (`frozenAt`) and each read model's. Each instance waits with its background work while frozen, recording no failure, and goes on within `TENANT_CHECK_INTERVAL_MS` of the freeze being lifted; `getLag().frozen` says it, `nextDueAt()` is `null` meanwhile, and a Durable Object leaves its alarm unarmed. An app starting on a frozen tenant serves its reads and its export and does what a start writes once it thaws, every read seeing the recipients it declares as declared already. While the tenant key store's record says the tenant is frozen, a start and each pass raise again the fence of a database a copy restored by hand left open, and a forgotten tenant's database is settled again the same way. `app.status().frozenTenant` (`FrozenTenantStatus`: `{ frozenAt, whole }`) and a `frozen tenant` line of `bounda status` show it.
  
  Breaking: `exportTenant` refuses a tenant not frozen in every store, with `ValidationError`, so what it hands back under article 28(3)(g) is one cut of every store that no write changed while it read. The format is `version` 2: the header adds `frozenAt` and `reached`, how far in the stream each read model's rows and the forget ledger's copy of it got (`TenantExportReached`). `readTenantExport` reads version 2 alone.
  
  Forgetting a tenant raises the same fences, `forgotten` and for good, before it settles the database: a write of an instance that has not heard of the forgetting, its forget ledger's appends and raised marks included, never lands after it nor after the ledger's clear, which raises the ledger's fence again first and leaves it in place; a disclosure that raced the forgetting either landed first, and its recipient is told, or never reached its port. `forgetTenant` still forgets a frozen tenant.
  
  Breaking for adapters and ledgers of your own: `Storage` adds `fence`, a `TenantFenceStore`, and `forgotten()`, the same storage whose writes go through the fence of a forgotten tenant; `ReadModelStorage` adds `fence`, and `ReadModelTransactArgs` takes `forgotten`; `ForgetLedger` adds `fence`, which `append` and `raiseMark` check in the same atomic step as the write, which `clear` leaves, and whose `set` resolves once the writes under way ended. `@bounda-dev/core/adapter` exports `TenantFence`, `TenantFenceState`, `TenantFenceStore`, `fenceError`, `nextFence` and `isFenceError`, `@bounda-dev/core/adapter/sql` `createSqlTenantFence`, and `@bounda-dev/core/adapter/testing` `tenantFenceContract`, which every adapter runs, beside new cases of `forgetLedgerContract`. The SQL adapters migrate: the checkpoints scope adds `<prefix>tenant_fence` (version 4), in the storage's database and every read model's of its own, and the forget ledger scope adds `<prefix>forget_ledger_fence` (version 8); on PostgreSQL every write takes an advisory lock shared, which raising a fence takes exclusive. `TenantKeyRecord` adds `frozenAt`. A Workers KV ledger keeps its fence under a key of its own, checked by the tenant's object, its one writer. `bounda restore` refuses a frozen tenant and keeps the fence the database holds whatever the copy's. A fence's refusal crosses a Durable Object's RPC as itself, `TenantFrozenError` or `TenantForgottenError`.
- 832b57f: Every tenant has its own key, between the master key and the keys of its persons and its database, kept in a tenant key store apart from the tenant's database, and `forgetTenant(tenant)` destroys it: nothing personal of the tenant opens again, in the database, in any backup of it, or in a Durable Object's point-in-time restore.
  
  - **Tenant keys.** `runtime.personalData.tenantKeys` names the store: an adapter pointed at another database (`sqlite({ path: "./keys/tenant-keys.db" })`, `postgresql({ url })`), a store from `defineTenantKeyStore`, or `kvTenantKeys({ binding })` from `@bounda-dev/cloudflare`. The master key wraps the tenant's key alone, so rotating it rewrites one record per tenant; `rotateTenantKey()` and `retireTenantKeys()` rotate the tenant's key, under which the worker rewraps every person's key and the database's. The database's key derives the blind indexes and now also seals snapshots' state and remembered answers at rest.
  - **Tenants on every host.** A Durable Object is the tenant its name says. In Node, `boot({ tenant })`, `BOUNDA_TENANT` or `--tenant` names it, `default` without any; the configuration may be a function of the tenant, `defineConfig(({ tenant }) => ...)`, and the React Router host on Node boots one app per tenant its `app/tenant.ts` names. A database is bound to its tenant, and a second database claiming the same tenant's key is refused.
  - **Forgetting a tenant.** `forgetTenant(tenant, { despiteLegalObligations })`, or `bounda forget-tenant <tenant> --yes`, destroys the key first, then marks the database, appends `TenantForgotten` to `bounda:<tenant>` and deletes every key, snapshot, remembered answer and read model row; every step runs again on a start, so a forgetting cut short finishes and a restored copy is forgotten again. The app then rejects every call with `TenantForgottenError` (`TENANT_FORGOTTEN`, 410 over HTTP) and only tells its recipients, through a sixth recipient handler, `onTenantForgotten`, which lists in pages the persons each port was sent data of.
  - **Testing.** `expectTenantForgotten` checks a tenant's forgetting; `createTestKeys()` gives test apps that open one database through several adapters the same keys. A test app needs no keys of its own.
  - **Rotating the master key reaches every tenant.** `rewrapTenantKeys({ config, env })`, or `bounda tenant-key rewrap-master`, rewraps the key of every tenant the store holds, their apps running or not, and exits with `2` while one is left; `listTenantsUnderPreviousMaster` names them. On Cloudflare, `createWorker`'s `scheduled` wakes each object still under a previous master key, through its new `wake()`, so the object rewraps its own record. `rewrap-master`, or the Worker's schedule, says when no tenant is left under the previous master keys and they can go; an app says so of its own tenant alone.
  - **A bound on tenants' apps in Node.** The React Router host keeps at most `tenantApps.max` apps (`DEFAULT_TENANT_APPS`), stopping the one served least recently once its requests have ended, and stops an app without a request for `tenantApps.idleMs` (`DEFAULT_TENANT_IDLE_MS`); the `bounda()` plugin and `createBounda` take `tenantApps`.
  - **SQLite files encrypted under the tenant's key.** In an app with a key wrapper and a tenant key store, `sqlite({ path })` encrypts its file under a random key of the tenant's own, wrapped under the tenant's key and kept in its record, so forgetting the tenant leaves no copy of the file that opens, its read models' columns in the clear included; `encrypt: false` keeps it in the clear. A file in the clear, or under an earlier key, is encrypted in place when the app starts with it to itself, which a crash halfway through finishes at the next start; while another connection holds it, it opens as it is, the app says so, and its worker encrypts it through the app's own connection, every `FILE_ENCRYPTION_RETRY_MS`, once none other holds it; `app.status().files` and `bounda status` say which file is still `"clear"` or under an `"earlier"` key, `bounda rekey` encrypts them, exiting with `2` while one is still held, and `forgetTenant` refuses while a file is in the clear. Rotating the tenant's key gives each file a new key, which the app moves it under as soon as no other connection holds it, and retiring the older versions destroys a file's earlier keys only once the file is recorded under the key it moved under. The file key is the one key that leaves WebCrypto, as the text libSQL opens the file with, at that moment alone. `bounda migrate`, `forgotten` and `rebuild` open such files under the tenant's keys, and `withEncryptedFiles({ config, env, tenant, work })` does for a script of yours.
  - **What a forgotten tenant's engine keeps.** Once every recipient is told, an encrypted file's keys, kept under the master key until then, are destroyed, and the app runs on an empty database in memory; a Durable Object empties its storage. An app names, once as it starts, the fields marked `.personal({ clear: true })` in a database not encrypted under the tenant's key, whose copies keep them: on PostgreSQL for as long as a copy is kept, in a Durable Object's point-in-time history for 30 days.
  - **CLI.** `bounda forget-tenant`, `bounda tenant-key rotate|retire|rewrap-master`, and `--tenant` on every command that loads the project; `bounda status` prints the tenant's key.
  
  Breaking:
  
  - An app whose registry marks a field `personal` needs `runtime.personalData.keyWrapper` and `runtime.personalData.tenantKeys`, except over `memory()`, which brings a master key that can never be exported and a tenant key store in memory: it no longer keeps keys unwrapped. No key's raw bytes reach JavaScript, but once, when the worker rewraps a key from a database written before.
  - A recipient's port module exports `onTenantForgotten` too.
  - In an app with keys, a SQLite file is encrypted unless `encrypt: false`, and then opens only through the tenant's keys: a tool that reads it directly must go through `withEncryptedFiles`, and `expectForgotten` searches it through the adapter the app opened, `app.config.storage`. `migrateTables` takes `env` and `tenant`.
  - `Adapter` may bring an `encryptedFile`, which an app with keys opens it through, and the adapter that opens a `fileEncryption`; `AppStatus` gains `files`; `Storage` may bring a `discard()`, which empties a forgotten tenant's storage once its recipients are told; the tenant's record keeps its files' keys (`StoredFileKey`), and `restoreContract` checks that a copy restored under the app holds no column in the clear of a forgotten tenant.
  - `Adapter` gains `createTenantKeyStore()`, and `Storage` gains `tenancy`; a `TenantKeyStore` lists its tenants; `tenantKeyStoreContract` and `tenancyContract` from `@bounda-dev/core/adapter/testing` are the tests they pass.
  - The storage's migration 7 creates `bounda_tenancy` and deletes the snapshots, whose state was kept in the clear, and the answers remembered for rejections, whose message may quote what a caller sent. Existing keys are rewrapped under the tenant's key in the background.
  
  `create-bounda` projects configure a tenant key store for each runtime: `./keys/tenant-keys.db` with SQLite, `TENANT_KEYS_URL` with PostgreSQL, the `TENANT_KEYS` KV namespace on Cloudflare.
- 0f9300a: `expectForgotten`, `expectRedacted` and `expectTenantForgotten` work outside `createTestApp`, with nothing passed by hand. `createWitness()` from `@bounda-dev/core/testing` makes a witness for tests: given to `createApp`, `boot()` or `createBounda` from `@bounda-dev/react-router` as `witness`, it records what each app seals, what its read models keep, what it and its host log and the spans it starts, and the expectations take the app, a client of it, or the witness. `witnessObjects` from the new `@bounda-dev/cloudflare/testing` gives the Durable Objects of a class a witness, each object's persons apart, which the expectations take as the object inside `runInDurableObject`, searching its SQLite, the forget ledger its app keeps (in KV or elsewhere), its logs and its spans; its `hosts`, the Worker `createWorker` returns or React Router's `createBounda` on Cloudflare, log through it too, as any Worker does through the new `hostLogger`. A witness that watches apps of several tenants keeps each tenant's persons apart. An app given no witness records nothing.
  
  Spans are recorded per app, for the app's witness or its test app's, beside the tracer provider registered globally, which still receives every one, and without needing one: tests running in parallel see none of each other's spans, and the expectations always search them.
  
  Breaking for tests: `recordTelemetry()`, `TelemetryRecording`, `RecordedSpan`, `RecordedSpanEvent` and the `telemetry` option of the expectations are gone, since every app's spans are searched without them.
  
  `create-bounda` projects on Cloudflare declare `class Store extends createBoundaObject(...)`, so `wrangler types` gives `env.STORE` the object's own type, and test forgetting through `witnessObjects`, without taking an export first.
- 577040e: Personal keys can be kept out of reach of a copy of the database: `runtime.personalData.keyWrapper` wraps every person's key before the store keeps it, envelope encryption, and unwraps it when the runtime reads it. `masterKey({ from: "BOUNDA_MASTER_KEY", previous: [...] })`, from `@bounda-dev/core/config`, names the environment variables that hold the master key and the ones used before, each 32 random bytes in base64 (`openssl rand -base64 32`), read from the host's environment when the app starts (`process.env` in Node, the Worker's secrets in a Durable Object) and used with AES-KW through WebCrypto; a variable missing or malformed fails the start with `ConfigurationError`, naming the variable, never its value. `defineKeyWrapper` takes a `KeyWrapper` of your own (`kid`, `previous`, `wrap`, `unwrap`), such as one backed by a KMS. A key's fingerprint stays that of the raw key, so `forget` is still one transaction and the snapshot and idempotency stores compare fingerprints as before. Unwrapped keys are cached by fingerprint, but the person's row is read every time, so a `forget` on another instance takes effect at once. The worker rewraps, in batches on every pass, keys wrapped under a previous master key and keys kept unwrapped from before a wrapper was set, logs once when none is left so `previous` can go, and `nextDueAt` wakes a Durable Object for it without spinning on a key that fails. A key under an unknown id, or one that unwraps to another key, fails with `ConfigurationError`. Without a wrapper, keys are kept as before and the app warns at start when the registry marks personal fields; `createTestApp` needs nothing and warns nothing. `rebuildReadModel` takes `env` to build the wrapper, and `bounda rebuild` passes `process.env`. The key store gains `kid` on `StoredPersonalKey`, a `kid` column with an index in `bounda_personal_keys`, and `listWrappedUnder` and `rewrap`, with storage contracts. `create-bounda` generates a random master key for every new project, in `.env` on Node and `.dev.vars` on Cloudflare, both gitignored, with a `.dev.vars.example` that the Deploy to Cloudflare flow reads, and the generated configuration uses it.

### Patch Changes

- 7b8d68c: Declare the purposes the GDPR has rules for, and every exemption from erasure of article 17(3). A category in `app/personal-data.ts` takes `processedFor`, any of `direct-marketing`, `archiving-in-the-public-interest`, `scientific-or-historical-research` and `statistics`, and `erasureExemption`, `public-health` (17(3)(c)) or `archiving-research-or-statistics` (17(3)(d)), both checked by the generated types and at start; special data on `archiving-research-or-statistics` must name its purpose of article 89(1). `forget` now keeps, restricted, every category an exemption applies to: `legal-obligation` and, newly, `public-task` (17(3)(b)), special data on `public-health` or claiming it (c), a claimed `archiving-research-or-statistics` (d), and special data on `legal-claims` (e); never one on `consent`. A category kept that way cannot rest special data on `explicit-consent` nor be processed for `direct-marketing`. The export's and the record's categories state `processedFor` and `erasureExemptions`, with their point; the export's `rights` add `objection-to-direct-marketing` (21(2)) and `objection-to-research-or-statistics` (21(6)), and the objection of 21(1) now names its paragraph. `forget(person, { objection: true })` and `bounda forget --objection` forget after an upheld objection, recorded with `reason: "objection"`, which the forget ledgers keep: of a category an objection reaches only a legal obligation or legal claims keep anything, and what an earlier forgetting kept of it otherwise goes. `restrict` holds `objection-pending` only for what article 18(1)(d) covers, an objection under 21(1) while it is weighed: categories on `public-task` or `legitimate-interests` not for `direct-marketing`, or `default`; any other category, or the person as a whole while the app has one, is refused at runtime, and the types (`RestrictOptions`, `ObjectionPendingCategory`, `ObjectionPendingCategoriesOf`) refuse it too. The restriction basis `legal-obligation` is now `erasure-exemption`, which opens what any exemption kept. `forgottenReasonOf` from `@bounda-dev/core/adapter` reads back a stored reason for a ledger of your own.
- a23c237: A restore is counted exactly. A forgetting, restriction or redaction whose commit never came, because the process stopped or the transaction failed after its intention reached the forget ledger, was counted as a restore at the next start or periodic round, since the ledger held an entry the database lacked. The ledger now tells an intention from a commit: an intention reads `committed: false` until the commit returns, which appends it again as committed, as the stream's copy does after. Only a committed entry the database lacks counts as a restore, at a start, on a periodic round or before a freeze; an intention is applied again as asked and counts none. The tenth version of the SQL ledger's scope adds the column, every entry written before reading as committed.
  
  `restores.declare()`, what `bounda restored` and `app.restored()` run, counted a restore and then raised the ledger's mark, so a mark that failed after the count made a retry count the same restore twice. A declaration now raises the mark before it counts, so a mark it cannot raise fails it with nothing counted; it writes the count it moves to before counting, so one that fails part way is finished by the next declaration or start rather than counted again; and one made while the database stands exactly where handling the last restore left it, or after a start or `bounda restore` that counted the same restore, counts nothing more. A restore the forget ledger tells, from committed entries the database lost, is counted whatever the last restore left, unless another instance counted one since this instance last read. A copy taken while a declaration was under way is told by the ledger's mark, and counted as another restore.
  
  A start that found a restore, counted in place by `bounda restore` or from the ledger's mark, and then failed to read or raise the mark, returned no restore while taking it as handled, so the app never handled it. It now handles it, and compares the mark on a later check.
  
  Breaking for a ledger of your own: `ForgetLedgerEntry.committed` is `false` on an intention, and `append` must read an entry committed once it is appended without it, in the same call or a later one, whatever is appended after. `forgetLedgerContract` checks it.
- Updated dependencies [5174c9c]
- Updated dependencies [440b59c]
- Updated dependencies [3d6b1c3]
- Updated dependencies [d684538]
- Updated dependencies [49fc060]
- Updated dependencies [f4f8ff2]
- Updated dependencies [bdd70a1]
- Updated dependencies [348f3a9]
- Updated dependencies [fa65fd3]
- Updated dependencies [7e13ed5]
- Updated dependencies [1c0400e]
- Updated dependencies [f9fed30]
- Updated dependencies [84aee28]
- Updated dependencies [b70790f]
- Updated dependencies [bd58c11]
- Updated dependencies [904dab6]
- Updated dependencies [f4f8ff2]
- Updated dependencies [0f52cff]
- Updated dependencies [6adeb00]
- Updated dependencies [fa7f9b0]
- Updated dependencies [e6c5c5a]
- Updated dependencies [a601eef]
- Updated dependencies [61eda1d]
- Updated dependencies [a921e02]
- Updated dependencies [695fd86]
- Updated dependencies [5305d4b]
- Updated dependencies [ce25fcb]
- Updated dependencies [989e6b2]
- Updated dependencies [25f7e18]
- Updated dependencies [d6fcfcf]
- Updated dependencies [ab31398]
- Updated dependencies [d10e625]
- Updated dependencies [cb984e4]
- Updated dependencies [3b66793]
- Updated dependencies [0ff5bb7]
- Updated dependencies [5bbe14a]
- Updated dependencies [37eadd7]
- Updated dependencies [e33cf5f]
- Updated dependencies [952fdc4]
- Updated dependencies [85df8b5]
- Updated dependencies [1fbc08d]
- Updated dependencies [91c7482]
- Updated dependencies [bff6b98]
- Updated dependencies [b51db6f]
- Updated dependencies [ed15c4d]
- Updated dependencies [e787a49]
- Updated dependencies [9b9e897]
- Updated dependencies [dad9d13]
- Updated dependencies [7b8d68c]
- Updated dependencies [78c43e4]
- Updated dependencies [eac5efb]
- Updated dependencies [497e466]
- Updated dependencies [e6c5c5a]
- Updated dependencies [65cbb11]
- Updated dependencies [c813974]
- Updated dependencies [e5a837c]
- Updated dependencies [4e16bb6]
- Updated dependencies [cc94e6d]
- Updated dependencies [06bf84b]
- Updated dependencies [34cc2dd]
- Updated dependencies [4698b85]
- Updated dependencies [ca64361]
- Updated dependencies [92aabf4]
- Updated dependencies [065dc57]
- Updated dependencies [12b4b32]
- Updated dependencies [dc1bff1]
- Updated dependencies [5b9ff22]
- Updated dependencies [5490104]
- Updated dependencies [a098351]
- Updated dependencies [2eb1fe4]
- Updated dependencies [4d3275b]
- Updated dependencies [260e810]
- Updated dependencies [73331fe]
- Updated dependencies [31af3c1]
- Updated dependencies [3a370da]
- Updated dependencies [2aed715]
- Updated dependencies [d7e426a]
- Updated dependencies [a23c237]
- Updated dependencies [5ab4c40]
- Updated dependencies [46514e1]
- Updated dependencies [b865684]
- Updated dependencies [80779ce]
- Updated dependencies [0f02f97]
- Updated dependencies [89edf09]
- Updated dependencies [e0cd842]
- Updated dependencies [f0a47a2]
- Updated dependencies [cc35fd0]
- Updated dependencies [779afe8]
- Updated dependencies [a31be8c]
- Updated dependencies [1eec5c5]
- Updated dependencies [ddf7499]
- Updated dependencies [8c5db7f]
- Updated dependencies [b8e3aea]
- Updated dependencies [a91a160]
- Updated dependencies [5f03bd5]
- Updated dependencies [a8dd5f1]
- Updated dependencies [0b8aeee]
- Updated dependencies [90242e3]
- Updated dependencies [762966d]
- Updated dependencies [fbde721]
- Updated dependencies [539df77]
- Updated dependencies [8bed59c]
- Updated dependencies [a10f059]
- Updated dependencies [ad7a558]
- Updated dependencies [54553e6]
- Updated dependencies [832b57f]
- Updated dependencies [20de441]
- Updated dependencies [9a79852]
- Updated dependencies [0f9300a]
- Updated dependencies [577040e]
  - @bounda-dev/core@0.4.0

## 0.3.0

### Minor Changes

- 699bb9f: Personal data in events, forgotten by crypto-shredding. An event's `payload` receives `personal` and `person` next to `z`: `personal(schema)` marks a field as personal data, stored encrypted (AES-256-GCM through WebCrypto, on Node and in `workerd`) with a key of the person the event names, `person(schema)` marks the field that names them, and without it the aggregate's id does. `app.forget(personId)`, on every `BoundaClient`, deletes the key and appends `PersonalDataForgotten` to the stream `bounda:<personId>`, in one transaction: from then on every personal field of theirs reads as `null`, typed `T | null` in every handler. A read model that projects an event with personal fields must handle it from `projections/bounda/personal-data-forgotten.ts`, which the generator checks in `.bounda/types.ts`; a policy may react to it from `policies/bounda/`. The adapters keep the keys, with their fingerprints, in a new `personal_keys` table, `Storage` and `StorageTransaction` gain `personalKeys`, and the storage contracts cover it. The global stream shows the fields as stored, encrypted. A command that loaded a person's data before `forget` and appends after it fails with `ConcurrencyError` and is decided again, instead of writing their data back under the new key another command may have given them meanwhile: the state remembers the key each person's data was read under, and `AppendArgs` gains `persons` (`{ person, fingerprint }`) for this, which a store ignores. Snapshots and remembered rejections name the same and are written only while that key is still the person's; in PostgreSQL a GIN index on their `persons` lets `forget` find them without reading every row.
  
  A command's `payload` receives `personal` and `person` too (`CommandPayloadArgs`), for the commands that carry personal data: wherever the command is stored, scheduled with `delay`, retried or dead-lettered, its marked fields are encrypted with the key of the person it names, and its handler still receives them as the schema gives them, never `null`, since a command whose person is forgotten never runs. In the same transaction, `forget` cancels the person's scheduled commands and removes their dead letters, and `PersonalDataForgotten` names them in `cancelledCommands` and `removedDeadLetters`. A run already under way when `forget` comes writes nothing, dead letter included, and one sealed under a key its person no longer holds is dropped unrun. `app.deadLetters` shows a scheduled command's payload opened and refuses to retry one whose person was forgotten. `ScheduledCommand`, `ScheduleArgs` and `DeadLetter` gain `persons`, `Scheduler` and `DeadLetterStore` gain `forget(person)`, both tables a `persons` column (with a GIN index in PostgreSQL), and the storage contracts cover them.
  
  `readYourWrites(app)` waits for the read models after `forget` as it does after a command, so in a
  React Router app, which reads its own writes by default, the page a "delete my data" action
  redirects to no longer shows the person.

### Patch Changes

- Updated dependencies [c9bff07]
- Updated dependencies [85b68d2]
- Updated dependencies [699bb9f]
  - @bounda-dev/core@0.3.0

## 0.2.4

### Patch Changes

- @bounda-dev/core@0.2.4

## 0.2.3

### Patch Changes

- 1162dcd: A store's global stream can be read by position: `events.read({ after, limit })` returns the events
  committed after `after`, in position order, at most `limit` of them (100 by default, up to 1,000),
  the lifecycle events of processes included. Each comes whole, as it was stored: position, id,
  aggregate, type, payload, timestamp and metadata, the payload in the shape its `schemaVersion`
  names. Reading on from the last position returned never misses an event committed later. It is
  on every client: the app from `createApp`, `boot()` and `createTestApp`, `connect(stub)` on
  Cloudflare, where the Durable Object answers it as `readEvents`, and the `bounda` context of
  React Router.
- Updated dependencies [1162dcd]
  - @bounda-dev/core@0.2.3

## 0.2.2

### Patch Changes

- 5a5d5c4: A port implementation's `create` receives the name of the store the app serves as `tenant`, so an
  implementation that differs by tenant (a merchant account per venue, an API key per customer)
  picks its credentials when it is built. On Cloudflare it is the name the Durable Object was
  addressed by with `idFromName`; `createApp` and `createTestApp` take it as the `tenant` option;
  under `boot()`, with one store, there is none.
- Updated dependencies [5a5d5c4]
  - @bounda-dev/core@0.2.2

## 0.2.1

### Patch Changes

- 743a291: A Bounda object's `command` reads a missing `consistency` as `"read-your-writes"` without
  spelling the default out: no change in behaviour.
- @bounda-dev/core@0.2.1

## 0.2.0

### Minor Changes

- c673958: On Cloudflare the host decides read-your-writes, as in React Router: `connect(stub, { consistency })`
  and `createWorker({ consistency })` take `"read-your-writes"`, the default and the behaviour so
  far, or `"eventual"`, under which a command answers once its events are stored and the object's
  alarm brings the read models up to date right after; any other value throws
  `ConfigurationError`. The `Consistency` type moves to
  `@bounda-dev/core`; `@bounda-dev/react-router` no longer exports it.
- efcd4fb: A command declares how it may say no. Its module exports `rejections`, a function of the command
  and the state the handler saw to `{ Code: message }`, and its handler returns `reject("Code")`, or
  throws it: `reject` is in the handler's arguments only when the module exports `rejections`, and it
  only takes those codes. It returns the `DomainError` the caller gets, which now carries the code in
  `rejected`. A `DomainError` can no longer be built with `new`: its constructor takes a `Rejection`
  only `reject` makes. The `+types` of every command gain `RejectionsArgs`.
  
  In a policy or a process, `await commands.x()` resolves with the rejection instead of throwing it:
  `rejected` is `false` when the aggregate decided, or the code, typed by what the command declares,
  with its `message`, so compensating is `if (paid.rejected === "NotOpen")`, without `try/catch`. A
  rejection the handler does not look at changes nothing and the run goes on; it is logged and
  recorded on the command's span as the event `bounda.command.rejected`. Before, it failed the run
  for good. A scheduled command that is rejected when it runs is no longer dead-lettered either, nor
  recorded as `ScheduledCommandFailed`. The promise rejects only for a failure. Only what the command's own
  `reject` made is a rejection: a `DomainError` from anywhere else, such as another app's command,
  fails the command. A policy or process can no longer throw a `DomainError` to give up at once.
  `runUntilIdle()` returns the rejections that happened while it ran, in `rejections`, for tests to
  assert the ones they expect.
  
  A policy or process run now waits for every command it dispatched before it commits, awaited or
  not, within its time limit, and one that fails fails the run, even when the handler caught its
  error; one the handler withdrew with its own signal does not. Before, a command the handler did not
  await could be left out of the run, and its failure ended Node with an unhandled rejection.
  `bounda generate` refuses a port named `reject`.
  
  `app.commands` still throws the rejection, now with `rejected`. The `bounda.commands` counter
  counts a failure as `failed`, apart from a rejection. The Cloudflare worker's 409 and the error
  `connect` throws carry `rejected`, as does what `failure` from `@bounda-dev/react-router/app`
  answers in a React Router project from `create-bounda`, whose order rejects a second placement
  with `AlreadyPlaced`.
- 330ada1: The adapter packages lose their `adapter-` prefix: `@bounda-dev/adapter-sqlite` is
  `@bounda-dev/sqlite`, `@bounda-dev/adapter-postgresql` is `@bounda-dev/postgresql` and
  `@bounda-dev/adapter-cloudflare` is `@bounda-dev/cloudflare`. What they export does not change;
  replace the name in `package.json` and in the imports. Projects from `create-bounda` depend on the
  new names.
- dbc6876: One name per concept across the public API, the CLI and the stored rows.
  
  Breaking:
  
  - A dead letter is retried, not replayed: `app.deadLetters.replay(id)` is `retry(id)`, the status
    `replayed` is `retried`, and `bounda dead-letters replay <id>` is `bounda dead-letters retry <id>`.
    On Cloudflare, the client's `deadLetters.replay` is `deadLetters.retry` and the object's RPC
    method `replayDeadLetter` is `retryDeadLetter`. Replay is kept for reprocessing history.
  - "Subscriber" names only the group that keeps a checkpoint (`policies`, `processes`,
    `projection:<read model>`). The policy, process or scheduled command a dead letter or an inbox
    claim belongs to is its `handler`: `DeadLetter.subscriber` and the `subscriber` filter of
    `deadLetters.list` and `count` are `handler`, `bounda dead-letters list --subscriber` is
    `--handler`, `ClaimLostError.subscriber` is `handler`, and the `InboxLedger` store keys claims by
    `handler`. The `subscriber` column of the inbox and dead-letter tables is `handler`, and the
    `bounda.dead_letters` counter carries `bounda.handler` and `bounda.handler.kind` instead of
    `bounda.subscriber` and `bounda.subscriber.kind`, which stay on the dispatch span and the lag
    gauge.
  - A command dispatched with `delay` is a scheduled command everywhere: its dead letters have kind
    `scheduled` instead of `command` (`--kind scheduled` in the CLI and on the counter) and the
    command type as their `handler` instead of `scheduled:<CommandType>`, the event written when one
    fails for good is `ScheduledCommandFailed` instead of `CommandFailed`, and an invalid payload
    is reported for a "scheduled command".
  - `DeadLetterKind` no longer has `projection`: a projection never files a dead letter.
  - A dead letter that cannot be retried in the app as it now is (its policy, process or scheduled
    command is gone from the registry, its policy or process no longer handles the event, or its
    process instance failed on another step) is refused with the new `DeadLetterNotRetriableError`
    (code `DEAD_LETTER_NOT_RETRIABLE`) without running anything. A policy that no longer reacts to
    the letter's event used to run anyway, and a scheduled command that no longer exists was
    refused with `NotFoundError`.
  - `bounda dead-letters list` refuses a `--kind` or `--status` it does not know instead of listing
    nothing.
  - `consistency: "immediate"` in `@bounda-dev/react-router` is `consistency: "read-your-writes"`,
    still the default, and `createBounda` throws `ConfigurationError` for a value it does not know.
  - `processStreamId`, `ProcessStreamIdFunction` and `PROCESS_STREAM_PREFIX` are removed: nothing
    used them.
  - The storage no longer adds columns to tables an earlier version created, and
    `storageSchemaAdditions` is gone from `@bounda-dev/core/adapter/sqlite` and
    `@bounda-dev/sqlite`: a database created before this version has to be created again.
- b7e87c1: The public API keeps what an app, an adapter or another Bounda package uses, under names that do not clash.
  
  Breaking:
  
  - The storage an adapter opens is `Storage`, and a read model's is `ReadModelStorage` (they were `StoragePorts` and `ReadModelPorts`): "port" now only means the ports of an app.
  - `boot()` and `loadProject()` take `loadEnv: false` to skip `.env`, instead of `env: false`, which read like the environment `createApp` takes as `env`.
  - No longer exported:
    - `@bounda-dev/core`: `createEventBuilders`, `validateRegistry`, `streamId`, `parseDuration`, `uuidV7IdGenerator`, `PROCESS_EVENTS`, `SCHEDULED_COMMAND_FAILED_EVENT`, `ScheduledCommandFailedPayload` and the types that describe the modules inside the registry (`EventModule`, `CommandModule`, `ViewModule` and the like) or only help other types (`Simplify`, `HasPayload`, `InferPayload` and the like).
    - `@bounda-dev/core/config`: `selectImplementations`, `resolveConfig`, the `Resolved*` types but `ResolvedConfig`, the type of `app.config`, and `AdapterDefinition`, which `@bounda-dev/core/adapter` exports.
    - `@bounda-dev/core/adapter`: `isAdapter` and `isAdapterDefinition`.
    - `@bounda-dev/core/adapter/sql` and `@bounda-dev/core/adapter/sqlite`: what the adapters do not use. `/adapter/sqlite` keeps `createSqliteAdapter`.
    - `@bounda-dev/core/memory`: the factories of the single stores. `memory()` stays.
    - `@bounda-dev/cli`: everything but `generate`, `ConventionError`, `formatConventionError`, `formatWarnings` and their types. `GenerateReport` no longer carries the project `model` and the generated `files`.
    - `create-bounda`: everything; it is a command, with no library entry.
    - `@bounda-dev/sqlite` and `@bounda-dev/postgresql`: `storageTablesFor`, `storageSchemaStatements`, `StorageTables`, `resolve*Options`, the `DEFAULT_*` constants and the database types. Bounda creates and evolves its tables itself.
    - `@bounda-dev/cloudflare`: `durableObjectAdapter`, `createDurableSqlDatabase`, `nextWake`, `workersLogger`, `TENANT_HEADER` and `DEFAULT_TABLE_PREFIX`.
  
  Fixed:
  
  - An event builder takes what the event's payload schema takes as input, which the command pipeline validates when it stores the event. It used to demand the output, so a schema with a transform rejected a correctly typed call and a field with a default was required.
  - `ProjectionArgs.client` is typed as the `ReadClient` a projection receives, as a query's repository has it, instead of `unknown`.
  - JSDoc: test ports are by aggregate or read model; `ConfigurationError` says when it is thrown; the policy and process settings say what `timeout`, `retry` and `maxChainDepth` govern; `TestApp`, `BootArgs` and `MemoryAdapter` are documented.
- 9d6a57f: React Router runs on Cloudflare. With `storage: cloudflare()` and `@cloudflare/vite-plugin`, the
  `bounda()` plugin serves the app from the Worker: every loader and action reaches, through
  `connect`, the Durable Object of the tenant that `app/tenant.ts` names, with the plugin's
  `consistency`. Without that file the first request fails saying what to create.
  `@bounda-dev/react-router/cloudflare` exports `createBounda({ config, tenant })` and
  `TenantFunction` for a server module of your own.
  
  Breaking:
  
  - `createWorker` takes the configuration instead of a binding, and `tenantOf` is required:
    `createWorker({ config, tenantOf })`. The binding is `cloudflare({ binding })`, `"STORE"` by
    default, and the `x-bounda-tenant` header is no longer a default tenant: the Cloudflare project
    from `create-bounda` passes it as `tenantOf`.
  - `@bounda-dev/core` exports `BoundaClient`, what a request sees of an app wherever it runs, and
    `BoundaApp` extends it. `connect` returns one and `@bounda-dev/cloudflare` no longer
    exports its own; the `bounda` context of `@bounda-dev/react-router` holds one too, so a loader
    reaches `commands`, `queries`, `getLag()`, `deadLetters` and `rebuildReadModel`, but not the
    rest of `BoundaApp`.
  
  Also:
  
  - `@bounda-dev/core` exports `checkConsistency`, which throws `ConfigurationError` for a
    `consistency` other than `"read-your-writes"` or `"eventual"`: the check `createBounda`,
    `connect` and `createWorker` make, now in one place.
  - `failure()` goes by the error's `code`, so it answers the refusals a Durable Object sends back,
    which arrive as plain errors, as it answers a `ValidationError` or a `DomainError`.
  - `createBounda` from `@bounda-dev/react-router` imports `@bounda-dev/core/node` only when it boots.
  - Under the `bounda()` plugin in Node, a configuration that imports the Workers runtime, as
    `cloudflare()` does, fails the boot with a `ConfigurationError` that says to add
    `@cloudflare/vite-plugin`.
- 04e643b: `@bounda-dev/cloudflare` no longer exports `ConfigForObjectFunction`, the type of a
  function it never exported. The `createBounda` example and the React Router README no longer call
  a `payloadOf` helper that does not exist, and the `DomainError` JSDoc says what it does in a policy
  or a process: it is terminal, and the run is dead-lettered at once.

### Patch Changes

- 7b2f7a0: `connect()` checks a command's `signal` before calling the object and leaves it out of the call,
  since RPC cannot carry it, instead of failing to send the command. The worker answers
  `HANDLER_TIMEOUT` with 504.
- e7d0782: A port implementation can export `create` instead of a default, never both, to build the
  port when the app starts: a client, a pool, a secret. It receives `{ env, logger, clock }`, may be
  async and runs once per app: once per process under `boot()`, once per Durable Object, once per
  `createTestApp`. `env` is the host's environment: `process.env` after `.env` is loaded under
  `boot()`, the Durable Object's `env` on Cloudflare (typed as `Cloudflare.Env`, which
  `@bounda-dev/cloudflare` registers with `@bounda-dev/core/register`), and what a test
  passes as `createTestApp({ env })`, an empty object otherwise. `createApp` takes `env` as well;
  both require it when the registered environment is one an empty object does not satisfy, as
  `Cloudflare.Env` is, and some implementation of the registry exports `create` (`EnvSection`).
  `CreateAppArgs` and `CreateTestAppArgs` become type aliases.
  `app.stop()` calls `[Symbol.asyncDispose]` on what each `create` returned, after closing the
  storage and in reverse order; one that fails to close is logged and the rest still close. A
  default export is never closed.
  
  `create` is typed as `CreateImplementation<Port>`; `CreateArgs`, `CreateImplementation`, `AppEnv`
  and `EnvSection` are new public types, and
  `ImplementationModule` accepts either export. The registry check rejects a module that exports
  both or neither. Run `bounda generate` to update generated files.
- 6c504e1: Processes have deadlines, and a deadline is state. A field of a process `state` declared with
  `deadline()` is a moment the process acts at: a handler schedules it by setting it with
  `after("24h")`, moves it by changing it and cancels it with `null`, and `at-<field>.ts` runs when
  it comes due (`nextReminder` runs `at-next-reminder.ts`). `instant()` declares a moment the process
  only records. Both are `Instant`s, ISO 8601 strings in UTC; `asInstant` makes one for a test.
  `after()`, which every process handler now receives, counts from what triggered the handler, the
  event's time or the moment that came due, so a retry or a late run sets the same moment and a
  daily chain catches up in order after an outage. Each deadline comes due once per moment, the
  earliest first and the field name breaking a tie; none runs once the process has ended. A deadline
  waits, for at most ten worker rounds, until the process runner has handled the events stored
  before it, and `app.getLag()` counts the ones waiting in `waitingDeadlines`. A failing deadline is
  retried with the process's retry settings, and one that gives up fails the process and is
  dead-lettered as `deadline:<field>`; retrying it runs the deadline again. Commands a deadline
  sends start a new chain, so a repeated reminder never reaches `maxChainDepth`. Boot refuses a
  `deadline()` without its `at-` file and an `at-` file without its `deadline()`, naming the file.
  The `+types` of every process handler now checks what the handler returns against the state
  (`Process.ReturnCheck`), so a field of the wrong type, or a plain string for a deadline, no longer
  compiles.
  
  Breaking: the time-out handler is `at-timeout.ts`, typed `Process.DeadlineArgs`, instead of
  `on-timeout.ts` and `Process.TimeoutArgs`; `bounda generate` says so for a file left behind. The
  time-out now counts from the starting event's time. For code that does not come from
  `bounda generate`, `ProcessTimeoutArgs` is gone in favour of `ProcessDeadlineArgs`, and `ProcessStateArgs` gains
  `deadline` and `instant`. The process runner keeps one scheduler entry per instance,
  `bounda.ProcessDeadline`, in place of `bounda.ProcessTimeout`, and records
  `ProcessDeadlineReached` when a deadline comes due. For adapter authors, the `Scheduler` store gains
  `defer`, which hands a claimed command back without counting an attempt, and `schedule` takes
  `keepTimingOfSameCommand`, which leaves an entry that already holds the same command and context
  as it is, a pending retry included. The Cloudflare client's
  `getLag()` is typed with the new `AppLag`, `waitingDeadlines` included.
- 7282de6: In an app from `createTestApp`, `app.runUntilIdle()` moves the fixed clock to each retry waiting
  for its back-off, a policy's, a process handler's or a scheduled command's, until every failure
  has gone through or given up as a dead letter. What falls due on the way runs in order, and the
  clock goes no further than the last retry. A test of a provider that fails once no longer has to
  know the back-off and advance the clock by it.
  
  Breaking: `app.processUntilIdle()` is now `app.runUntilIdle()`, and its `ProcessUntilIdleOptions`
  and `ProcessUntilIdleResult` types are `RunUntilIdleOptions` and `RunUntilIdleResult`.
- a77e479: Tighten the JSDoc of the public API to what it guarantees, and correct the comments that no longer matched the code: `boundaMiddleware` is mounted with `export const middleware = [boundaMiddleware]`, `schemaVersion` follows the event's upcasts, and a superseded rebuild's abort does nothing.
- Updated dependencies [ec7d69c]
- Updated dependencies [c3ded62]
- Updated dependencies [1c7878b]
- Updated dependencies [c673958]
- Updated dependencies [7b2f7a0]
- Updated dependencies [fc92bad]
- Updated dependencies [6819eae]
- Updated dependencies [efcd4fb]
- Updated dependencies [81d48dd]
- Updated dependencies [d88b1a2]
- Updated dependencies [e0ec2ff]
- Updated dependencies [ad63276]
- Updated dependencies [6af2897]
- Updated dependencies [714ef6a]
- Updated dependencies [5e22e02]
- Updated dependencies [571eb2c]
- Updated dependencies [dbc6876]
- Updated dependencies [fe1a6a5]
- Updated dependencies [5fa2add]
- Updated dependencies [d3d2a06]
- Updated dependencies [7622ada]
- Updated dependencies [1ac519f]
- Updated dependencies [1228d71]
- Updated dependencies [e7d0782]
- Updated dependencies [0b936a1]
- Updated dependencies [65985a3]
- Updated dependencies [e3be6c6]
- Updated dependencies [f0a6b0a]
- Updated dependencies [c7d7662]
- Updated dependencies [009b569]
- Updated dependencies [c21ab25]
- Updated dependencies [75bdaca]
- Updated dependencies [ba8539d]
- Updated dependencies [247a8e6]
- Updated dependencies [6c504e1]
- Updated dependencies [6df2b66]
- Updated dependencies [3423cb5]
- Updated dependencies [eb83b61]
- Updated dependencies [13578e8]
- Updated dependencies [dbc6876]
- Updated dependencies [b7e87c1]
- Updated dependencies [0d485b7]
- Updated dependencies [6245cf3]
- Updated dependencies [9d6a57f]
- Updated dependencies [2333d09]
- Updated dependencies [5e22e02]
- Updated dependencies [66560ea]
- Updated dependencies [c59bad8]
- Updated dependencies [eed983b]
- Updated dependencies [1187b9e]
- Updated dependencies [b259625]
- Updated dependencies [7282de6]
- Updated dependencies [12ad8b1]
- Updated dependencies [1926a9e]
- Updated dependencies [d16ed30]
- Updated dependencies [71aa601]
- Updated dependencies [0f7fdb6]
- Updated dependencies [b3c906e]
- Updated dependencies [d522367]
- Updated dependencies [a77e479]
- Updated dependencies [04e643b]
  - @bounda-dev/core@0.2.0

## 0.1.0

### Minor Changes

- 774e68e: The first release out of alpha. Everything the alphas shipped is in, and from here the API changes
  only between minor versions, with every change that breaks something called out in this
  changelog, until 1.0.
  
  Bounda 0.1 is event sourcing and CQRS for TypeScript on one database: modules that export functions
  under `app/domain` and `app/read`, with every type generated by `bounda generate`; commands with
  optimistic concurrency; policies and processes that run once per event, with retries and dead
  letters; scheduled commands; read models whose projections apply every event exactly once and
  spread over instances, rebuilt without going offline; read-your-writes; SQLite, libSQL,
  PostgreSQL or one Cloudflare Durable Object per store; OpenTelemetry spans and metrics; a React
  Router integration and `create-bounda`. The alpha entries below have the details.

### Patch Changes

- Updated dependencies [774e68e]
  - @bounda-dev/core@0.1.0

## 0.1.0-alpha.9

### Minor Changes

- 62b62bc: Read-your-writes waits for your events, not for everything. A command's result now carries
  `eventTypes` and `position`, the place of its last event in the global stream, and
  `app.catchUpReadModels({ through: result })` waits only for the read models that project one of
  those types, only until they reach that position. A read model already there costs one checkpoint
  read; one behind is projected by the caller when no other process holds it, and when the worker
  is busy with it the caller reads its checkpoint again every 15 ms instead of queueing on its lock,
  so a web request no longer keeps a database connection waiting or projects other users' events.
  The wait runs outside the dispatcher's pass mutex, and it is bounded by
  `runtime.dispatcher.catchUp.timeout` (2 s): past it the command resolves anyway and a warning names
  the read models still behind. `readYourWrites`, and with it React Router's
  `consistency: "immediate"`, and the Durable Object's commands use it. `catchUpReadModels()`
  without arguments still catches every read model up.

### Patch Changes

- Updated dependencies [ff8a448]
- Updated dependencies [62b62bc]
  - @bounda-dev/core@0.1.0-alpha.9

## 0.1.0-alpha.8

### Minor Changes

- 2083e68: Projections apply every event exactly once, with any number of instances. Each batch now runs in
  one transaction on the read model's database that writes the rows and advances the checkpoint
  together, holding a lock named after the read model: `pg_advisory_xact_lock` on PostgreSQL, the
  single writer on SQLite and libSQL, the storage transaction in a Durable Object. Two bugs are gone
  with it: an instance that fell behind could apply an old batch over rows a faster instance had
  already moved past, leaving them wrong with no lag to show for it, and a batch redelivered after a
  projection threw halfway applied its first events twice, which counted twice in a projection that
  reads a row to update it. Background passes skip a read model another instance holds, so read
  models spread over the workers; `processUntilIdle`, `catchUpReadModels` and read-your-writes wait
  for it. Inside a batch, a projection's `client.raw` is the driver's transaction handle.
  
  A batch keeps its transaction open for at most the new `runtime.dispatcher.projectionBatchTime`,
  250 ms by default, and commits what it got through when it runs out.
  
  Rebuilds are exact too: every batch commits with its progress, so an interrupted rebuild resumes
  without projecting anything twice, and the swap sets the read model's checkpoint to the rebuilt
  position under the projection lock instead of only moving it back.
  
  A read model configured on a database of its own keeps its checkpoint and its rebuild progress in
  that database.
  
  Breaking for adapter authors: `ReadModelPorts` gains `checkpointStore` and `transact`;
  `ReadModelRebuild` gains `position`, `checkpointStore` and `transact`, and `commit` takes the
  subscriber and position; `CreateReadModelRebuildArgs` takes `progress` instead of `resume`;
  `SqlDatabase.write` hands its work a `SqlTransaction` that carries the driver's `raw` handle.
- 5d81066: Two rebuilds of the same read model no longer write at once. They used to share the shadow table
  and its progress, so the second could drop the table the first was filling, and either could swap
  in rows the other had half written. Opening a rebuild now claims the next generation of that read
  model under a lock, and every batch, the commit and the abort go ahead only while that generation
  is still the latest: the rebuild started last takes over, resuming where the other got when the
  code is the same, and the older one stops at its next step with the new `RebuildSupersededError`
  (`REBUILD_SUPERSEDED`) without writing or dropping anything. A rebuild whose process died needs no
  timeout to be replaced. `rebuildFencing` in `@bounda-dev/core/adapter` names the lock and the
  generation checkpoint for adapter authors.
  
  On Cloudflare, an alarm slice that another rebuild took over is logged at `info` as
  `bounda rebuild slice taken over by another rebuild` instead of as a failed slice, and is not
  retried as one: the rebuild that took over carries on.

### Patch Changes

- Updated dependencies [312cc35]
- Updated dependencies [664fdbd]
- Updated dependencies [2083e68]
- Updated dependencies [5d81066]
- Updated dependencies [312cc35]
  - @bounda-dev/core@0.1.0-alpha.8

## 0.1.0-alpha.7

### Patch Changes

- 76285dd: `npm create bounda` offers Cloudflare: a Worker with a Bounda Durable Object per tenant, the
  events, read models and scheduled work in the object's own SQLite. The adapter is documented at
  docs.bounda.dev/adapters/cloudflare.
- f7ce38a: A read model rebuild can run in slices and resumes where it stopped. `rebuildReadModel` and
  `app.rebuildReadModel` take `maxEvents` and answer `done`; the position reached is saved after
  every batch, keyed by a fingerprint of the read model's fields and projections, so an interrupted
  `bounda rebuild` picks up where it was unless the code changed, and `app.pendingRebuilds()` lists
  what is waiting. On Cloudflare the Durable Object runs the first slice in the request and the
  rest in its alarm (`eventsPerRebuildSlice`, 5,000 by default). Adapters gain `resume` and
  `pause` in their rebuild.
- 9d9b670: A Bounda Durable Object works the same on every compatibility date. Workers before the 2026
  dates drop an error's own properties on the way across RPC, so `createWorker` answered 500 for a
  domain error or an invalid payload; the object now answers each call with an outcome, and
  `connect` and `createWorker` throw refusals again with `name`, `message`, `code` and `issues`.
  A handler that throws is no longer reported as an unhandled rejection by workerd on those dates.
- Updated dependencies [f660eb7]
- Updated dependencies [f7ce38a]
- Updated dependencies [9d9b670]
  - @bounda-dev/core@0.1.0-alpha.7
