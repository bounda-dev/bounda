# Changesets

Every pull request that changes a published package adds a changeset:

```bash
pnpm changeset
```

All `@bounda-dev/*` packages and `create-bounda` are versioned together (`fixed` group) and published under the `latest` dist-tag. Until 1.0, a `patch` asks nothing of whoever installs it: no code to change, no command to run, no table of Bounda migrated, and the version before still runs on the same database. Anything else is a `minor`, which says whose app has to change and how; a `major` would jump to 1.0. Something new that asks nothing is a `patch`. CI refuses a patch that adds a migration. For a series of prereleases, `pnpm changeset pre enter <tag>` starts one and `pnpm changeset pre exit` ends it. Releases are cut by the `release.yml` workflow on `main` using npm trusted publishing; no token is stored in the repository. The workflow only runs while the repository variable `RELEASE_ENABLED` is `true`.
