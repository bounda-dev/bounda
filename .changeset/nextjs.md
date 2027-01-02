---
"@bounda-dev/nextjs": minor
"create-bounda": minor
---

**Bounda runs inside Next.js.** `@bounda-dev/nextjs` is a new package for the App Router of Next.js 16 or newer, with Turbopack or webpack. Wrap `next.config.ts` in `withBounda` and export a client from a module of your own with `createBounda`: Server Actions call its commands and Server Components its queries, typed from your modules. The domain goes in `domain/` and `read/`, beside `app/`, and `next dev` picks up what you change there without a restart. It also brings what a form shows when a command is refused, who acts in each request, several tenants, exports of personal data, and production logs without the message of an unexpected error. On Vercel, a one-line route wakes the app when something is due.

`npm create bounda@latest my-app -- --framework nextjs` starts a project on it, with SQLite or PostgreSQL. The one on PostgreSQL brings the route and the `vercel.json` that Vercel asks for.
