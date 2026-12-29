# Agent instructions

This is a [Bounda](https://bounda.dev) app: event sourcing and CQRS for TypeScript. Business logic
lives in small modules under {{moduleFolders}}, and a file's folder and name are its declaration.
{{#nextjs}}
The docs of Bounda write those folders as `app/domain/` and `app/read/`: here `app/` is only the
routes of Next.js, where a module named `route.ts` or `page.tsx` would become an address.
{{/nextjs}}

- **Read the docs of the installed version before writing a module; do not guess the API.** They
  are in `node_modules/@bounda-dev/core/docs/`: start at `README.md`, then
  `getting-started/core-concepts.md`, and `reference/conventions/index.md` for what every kind of file
  exports; `guides/project-layout.md` and `guides/read-models.md` show each one with an
  example.
- Every module imports its argument types from `./+types/<same file name>`. Run the `generate`
  script after adding, renaming or deleting a module. Never edit `.bounda/` or a `+types/`
  directory: both are generated.
- Mark every field of a payload, a process state or a view that can hold text as personal data
  (`personal`, with its category from `bounda.personal-data.ts`), as the person's id (`person`),
  or as neither (`notPersonal`), or `.bounda/types.ts` does not compile; `personal-data/marking.md`
  says how. `bounda personal-data inventory` prints the record of processing activities.
- Test through commands and queries, as `tests/` does, and run the `test` script.
