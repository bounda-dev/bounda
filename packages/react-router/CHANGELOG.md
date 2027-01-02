# @bounda-dev/react-router

## 0.10.0

### Minor Changes

- 94169f3: **Two tenants no longer share a database without you knowing.** The database of the events now keeps the name of its tenant in every project, not only in those that declare personal data, and an app of another tenant refuses to start on it. Before, a project that named a `tenant` per request with one configuration for all of them gave every tenant the same database, and each read what the others wrote.
  
  What may ask something of you:
  
  - If you name a tenant in code, with `boot({ tenant })` or the `tenant` of `boundaMiddleware`, `bounda.config.ts` has to be a function of the tenant: `defineConfig(({ tenant }) => ({ storage: sqlite({ path: `./data/${tenant}.db` }) }))`. With one configuration, `boot` fails, and so does each request on Node, saying so. If your app serves one tenant, leave `tenant` out and name it in `BOUNDA_TENANT`.
  - If you call `createBounda` from `@bounda-dev/react-router` with a `boot` of your own, pass on what it receives: `boot: (args) => boot({ ...args, registry })`. A `boot` that drops the tenant served everyone from the `default` tenant's app, and the docs showed one.
  - A tenant that already has a database keeps its name: under another, its database is refused.
  - If several tenants already share a database, the first to start keeps it. Bounda cannot tell their data apart.
  - `bounda --tenant` on a project with one configuration and no keys takes only the tenant an app has served, or the one in `BOUNDA_TENANT`.
  - A read model with a database of its own is not checked: make that database a function of the tenant too.
  - If you wrote your own adapter, `bind` of its `TenancyStore` replaces the row it holds when that one is of the same tenant and its `store` is empty, as an app without keys leaves it. `tenancyContract` checks it.
  
  The log also says why an encrypted SQLite file of another tenant does not open, where it only named the error.

### Patch Changes

- c4097a7: `@bounda-dev/core/host` holds what a package that ties Bounda to a web framework needs, whatever the framework:
  
  - `createHostedApps`, the apps a process serves its requests from, one for all or one per tenant. With `takeover: false`, a call serves the apps an earlier one under the same key runs instead of stopping them: for a framework that evaluates a module more than once per process.
  - `tenantOfRequest` and `actorOfRequest`, which tenant a request reaches and who makes it, and `actAs`, the client it is served with, acting as who the host names. A request whose tenant or actor cannot be named is recorded in the host log and refused.
  - `keyedClient`, whose commands carry a request's idempotency key, and `refusalOf`, the HTTP status that answers each refusal.
  - `personalDataExportResponse` and `tenantExportResponse`.
  - `nextWake`, when to run an app again on a host with no background loop, from what `runUntilIdle`, `nextDueAt` and the app's lag report, and `wakeLagOf`, which reads that lag.
  
  `@bounda-dev/react-router` and `@bounda-dev/cloudflare` now stand on it, and export and do what they did, but for one error: when `tenant` gives something that is no name, such as a whole session, it says its type and no longer quotes it.
- fdfe14f: **A project that serves several tenants runs under `react-router dev`.** When `bounda.config.ts` exported a function of the tenant, the dev server lost everything the function returned, the storage first, so every request failed. Each tenant now gets its own configuration there, as in a build.
- Updated dependencies [3a1c4e8]
- Updated dependencies [c03798c]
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
- Updated dependencies [fba4d6f]
- Updated dependencies [fb7f873]
- Updated dependencies [b919028]
- Updated dependencies [096796b]
- Updated dependencies [6f44582]
- Updated dependencies [92ead6e]
- Updated dependencies [08fcf26]
- Updated dependencies [1c70999]
- Updated dependencies [e49fc11]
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
- Updated dependencies [7742f39]
- Updated dependencies [89664a1]
- Updated dependencies [e39d778]
- Updated dependencies [1a00afe]
  - @bounda-dev/core@0.10.0
  - @bounda-dev/cli@0.10.0
  - @bounda-dev/cloudflare@0.10.0

## 0.9.0

### Patch Changes

- 1aac004: Every package says on npm what it is: a description that names event sourcing and CQRS, and keywords to find it by.
- 3d1a20d: **A backup restored while the app runs no longer brings anyone back through a command or pending work.** Queries already refused to answer from the copy. Commands did not: until the app noticed the restore, up to five seconds later, and for as long as the forget ledger could not be read, a command answered with the data of someone forgotten since, or handed it to a port. Their policies, processes and scheduled commands ran too, so they could be sent an email.
  
  - **A command that finds the restore** forgets again whoever the forget ledger says, reads again and goes on. The caller notices nothing.
  - **While the forget ledger cannot be read after a restore**, a command that concerns a person is refused with `RESTORE_UNRECONCILED`, which `createWorker` and `failure()` answer with a 503, and policies, processes and scheduled commands wait without spending an attempt. Everyone else's work runs once the ledger is back.
  - **A copy restored just as the app reads the forget ledger** has the ledger read from the start. The read under way could move the copy past the entry of someone it had brought back, who then stayed readable for good.
  - **An app no longer believes it was restored when it was not.** An event committed while the app checked could be taken for a restore: the background jobs started over, and pages answered with a 500 until they had. A form with an `IdempotencyKeyField`, or an app with a process, met it in a few of every hundred submissions.
  
  The check costs each command that concerns a person a few reads. A command that touches no personal data does none.
  
  [After a restore](https://docs.bounda.dev/guides/after-a-restore/#commands-and-pending-work) says what each part of the app does.
- Updated dependencies [08d3b21]
- Updated dependencies [e0988da]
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
- Updated dependencies [68b2f96]
- Updated dependencies [3d1a20d]
- Updated dependencies [8e419e5]
  - @bounda-dev/core@0.9.0
  - @bounda-dev/cli@0.9.0
  - @bounda-dev/cloudflare@0.9.0

## 0.8.0

### Minor Changes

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

- 6d1cbc6: **The docs inside `@bounda-dev/core` are small pages under six sections, each about one thing.** `docs/README.md` is their index. The links in new projects, and in the warning of an `app/entry.server.tsx` without `handleError`, point to the new pages.
  
  - **New:** a whole host on Node's own `http`, in `docs/guides/serving-requests.md`; every command, configuration key, error code and kind of file, each under its own heading, in `docs/reference/`; and the GDPR, article by article, in `docs/reference/gdpr/`.
  - **Limits that were not said,** in `docs/reference/limitations.md`, each with what to do about it: persons who share an id are one person, the id outlives a forgetting, a retention does not age each record, any event that names a person starts their retention again, it does not know of a legal claim of yours, an export leaves out what the person did as an actor, a forgotten category does not remember that a consent was withdrawn, and what someone who writes to the database around the app can do.
  - **Corrected** where they promised what the code does not do, about ports, events, the getting started project and the onboarding example.
- 27db942: **Whoever writes an adapter, or calls Bounda's functions on a configuration, says which privacy laws judge where its data is kept.** Those laws, and no longer the GDPR alone, say whether keeping a store somewhere is a transfer and what it rests on. An app that only declares its stores changes nothing.
  
  - **Breaking:** `checkPlacement`, in `@bounda-dev/core/adapter`, takes `laws`, required: the names of the laws the app is under. Add `laws: ["gdpr"]` to keep what it refused. An empty list is refused.
  - **Breaking:** an adapter definition's `check` is handed those names as its second argument, `check(config, laws)`: one that calls `checkPlacement` passes them on.
  - `AppDataLocationOptions`, in `@bounda-dev/core/adapter`, is `DataLocationOptions` for the laws of the project. An adapter of your own takes it to serve an app under several laws; under the GDPR alone, one typed with `DataLocationOptions` compiles as before.
  - `migrateTables`, `withEncryptedFiles`, `rewrapTenantKeys`, `listTenantsUnderPreviousMaster`, `listTenantsWithKeyCopies`, `listForgetLedgerTenants`, `inspectTenantKeys`, `listTenants` and `removeStaleTenantKeys` take `laws`, optional, and judge under the GDPR alone without it. `withEncryptedFiles` also takes the project's `registry`, as `removeStaleTenantKeys` did, and both read the laws there.
  - `privacyLawsOf`, in `@bounda-dev/core`, gives those names from a registry; `loadPrivacyLaws`, in `@bounda-dev/core/node`, from the project's `bounda.personal-data.ts`.
  - On Cloudflare, `boundaNamespace`, `tenantStub` and `createWorker` take `laws`, optional. `createWorker`, and `createBounda` from `@bounda-dev/react-router/cloudflare`, read them from their `registry` when they are given one.
  - A `bounda.personal-data.ts` without a valid `laws` stops every command that reads it: `bounda migrate`, `bounda rekey`, `bounda restore`, `bounda forgotten`, and those of `bounda tenant-key` and `bounda forget-ledger`.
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
  - @bounda-dev/cli@0.8.0
  - @bounda-dev/cloudflare@0.8.0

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
  - @bounda-dev/cli@0.7.0
  - @bounda-dev/cloudflare@0.7.0

## 0.6.1

### Patch Changes

- @bounda-dev/cli@0.6.1
  - @bounda-dev/cloudflare@0.6.1
  - @bounda-dev/core@0.6.1

## 0.6.0

### Minor Changes

- 6e7e0e2: `bounda generate` reads `formerly`, `merged` and `on` as literals declared alone in a top-level `const` statement of the module, `export const on = […]` or a `const` an export list names, in parentheses or after a type assertion such as `<const>` too, by a scanner that skips strings, comments, templates and regular expressions, ends a statement where TypeScript does, without semicolons too, and reads in time linear in the module's length, and refuses a declaration of one of them whose value is not such a literal, saying what it reads: a destructuring, a later declarator, a `let`, a `declare`d `const`, which exports nothing at run time, a local imported as a value, a re-export from another module, or an expression after `as` or `satisfies`; a type-only import or namespace of the name binds nothing, and nor does a destructuring that holds it as a key or in a default beside its declaration. What the module does with the literal after declaring it is not read, since the start holds the module to what the generator read, as below. `export * as helpers` exports `helpers` alone and is no longer read as hiding them. It takes an `<event>.upcast.ts` that exports `formerly` or `merged` without `upcasts`, next to an event or a retired one, lists a retired event's in the registry, and writes `UpcastsCheck` only for a module that exports `upcasts`. It holds `formerly` and `merged` to the rules the start holds them to, in the same words, and refuses one that is not written as an array of string literals, an upcast module that exports none of `upcasts`, `formerly` and `merged`, and an upcast module, a policy or a projection that re-exports with `export *`, which hides what it reads. A policy, a projection or a process handler named after a name in `merged` is refused, in the start's words, unless a policy or a projection exports `on`, and so is an `on` that names one: naming the type it was merged into instead would react to its every event, so the refusal says to fold the reaction into the one to that type when there is one, a process handler into the process's handler of it, or to make it tell the events apart by their payload and then name the type, which a process handler does by taking its name, never just to name it. A policy, a projection or a process handler named after a former name is typed with the event it became, and a process handler, a policy or a projection named after a former name of a retired event is refused, as is a second handler of one process for one event under another of its names. The handler of a policy or a projection that exports `on` is typed with each event `on` names, a union told apart by `type`, and the generated `<ReadModel>Forgetting` check goes by what each projection is handed: the events its `on` names, and for `bounda`, a projection handed `PersonalDataForgotten` by its `on` handles forgetting, while `personal-data-forgotten.ts` whose `on` leaves it out does not. `.bounda/types.ts` declares `ForgettingReadModel`, the read models one of whose projections is handed `PersonalDataForgotten` by the values of `on` the generator read, and `.bounda/register.d.ts` registers it as `forgettingReadModels`, so `defineConfig` asks for a forget ledger when the start does, for an `on` written without `as const` too. Two projections of one read model, or two policies of one aggregate differing only in the event their names end with, named after two names of one event and exporting no `on`, are refused, as two handlers of one process already are. **Breaking:** an `on` that is not written as a string literal or an array of them is refused, and so is one that names no event, an event more than once, or an event its aggregate, or the runtime for `bounda`, does not have, has retired, or had under that name before, saying the current one; a projection that exports `on` was typed by its file name, and a policy that exports `on` with every event of its aggregate, and both are now typed with what `on` names. `.bounda/registry.ts` records what the generator read of each `on`, `formerly` and `merged` beside the module, as `literals` on every aggregate and read model, `{}` where there is nothing to record, and the app refuses to start, with `ConfigurationError`, while a module exports anything else, saying `exports on = [...] but bounda generate read [...]: run bounda generate again if the module changed since it ran; otherwise declare on alone, as a literal of what the module exports, and change it nowhere`: a module changed since the generator ran, or that changes what it declares, no longer runs as nothing typed it. Once the start has compared them, the app builds its policies, projections and lineage, rebuilds included, from a frozen copy of what it compared, whatever the modules hold later. **Breaking:** every start, `boot()`, `createApp`, `createTestApp`, `rebuildReadModel`, the commands of the CLI, the React Router hosts and `createBoundaObject`, refuses a registry an older `bounda generate` wrote, without `literals` on every aggregate and read model, saying `.bounda/ was written by an older bounda generate: run bounda generate`; `checkGeneratedRegistry` from `@bounda-dev/core` is that check. A registry built by hand gives each aggregate and read model `literals: {}`, which the `Registry` type requires. The `bounda()` Vite plugin has Vite read the modules under `app/domain` and `app/read` and the registry as the last regeneration read and wrote them, and regenerates before Vite reloads a changed module, so `vite dev` never starts the app on an edit to `on`, `formerly` or `merged` the registry does not hold yet, even one saved while the generator runs; while a layout breaks a convention, the dev server keeps the modules and the registry of the last regeneration that succeeded; beside `node --watch`, the start such an edit refuses before `bounda generate --watch` catches up is followed by one that succeeds, with nothing to do.
- 84d5258: The store keeps a catalogue of the kinds of event it holds, `bounda_event_types` (aggregate type, type and schema version), which every append records in its own transaction and a storage migration fills from the events already there. An app checks it at start and refuses, with a `ConfigurationError` naming each, a store holding an event newer code wrote: a schema version past the one its module reads, or an event of the runtime's own a newer Bounda wrote. An event newer code writes while the app runs is refused by every read with the new transient `SchemaAheadError` (`SCHEMA_AHEAD`), naming the event and the version this code reads, and never read in a shape it was not written in: a command on its stream fails with it, which `@bounda-dev/react-router` and `@bounda-dev/cloudflare` answer with 503; a policy, process, recipient notice or scheduled command tries again every `dispatcher.backoff.baseDelay`, spending none of its attempts, and is never dead-lettered, whatever its retry says; each subscriber stops right before the event on its own, its lag naming it; a rebuild pauses, to go on once that code runs; `app.exportPersonalData`, a redaction, a restriction and `bounda forgotten` refuse it. An event of a kind no module reads that the catalogue held at start is read as stored, as before; one no Bounda writer recorded fails with a `ConfigurationError`. `EventStore` gains `types()`, which an adapter of your own implements, as `InboxLedger` gains `release()`, which settles a claim as failed and takes back the attempt it counted; `EventStore.reseal` takes, for each event, `from`, what the caller read it as, writes the event only while it still holds that, and resolves to the positions it left, so the backfill of personal data written before its marks never writes back an event another instance wrote again while it read it, in a newer shape or sealed, and reads it again on its next pass; inspection lists the catalogue as the `eventTypes` store. `RUNTIME_SCHEMA_VERSION` and `SCHEDULED_COMMAND_FAILED_EVENT` are exported, and an event named `ScheduledCommandFailed` is refused by validation and by `bounda generate`, since the catalogue could not tell it from the runtime's. A `SchemaAheadError` thrown inside a Durable Object reaches the Worker as itself, with every field. Deploy a change to an event's schema by rolling forward: an instance running the older code waits for the newer one instead of misreading what it wrote.

### Patch Changes

- Updated dependencies [d8faacf]
- Updated dependencies [7a44a09]
- Updated dependencies [e75c592]
- Updated dependencies [b10951d]
- Updated dependencies [8317557]
- Updated dependencies [909b802]
- Updated dependencies [909b802]
- Updated dependencies [43d07eb]
- Updated dependencies [120f830]
- Updated dependencies [8528602]
- Updated dependencies [c6de8bb]
- Updated dependencies [fe2864c]
- Updated dependencies [db9e13f]
- Updated dependencies [67c39f5]
- Updated dependencies [6e7e0e2]
- Updated dependencies [1db5e7b]
- Updated dependencies [6e7e0e2]
- Updated dependencies [8317557]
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
- Updated dependencies [c17bc17]
- Updated dependencies [8317557]
  - @bounda-dev/core@0.6.0
  - @bounda-dev/cli@0.6.0
  - @bounda-dev/cloudflare@0.6.0

## 0.5.0

### Minor Changes

- 2f318f2: `app/actor.ts` and `app/tenant.ts` are no longer convention files: who makes a request and which tenant it reaches are options of the middleware `app/root.tsx` mounts, `export const middleware = [boundaMiddleware({ actor, tenant })]`. `boundaMiddleware` is now a factory everywhere it is returned, by the `bounda()` Vite plugin, by `createBounda` in Node and by `createBounda` from `@bounda-dev/react-router/cloudflare`; mount `boundaMiddleware()` where `boundaMiddleware` was. `createBounda` no longer takes `actor` or `tenant`. On Cloudflare `tenant` is required, and `boundaMiddleware()` without one throws `ConfigurationError` when `app/root.tsx` loads rather than on the first request; an `actor` or a `tenant` that is no function is refused the same way. Mounting the factory itself, as `[boundaMiddleware]`, does not type-check, and fails the first request with a `ConfigurationError` saying what to mount. The plugin no longer looks for either file. New types: `BoundaMiddlewareFunction` and `BoundaMiddlewareOptions`. Projects from `create-bounda` on Cloudflare with React Router name their tenant in `app/root.tsx`.
- 3df9cf9: `app/personal-data.ts` becomes `bounda.personal-data.ts` and `app/audit.ts` becomes `bounda.audit.ts`, both at the project root beside `bounda.config.ts`, so `app/` holds only your code. Their exports and checks do not change. They have no `+types` folder: `bounda generate` writes their contracts into `.bounda/types.ts` as the `PersonalData` (`Categories`, `AutomatedDecisions`) and `Audit` (`OnPersonalDataAccess`, `OnHostRejection`) namespaces, imported with `import type { PersonalData } from "./.bounda/types"`, so the audit module gets a generated contract too. The generator no longer reads either file under `app/`: move them to the root. `bounda generate --watch` and the `bounda()` Vite plugin regenerate when either root file is added, changed or removed, and `create-bounda` scaffolds `bounda.personal-data.ts` at the root, with `bounda.*.ts` in `tsconfig.json`.

### Patch Changes

- Updated dependencies [2f318f2]
- Updated dependencies [3df9cf9]
  - @bounda-dev/core@0.5.0
  - @bounda-dev/cli@0.5.0
  - @bounda-dev/cloudflare@0.5.0

## 0.4.0

### Minor Changes

- 5174c9c: Record in the access log every erasure the runtime and an operator make: each prune of the forget ledger past `keepFor` (`pruneForgetLedger`: `pruneTenantForgetLedger` and `bounda forget-ledger prune`, now with `--actor`, the app's periodic reconciliation and the Cloudflare keeper's alarm), each pass of the retention of dead letters (`purgeDeadLetters`) and of subscriber failures (`purgeSubscriberFailures`) that removed any, `retireTenantKeys`, and the keys a reseal destroys (`reseal`). A tenant's forgetting is recorded once whatever process dies: the tenant key store keeps its record until the access log took it, and when the call that asked for it dies before recording it, the first instance that settles the forgetting once the call's claim ran out records it as that call's actor, `takenOver: true`. `ForgetLedger.prune` resolves to how many entries it removed; `pruneTenantForgetLedger` takes `logger`, `errorText` and `actor`, and resolves `entries`; `createBoundaKeeper` takes the app's `registry`; `forgetLedgerPruneLogOf` records the prunes of a store that prunes itself. The entries of a forget ledger that erases them on its own, as Workers KV does, are recorded as they are written, with when they go (`expireForgetLedger`), and so is what `bounda forget-ledger expire` (now with `--config`, `--registry` and `--actor`) and `expireKvForgetLedger` (now taking the app's `registry` and `env`) give each tenant's entries; `forgetLedgerExpiryLogOf` records it for a host of its own. The `registry` of `hostLogOf`, `removeStaleTenantKeys` and React Router's `createBounda` is typed `Registry`, so a generated registry without `app/audit.ts` is taken.
- 440b59c: Who did what, recorded on every event. `as(actor)` on every `BoundaClient`, the app, `createTestApp`'s app, the Durable Object through `connect` and the `bounda` context of React Router, answers the same client acting as that id: its commands carry it in `command.metadata.actor`, where the handler reads it, and every event they write carries it in `metadata.actor`, so the event store is an audit trail of who changed what. Reactions inherit it: the commands a policy or process dispatches from an event keep that event's actor, a scheduled command and a process deadline keep the one they were set with, and a dead letter's `retry` acts as whoever retries, or as the failed run without one; the retries `unrestrict` starts act as whoever lifted the restriction. `forget`, `restrict` and `unrestrict` record it on the events they append; forgetting after a retention names nobody. The actor is an id, never a name or an email: `as` takes a string of 1 to `MAX_ACTOR_LENGTH` (255) characters and throws `ValidationError` otherwise, and `checkActor` checks one ahead. Command spans carry it as `bounda.actor`. On Cloudflare every RPC method that acts takes the actor as its last argument, and `createWorker` takes `actorOf(request)` beside `tenantOf`. React Router binds the client from an optional `app/actor.ts` that exports `actor`, a function of the request (`ActorFunction`), and `createBounda` on Node and on Cloudflare takes the same function as `actor`; a client bound again with `as` keeps the request's idempotency key and reads its own writes.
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
- fa7f9b0: A person's export no longer hands them another person's data, as article 15(4) of the GDPR asks. The error text of a dead letter or a subscriber's last failure is now encrypted under everyone whose data the failed work read, not only the person its event or its process state names: those whose aggregates the commands a policy or process dispatched loaded, and those whose rows a projection read through its `table`. The letter names them in `readPersons`, as does the failure, so `listByPerson`, the export, a restriction, a redaction and the access log reach them, and forgetting any of them makes the text unreadable. A text or a remembered answer encrypted under someone besides the person comes out of their export as `null`, its record naming the field in `withheld` (`ExportedWithheld`: `field`, `reason: "rights-of-others"`, `article: "15(4)"`); `ExportedAnswer.idempotencyKey` and `outcome` are `null` then. `exportPersonalData(personId, { includeWithheld: true })`, and the same `PersonalDataExportOptions` on `streamPersonalData`, the Durable Object's RPC and `connect`, `personalDataExportResponse`'s `init` and `bounda personal-data export --include-withheld`, open those values, still marked, for the controller to weigh; the export's access record gains `withheld` and `includeWithheld`, and names the other persons whose data an opened value may quote. The record of processing lists the subscribers' last failures (`subscriber-failures`). Storage migration 11 adds `read_persons` to the dead letters and the subscriber failures on SQLite, libSQL, the Durable Object and PostgreSQL, indexed for `listByPerson`; the storage contracts cover it.
- 3b66793: Requests refused before the app serves them are audited in a host log, apart from the access log: one record per refusal, `{ at, tenant, reason, target, actor }` (`HostRejection`), with a reason from a closed set (`HostRejectionReason`): `no-route`, `method-not-allowed`, `payload-too-large` and `invalid-json` from the Worker of `createWorker`; `tenant-unresolved` and `actor-unresolved` when the host's tenant or actor function throws or names nothing; `actor-invalid` when `as` refuses the actor it named; `unknown-command` and `unknown-query` from the Durable Object; `tenant-forgotten` and `tenant-frozen` from the app itself, on every host. Ids and names alone: the route's pattern, never its path, body, headers or the error's message, and no actor once it was refused. `app/audit.ts` now exports `onHostRejection` (`OnHostRejection`) beside `onPersonalDataAccess`, and the app refuses to start without it; without `app/audit.ts` the records go to the host's logger at `info` as `request refused`. The refusal waits for the record and fails with what `onHostRejection` throws. `createBounda` in `@bounda-dev/react-router` and `@bounda-dev/react-router/cloudflare`, and `createWorker`, take the `registry` whose `app/audit.ts` receives it, which the `bounda()` Vite plugin and the `create-bounda` Worker pass; `createTestApp` takes `onHostRejection`; `app.tenant` (`BoundaApp`) names the tenant the app serves; `hostLogOf` records for a host of your own. The inventory lists the host log (`host-log`) beside the access log. The Worker now names a request's tenant and actor before it reads its body, so those refusals carry them. A Durable Object started on a forgotten tenant now refuses every command and query with `TENANT_FORGOTTEN`, where it answered `NOT_FOUND`; React Router's Cloudflare host refuses an empty tenant name, as its Node host does.
- 952fdc4: An app that names no tenant and one that names `default` are one tenant everywhere. The forget ledger kept the first under the empty name, so `bounda export-tenant default` handed back none of its entries, and `bounda freeze-tenant default` and `bounda forget-tenant default` fenced and cleared another partition than the one the app wrote. Every store, the forget ledger included, now keys an app that names no tenant by `DEFAULT_TENANT`, and the ninth version of the SQL ledger's scope moves what an earlier release kept under the empty name there, one entry, the higher mark and the stronger fence of each.
  
  Breaking: the tenant is a `string` wherever it is handed out. `CreateForgetLedgerArgs.tenant` and the `tenant` `defineForgetLedger`'s `create` receives are required; a port implementation's `create` (`CreateArgs.tenant`) and `onPersonalDataAccess` (`OnPersonalDataAccessArgs.tenant`) receive `DEFAULT_TENANT` for an app that names none, where they received no tenant, so an app started with `default` named, as the CLI starts one, builds the same implementations. An empty tenant name is refused: by `createApp`, `boot`, `rebuildReadModel` and `bounda migrate` with `ConfigurationError`, by React Router's `app/tenant.ts` as a name that is no non-empty string, and by `createWorker`'s `tenantOf` with a logged 500 that reaches no object.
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
- ca64361: Restriction of processing, the GDPR's article 18, built in. `restrict(personId)` on every `BoundaClient`, the app, the Durable Object through `connect` and the `bounda` context of React Router, writes the person's row in the new `bounda_persons` table and appends `ProcessingRestricted` to the stream `bounda:<personId>` in one transaction, resolving like a command, so `catchUpReadModels({ through })` and read-your-writes wait for the read models that handle it. From then on every command that touches the person, the one its payload marks with `person` or whose aggregate is the person, is refused with `ProcessingRestrictedError` (`PROCESSING_RESTRICTED`, `personId`) before it runs, or before it is scheduled; a `person` mark now counts on its own, without a `personal` field next to it, so an event that marks only `person` also names its person on `StoredEvent.person` and in the export, and is refused when that field is empty. A policy, process, deadline or scheduled command whose command is refused becomes a dead letter at once, with that code and the person, whether or not the event it handled names them. `unrestrict(personId)` appends `ProcessingRestrictionLifted` and schedules a run of the worker that retries those letters in order, each as `app.deadLetters.retry` would, so nothing waits on an operator; a letter that fails again for good is written again as that failure's, under the same id, and one that fails in a way worth retrying leaves the run to be retried. Restricting twice, or lifting without a restriction, appends nothing. `forget` and reading the person's data stay allowed. The generator takes `projections/bounda/processing-restricted.ts`, `processing-restriction-lifted.ts` and `policies/bounda/<action>-on-<event>.ts` for both events, typed `ProcessingRestrictedEvent` and `ProcessingRestrictionLiftedEvent`; handling them is optional. `createWorker` and `failure()` answer the refusal with a 409. The storage contracts cover the new `PersonStore` (`Storage.persons`) and `DeadLetterStore.listFailed`, on memory, SQLite, PostgreSQL and the Durable Object.
- 4d3275b: Rectification, article 16. `redact(personId, { events })` seals for good the fields named of the events named, each an event of the person's export, by `aggregateType`, `aggregateId`, `type` and `id`, with the `fields` marked `personal` to seal, typed per event type from the registry (`RedactOptions`, `RedactionTarget`, `RedactedFields`), the lifecycle events that carry a process's state included (`ProcessStateEventType`). In one transaction each value is opened under the person's key and sealed anew under a key made for the redaction and let go at once, so the field reads `null` from then on to every handler, upcaster, rebuild and the export; `PersonalDataRedacted` is appended to `bounda:<personId>` with the events, fields and categories it reached, never a value. The snapshots of those streams and the person's remembered rejections go, a scheduled command or a scheduled command's dead letter whose payload holds an old value goes, and an error text that quotes one is sealed for good. A field no key opens any more is left as it is, and nothing left to redact appends nothing. It is allowed while the person's processing is restricted. The export lists `redactions` and marks each event's `redacted` fields.
  
  A read model that projects an event type a redaction reached may hold what it derived from the old value without quoting it, so as it projects `PersonalDataRedacted` every personal field of the person's rows reads `null`, and the worker rebuilds it in the background, a few batches of `dispatcher.batchSize` events a pass, into a shadow the live table stays in place of until it catches up: a rebuild of it under way goes on, after a restart too, one that started before the redaction hiding the person's values in its shadow as well and another following it; its database keeps where the stream stood when its last rebuild started (`read-model:rebuilt:<name>`). A read model that projects an event with personal fields now says whose its rows are with `.person()`, or its view exports `holdsPersonalData = false` (`ViewModule.holdsPersonalData`) to state it keeps nothing of anyone's data, nor anything derived from it; one that does neither fails `.bounda/types.ts` (`ForgetsPersonalData`) and the app refuses to start with `ConfigurationError`, so no read model serves what it derived from a redacted value without the app having said so. One that states it is neither hidden nor rebuilt. Any other read model with personal fields writes `null` over each field of the person's rows that holds an old value, equal to it or quoting it. The old values wait for all of it, sealed under the person's keys, in a scheduler entry the worker completes once every read model and every rebuild under way has passed the redaction and every read model to rebuild was rebuilt from after it, read models on their own database included, making unreadable then what work running at the redaction wrote of an old value after it, a subscriber's last failure included. `Scheduler.get(dedupeKey)` and `SubscriberFailureStore.reseal` are new on every engine. A rebuild keeps its progress from its start, so a redaction waits for it.
  
  With a forget ledger a redaction is recorded before it commits (forget-ledger migration 6, `ForgetLedgerEntry.redaction`, `LedgerRedaction`) and redacted again by the reconciliation after a restore or a commit that never happened. `bounda redact <person> --from <file>` does it from the command line, the Durable Object and React Router's context forward it, and `expectRedacted` checks in a test that what a redaction made unreadable is read nowhere: every table as stored, every value a key still held opens, the logs, the spans and the forget ledger, rejecting too while the worker has not settled a redaction, since a read model to rebuild may still hold a copy derived from an old value.
- f0a47a2: Hardening and cleanup from a review of the whole code base.
  
  Security. The Worker of `createWorker` knows only the app's own commands and queries: a name such as `constructor` or `toString`, which the route admitted and a plain lookup resolved to a function of `Object.prototype`, is a 404 like any unknown one. It refuses a body over `maxPayloadBytes`, `DEFAULT_MAX_PAYLOAD_BYTES` by default, with a 413 before reading it. An event or a delayed command whose handler or caller writes a sealed envelope itself, in any field, marked or not, is refused with a `ValidationError`: what the kernel reads is opened by its shape, so such a value could only read back as `null`, or not at all under the person's current key. The React Router middleware leaves alone a form that declares a length over a mebibyte instead of reading its `idempotencyKey` field from a copy, so an upload is never held twice in memory; a route that takes uploads keys its requests with the header.
  
  Performance. An append writes its events in as few statements as the engines allow instead of one per event, which on PostgreSQL held the advisory lock for one round trip per event. The scheduled-command worker asks the store when the next command is due before claiming, so an idle pass is one indexed read rather than a write; `nextDueAt` is answered by two new partial indexes instead of a scan of the table, which the Durable Object ran after every command. The dead-letter index covers the order `list` sorts by. Events without personal fields are read without a copy or a promise each. A process instance carries the view that loaded it instead of the view keeping every stream id it ever loaded, which grew for the life of the app.
  
  API. `Adapter.createStorage` takes no arguments: the `logger` it received was read by no adapter. `@bounda-dev/core/adapter/sql` exports `createSqlCheckpointStore` and `createSqlPersonalKeyStore`, the stores SQLite and PostgreSQL shared line for line, `insertEventsStatements` and `DEFAULT_TABLE_PREFIX`. An identifier over 63 characters, which PostgreSQL would cut in silence, is refused. The `GlobalStream` JSDoc says what the guide said: a personal field comes sealed.
- 1eec5c5: What a command dispatched with an `idempotencyKey` answered is now the personal data of whom it concerns, sealed whole under their keys: the result or the rejection, with the fingerprint of the command's payload inside it. It is encrypted, one inside the other, under every key in force of the person the command touches, plus a key of each category its payload holds a value of, created when they hold none, and, for a rejection, under the keys of everyone whose data the state it was decided on held; an answer that concerns nobody stays under the database's key. Forgetting any category of anyone it names makes it unreadable everywhere, copies included, without finding it, so a rejection's message may quote anything the handler saw. The key the caller chose is sealed with it too, and the answer is filed under an HMAC of the key, under a key derived from the database's, so the store keeps no key in the clear.
  
  An answer is never deleted before its key expires: `forget`, a redaction, and a forgetting that commits beside the dispatch leave the key alone, its answer erased, and a dispatch under it rejects with the new `IdempotentAnswerErasedError` (`IDEMPOTENT_ANSWER_ERASED`, terminal) and runs nothing, so a late retry neither repeats the command nor brings back data the person had erased; React Router's `failure()` answers it with a 410. Replaying an answer is refused with `ProcessingRestrictedError` while a restriction covers anyone it names, unless the dispatch names a basis with `processRestricted`, which the access log records. The export lists the person's remembered answers in `answers` (`ExportedAnswer`), and its access record counts them. A field moved to another category seals the answers sealed under its old key under the new one too, instead of dropping them.
  
  The idempotency store keeps `{ key, answer, expiresAt, persons }`: `fingerprint` and `outcome` are gone, `answer` is opaque JSON (`StoredAnswer`) or `null` once erased, `put` records the key alone when a person it names no longer holds the key it names, `forget` erases instead of removing, and `listByPerson` and `reseal` are new. Storage migration 8, on SQLite and PostgreSQL, moves each fingerprint into its answer and drops the column; an answer kept before is found by its key in the clear and read as it was until it expires. `testAnswer` joins the adapter testing fixtures.
- 90242e3: Export a person's data however long their history. `streamPersonalData(personId)` on every `BoundaClient` hands out the export a part at a time as it reads it, a page of records at most held at once: the header first (everything but the records, with `position`, the head of the stream when it began, and the read models whose rows follow), then each event, scheduled command, dead letter, subscriber failure, answer and read-model row, section by section. It resolves once the header is read, so a refusal rejects before anything is handed out. `personalDataExportJson(parts)` writes the parts as a `ReadableStream` of the same JSON document `exportPersonalData` answers, reading a part only when the stream is read; `exportPersonalData` is now built on the stream, and gains `position`. The export holds one view of the person: its events stop at `position`, every other store is read in pages by a key no write changes, and an export during which the person was forgotten, restricted, lifted or redacted rejects with `ConcurrencyError` once it has read everything. The access log records a streamed export when its reading ends, with how many records of each kind it handed out by then, as `ok`, `failed` or the new `cancelled` (`AccessOutcome`); the export's `detail` is never `null` any more. On Cloudflare `connect(stub).streamPersonalData` reads the object's export over RPC as a stream of its parts, stopped when the Worker stops reading. React Router adds `personalDataExportResponse(client, personId, init?)`, a streamed, uncached response a loader returns, also from `@bounda-dev/react-router/app`. `bounda export` becomes `bounda personal-data export <person> [--output <file>]`, which streams to standard output at the pace it is read, or to a file readable by its owner alone, moved into place only once whole. Adapters: `listByPerson` on the scheduler, the dead letter store and the idempotency store takes `{ person, after?, limit? }` and pages by key (`ListByPersonArgs`), and `personalDataExportContract` in `@bounda-dev/core/adapter/testing` checks a long export on an adapter's database.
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

### Patch Changes

- 3e55cc4: Importing `@bounda-dev/react-router/app` without the `bounda()` Vite plugin fails before it loads `@bounda-dev/core` and `react-router`, which the helpers it re-exports need.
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
- Updated dependencies [ca37cdd]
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
  - @bounda-dev/cli@0.4.0
  - @bounda-dev/cloudflare@0.4.0

## 0.3.0

### Minor Changes

- 85b68d2: A command can be dispatched again without running twice: `commands.x(payload, { idempotencyKey })`
  remembers what the first dispatch under a key answered, in the same transaction as the events it
  stores, and every later dispatch with the same key, command, payload and `delay` answers the same,
  its rejection included, without running the handler; two racing for one key store the events once.
  The same key for another command, payload or `delay` rejects with `IdempotencyKeyConflictError`
  (`IDEMPOTENCY_KEY_CONFLICT`). A key lives `runtime.commands.idempotencyKeyLifetime`, 24 hours by
  default, in a new `bounda_idempotency_keys` table of every adapter, which the scheduled-command
  worker purges. `Storage` and `StorageTransaction` gain an `idempotencyStore`, with its contract test
  in `@bounda-dev/core/adapter/testing`. The React Router middleware gives every command of a request
  a key derived from the request's key and the command's name, `idempotencyKeyFor(key, name)`, so an
  action that dispatches two commands keys each apart, and `failure()` answers a conflict with a 422.
  The request's key is its `Idempotency-Key` header or, without one, the `idempotencyKey` field of the
  form it posts (urlencoded or multipart), read from a clone so the action still reads the body. A new
  subpath, `@bounda-dev/react-router/form`, has `createIdempotencyKey()` for a loader and
  `<IdempotencyKeyField value={key} />`, the hidden field, which takes a fresh key once the user edits
  the form, so a form corrected after a rejection is not a conflict. The package now declares `react`
  as a peer dependency. The in-memory adapter now answers, inside a transaction, the positions its
  events commit with, as the SQL adapters do.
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
  - @bounda-dev/cli@0.3.0
  - @bounda-dev/cloudflare@0.3.0

## 0.2.4

### Patch Changes

- Updated dependencies [a52ee3e]
  - @bounda-dev/cli@0.2.4
  - @bounda-dev/cloudflare@0.2.4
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
  - @bounda-dev/cloudflare@0.2.3
  - @bounda-dev/cli@0.2.3

## 0.2.2

### Patch Changes

- Updated dependencies [572fd06]
- Updated dependencies [5a5d5c4]
  - @bounda-dev/cli@0.2.2
  - @bounda-dev/core@0.2.2
  - @bounda-dev/cloudflare@0.2.2

## 0.2.1

### Patch Changes

- f405d5d: The `bounda()` plugin writes the paths of the registry and the configuration into the server
  module with `/`, as Vite expects them on every platform, and recognises a change under
  `app/domain` or `app/read` whatever separator the watcher reports, so it behaves the same on
  Windows.
- Updated dependencies [743a291]
- Updated dependencies [efeb59a]
  - @bounda-dev/cloudflare@0.2.1
  - @bounda-dev/cli@0.2.1
  - @bounda-dev/core@0.2.1

## 0.2.0

### Minor Changes

- c673958: On Cloudflare the host decides read-your-writes, as in React Router: `connect(stub, { consistency })`
  and `createWorker({ consistency })` take `"read-your-writes"`, the default and the behaviour so
  far, or `"eventual"`, under which a command answers once its events are stored and the object's
  alarm brings the read models up to date right after; any other value throws
  `ConfigurationError`. The `Consistency` type moves to
  `@bounda-dev/core`; `@bounda-dev/react-router` no longer exports it.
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
- 6245cf3: `react-router build` now bundles `bounda.config.ts` into the server build, next to the registry,
  and the built app reads `.env` from the directory it runs in. It used to keep the absolute path of
  the machine that built it, so a build deployed anywhere else answered every request with a 500,
  and it imported the configuration at runtime, so the file had to be shipped beside the build. In
  development an edited `bounda.config.ts` now reboots the app on the next request, and the
  generator runs once per build instead of once per environment.
  
  `boot()` and `loadProject()` take `importConfig`, a function that imports the configuration
  module after `.env` is loaded, for a bundler that has to see the import. `APP_MODULE_ID` is no
  longer exported from `@bounda-dev/react-router`.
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

### Patch Changes

- 64bf5d9: `failure` from `@bounda-dev/react-router/app` turns what a command throws into an action's answer:
  a `ValidationError` becomes a 400 with its `issues`, a `DomainError` a 409 with its code in
  `rejected`, and anything else is rethrown for the route's `ErrorBoundary`. Return it from the
  action's `catch`. `Failure`, the shape of that data, is exported from `@bounda-dev/react-router`.
  A React Router project from `create-bounda` imports `failure` instead of carrying its own copy in
  `app/errors.server.ts`, which it no longer has.
- a77e479: Tighten the JSDoc of the public API to what it guarantees, and correct the comments that no longer matched the code: `boundaMiddleware` is mounted with `export const middleware = [boundaMiddleware]`, `schemaVersion` follows the event's upcasts, and a superseded rebuild's abort does nothing.
- 04e643b: `@bounda-dev/cloudflare` no longer exports `ConfigForObjectFunction`, the type of a
  function it never exported. The `createBounda` example and the React Router README no longer call
  a `payloadOf` helper that does not exist, and the `DomainError` JSDoc says what it does in a policy
  or a process: it is terminal, and the run is dead-lettered at once.
- Updated dependencies [ec7d69c]
- Updated dependencies [c3ded62]
- Updated dependencies [5e22e02]
- Updated dependencies [1c7878b]
- Updated dependencies [7b2f7a0]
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
- Updated dependencies [330ada1]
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
- Updated dependencies [6d6a8b8]
  - @bounda-dev/core@0.2.0
  - @bounda-dev/cli@0.2.0
  - @bounda-dev/cloudflare@0.2.0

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
  - @bounda-dev/cli@0.1.0

## 0.1.0-alpha.9

### Patch Changes

- Updated dependencies [ff8a448]
- Updated dependencies [62b62bc]
  - @bounda-dev/core@0.1.0-alpha.9
  - @bounda-dev/cli@0.1.0-alpha.9

## 0.1.0-alpha.8

### Patch Changes

- 312cc35: When `createBounda` is called again in development, the next request boots the new app only once
  the one booted before has stopped. It used to boot at once while the previous app was still
  closing, so for a moment both held the storage. `dispose()` now resolves once every app booted
  under its key has stopped, including one a later `createBounda` is still stopping.
- 312cc35: Closing the dev server now waits for a regeneration the `bounda()` Vite plugin is running, and
  drops one still waiting for its quiet time. It used to let both go on, so the generator could
  write to the project after the server had closed.
- Updated dependencies [312cc35]
- Updated dependencies [664fdbd]
- Updated dependencies [2083e68]
- Updated dependencies [5d81066]
- Updated dependencies [312cc35]
- Updated dependencies [05da3fa]
- Updated dependencies [312cc35]
  - @bounda-dev/core@0.1.0-alpha.8
  - @bounda-dev/cli@0.1.0-alpha.8

## 0.1.0-alpha.7

### Patch Changes

- Updated dependencies [f660eb7]
- Updated dependencies [f7ce38a]
- Updated dependencies [9d9b670]
  - @bounda-dev/core@0.1.0-alpha.7
  - @bounda-dev/cli@0.1.0-alpha.7

## 0.1.0-alpha.6

### Patch Changes

- 19dbca5: Show the Bounda wordmark at the top of each package's README, served from the documentation site so
  it renders on npm as well as on GitHub.
- Updated dependencies [176975a]
- Updated dependencies [19dbca5]
- Updated dependencies [5000433]
  - @bounda-dev/core@0.1.0-alpha.6
  - @bounda-dev/cli@0.1.0-alpha.6

## 0.1.0-alpha.5

### Patch Changes

- 9be9de3: Document `npm create bounda@latest`. Without the tag, npx can reuse a `create-bounda` it cached
  earlier, and that older scaffolder pins the Bounda packages to the version it shipped with.
- Updated dependencies [43f0f96]
- Updated dependencies [01642b8]
- Updated dependencies [d8c06fa]
- Updated dependencies [02e45fd]
- Updated dependencies [789ac78]
- Updated dependencies [78f9b01]
- Updated dependencies [138ac4a]
  - @bounda-dev/core@0.1.0-alpha.5
  - @bounda-dev/cli@0.1.0-alpha.5

## 0.1.0-alpha.4

### Patch Changes

- 881e03d: Add the mutation score badge to each package's README, linked to its report on the Stryker
  dashboard.
- Updated dependencies [881e03d]
  - @bounda-dev/core@0.1.0-alpha.4
  - @bounda-dev/cli@0.1.0-alpha.4

## 0.1.0-alpha.3

### Patch Changes

- 9e26090: Document installing without a dist-tag. While every published version is a prerelease, changesets
  publishes to `latest`, so `npm create bounda@alpha` resolved to an older alpha than a plain
  `npm create bounda`.
- Updated dependencies [9e26090]
  - @bounda-dev/core@0.1.0-alpha.3
  - @bounda-dev/cli@0.1.0-alpha.3

## 0.1.0-alpha.2

### Patch Changes

- 3e75b91: Keep the package out of Vite's server externals so the `bounda()` plugin serves
  `@bounda-dev/react-router/app` when the package is installed from a registry. Vite matches
  `noExternal` against the package, not the subpath, so a pattern for the subpath alone left the
  real module to be loaded by Node, and every request failed with the "served by the bounda() Vite
  plugin" error. A workspace link is never externalised, which is why the examples in this
  repository worked.
- @bounda-dev/cli@0.1.0-alpha.2
  - @bounda-dev/core@0.1.0-alpha.2

## 0.1.0-alpha.1

### Minor Changes

- 2f9d007: First alpha.
  
  Bounda runs an event-sourced app from the files you write: aggregates, commands, events,
  policies, processes and read models under `app/domain` and `app/read`, wired by a generator that
  also writes every argument type. One database holds the events, the read models, the schedule and
  the dead letters.
  
  - `@bounda-dev/core`: the runtime. Commands append with optimistic concurrency, projections and
    policies run through a dispatcher with checkpoints and at-least-once delivery, processes are
    internal aggregates with time-outs, and queries compose. `boot()` for Node, `createTestApp()`
    for tests, an in-memory adapter and the ports to write your own.
  - `@bounda-dev/cli`: `bounda generate` reads the layout by file names alone and writes the
    registry, the types and a `+types` module next to every file. State is inferred from the `apply`
    functions when an aggregate has no `state.ts`.
  - `@bounda-dev/adapter-sqlite` and `@bounda-dev/adapter-postgresql`: storage on libSQL or
    PostgreSQL, safe for several processes on one database.
  - `@bounda-dev/react-router`: a Vite plugin and a middleware that boot the app once and hand it to
    every loader and action, reading its own writes by default.
  - `create-bounda`: `npm create bounda@alpha`, with a Node or a React Router project.

### Patch Changes

- Updated dependencies [2f9d007]
  - @bounda-dev/core@0.1.0-alpha.1
  - @bounda-dev/cli@0.1.0-alpha.1
