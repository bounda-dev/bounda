---
"@bounda-dev/core": minor
"@bounda-dev/postgresql": minor
"@bounda-dev/sqlite": patch
"@bounda-dev/cloudflare": patch
---

**A backup taken with 0.8.0 or earlier no longer shows someone you forgot, inside another person's row.** When a projection writes into one person's row what it read of another, such as the name of whoever referred them, a read model says whom the value came from since 0.9.0. A backup from before lacks that, so restoring it showed the name of a forgotten person in that row until you ran `bounda rebuild`. Now the app rebuilds those read models by itself, and refuses reads of them with `READ_MODEL_RESTORING` until each is done.

- **Upgrading straight from 0.8.0 or earlier** does the same once, with every read model that has personal fields besides the person's id. A small one is rebuilt within its first read or two. A large one refuses reads until it is done, which takes as long as projecting its events: upgrade when that is acceptable. As for any upgrade, stop every instance of the previous version first.
- **A frozen tenant** is not rebuilt until it is unfrozen, and its reads and exports are refused with `TENANT_FROZEN` until then: upgrade before you freeze one.
- **On Cloudflare**, a read refused this way arms the object's alarm, which goes on with the rebuild.
- **If you already run 0.9.0**, nothing is rebuilt for you: that database no longer tells which rows are from before. If you upgraded it from an earlier version and never rebuilt its read models, run `bounda rebuild <read-model>` for each. A backup you took of it between the upgrade and that rebuild needs it too after a restore.
- **If you wrote your own adapter**, its `createReadModel` sets the checkpoint `unsourcedMark(name)`, from `@bounda-dev/core/adapter`, to 1 in the transaction that adds a `<field>__from` to a table that already had the `<field>__key`. `restoreContract` checks it. Its `rebuildReadModel` starts afresh when the shadow a paused rebuild left has other fields, which `readModelRebuildContract` checks.
