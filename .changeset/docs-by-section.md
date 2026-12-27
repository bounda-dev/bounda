---
"@bounda-dev/core": patch
"@bounda-dev/react-router": patch
"create-bounda": patch
---

**The docs inside `@bounda-dev/core` are small pages under six sections, each about one thing.** `docs/README.md` is their index. The links in new projects, and in the warning of an `app/entry.server.tsx` without `handleError`, point to the new pages.

- **New:** a whole host on Node's own `http`, in `docs/guides/serving-requests.md`; every command, configuration key, error code and kind of file, each under its own heading, in `docs/reference/`; and the GDPR, article by article, in `docs/reference/gdpr/`.
- **Limits that were not said,** in `docs/reference/limitations.md`, each with what to do about it: persons who share an id are one person, the id outlives a forgetting, a retention does not age each record, any event that names a person starts their retention again, it does not know of a legal claim of yours, an export leaves out what the person did as an actor, a forgotten category does not remember that a consent was withdrawn, and what someone who writes to the database around the app can do.
- **Corrected** where they promised what the code does not do, about ports, events, the getting started project and the onboarding example.
