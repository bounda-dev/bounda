---
title: Versions
description: What a patch and a minor version of Bounda may change before 1.0, which version gets fixes, and how you hear of a grave one.
---

Bounda is 0.x, and the number of a version says what installing it asks of you. The packages
are versioned together: install the same version of all of them.

| | A patch, 0.9.0 to 0.9.1 | A minor, 0.9.0 to 0.10.0 |
| --- | --- | --- |
| Your code | stays as it is | may have to change |
| Commands to run, such as a rebuild | none | the changelog lists them |
| Bounda's own tables | stay as they are | may be migrated when the app starts |
| Going back to the version before | install it again | may need the backup you took before |

A patch can also bring something new, as long as it asks nothing of you. A minor says in its
changelog whose app has to change and how.

## Upgrading

The range a new project has, `^0.9.0`, takes patches and no minor: `npm update` brings the patches of
0.9 and stops there. To take a minor, read its [changelog](https://github.com/bounda-dev/bounda/releases)
and take a backup, then install the new version of each package. Bounda refuses to start on tables that
a newer version migrated, as [Releasing a change](/guides/releasing/#schema) says.

## Fixes

- **They go into the latest version.** Earlier ones get none, so a fix that has to change something
  you wrote or stored reaches you in a minor.
- **A grave one does not wait for features.** One that repairs a loss or an exposure of personal data
  goes out in the next version, whatever else is ready.
- **You hear of it.** A version that repairs one comes with a
  [security advisory](https://github.com/bounda-dev/bounda/security/advisories), published once the
  version is on npm.

Bounda has one maintainer, so none of this comes with a deadline.

To report a security problem, use **Report a vulnerability** in the
[Security tab](https://github.com/bounda-dev/bounda/security) of the repository, not a public issue.
