export interface DocsPage {
  readonly slug: string;
  // What the sidebar calls the page, when its title is too long or only reads well on the page.
  readonly label?: string;
  // The pages that go deeper into this one, which links to each. The sidebar shows them only while
  // the reader is on this page or one of them.
  readonly details?: readonly DocsPage[];
}

export interface DocsGroup {
  readonly label: string;
  readonly pages: readonly DocsPage[];
}

export interface DocsSection {
  readonly label: string;
  // What a reader comes to the section for, on the docs' front page.
  readonly summary: string;
  readonly groups: readonly DocsGroup[];
}

// The map of the docs: the sections of the header, the groups of each one's sidebar and their pages,
// in order. The social cards, the front page and the docs pack of `@bounda-dev/core` read it too, and
// the pack fails on a page that is not here, so none ships without a place.
export const SECTIONS: readonly DocsSection[] = [
  {
    label: "Start",
    summary: "A project running in a minute, and the words the rest uses.",
    groups: [
      {
        label: "First steps",
        pages: [
          { slug: "getting-started" },
          { slug: "getting-started/core-concepts" },
          { slug: "guides/project-layout" },
          { slug: "guides/history-and-erasure", label: "History and erasure" },
          { slug: "guides/cancel-unpaid-orders", label: "Cancel an unpaid order" },
          { slug: "guides/one-database-per-tenant", label: "One database per tenant" },
          { slug: "guides/who-changed-what", label: "Who changed what" },
          { slug: "guides/restore-without-the-deleted", label: "Restore without the deleted" },
          { slug: "examples/storefront", label: "Storefront example" },
          { slug: "examples/onboarding", label: "Onboarding example" },
        ],
      },
    ],
  },
  {
    label: "Build",
    summary: "One page per kind of module, then how they change over the years.",
    groups: [
      {
        label: "Events and commands",
        pages: [
          { slug: "guides/events" },
          { slug: "guides/commands" },
          { slug: "guides/ports" },
          { slug: "guides/calling-the-outside-world" },
          { slug: "guides/idempotent-commands" },
        ],
      },
      {
        label: "Reading",
        pages: [{ slug: "guides/read-models" }, { slug: "guides/reading-the-stream" }],
      },
      {
        label: "Policies and processes",
        pages: [
          { slug: "guides/reacting-to-events" },
          { slug: "guides/policies" },
          { slug: "guides/processes" },
          { slug: "guides/deadlines-and-delays" },
          { slug: "guides/sagas" },
        ],
      },
      {
        label: "Testing and serving",
        pages: [
          { slug: "guides/testing" },
          { slug: "guides/serving-requests" },
          {
            slug: "guides/react-router",
            label: "With React Router",
            details: [{ slug: "guides/react-router-hosting" }],
          },
          {
            slug: "guides/nextjs",
            label: "With Next.js",
            details: [{ slug: "guides/nextjs-hosting" }],
          },
        ],
      },
      {
        label: "Changing what is stored",
        pages: [
          { slug: "guides/changing-events" },
          { slug: "guides/renaming-events" },
          { slug: "guides/merging-events" },
          { slug: "guides/retiring-events" },
          { slug: "guides/stored-state", label: "States and delayed commands" },
          { slug: "guides/renaming-aggregates", label: "Renaming aggregates" },
          {
            slug: "guides/testing-old-history",
            details: [{ slug: "guides/guarding-the-store" }],
          },
        ],
      },
    ],
  },
  {
    label: "Personal data",
    summary: "Seal it, forget it, export it, and prove it to whoever asks.",
    groups: [
      {
        label: "Declaring it",
        pages: [
          { slug: "personal-data", label: "Overview" },
          {
            slug: "personal-data/marking",
            details: [{ slug: "personal-data/marking-later" }],
          },
          {
            slug: "personal-data/categories",
            details: [
              { slug: "personal-data/laws-per-tenant" },
              { slug: "personal-data/changing-the-declaration" },
            ],
          },
          { slug: "personal-data/retention" },
          { slug: "personal-data/read-models", label: "In read models" },
        ],
      },
      {
        label: "What a person can ask",
        pages: [
          { slug: "personal-data/forgetting", label: "Forget me" },
          {
            slug: "personal-data/exporting",
            label: "Show me my data",
            details: [{ slug: "personal-data/what-an-export-holds" }],
          },
          {
            slug: "personal-data/correcting",
            label: "Correct it",
            details: [{ slug: "personal-data/how-a-correction-works" }],
          },
          {
            slug: "personal-data/restricting",
            label: "Stop using it",
            details: [{ slug: "personal-data/restrictions-and-restores" }],
          },
        ],
      },
      {
        label: "Proving it",
        pages: [
          {
            slug: "personal-data/access-log",
            details: [
              { slug: "personal-data/access-log-changes" },
              { slug: "personal-data/host-log" },
            ],
          },
          {
            slug: "personal-data/recipients",
            details: [{ slug: "personal-data/recipients-over-time" }],
          },
          { slug: "personal-data/transfers" },
          { slug: "personal-data/processing-record" },
          { slug: "personal-data/testing", label: "In your tests" },
        ],
      },
      {
        label: "When a tenant leaves",
        pages: [
          { slug: "personal-data/freezing-a-tenant", label: "Freeze it" },
          { slug: "personal-data/handing-back-a-tenant", label: "Hand its data back" },
          { slug: "personal-data/forgetting-a-tenant", label: "Forget it" },
        ],
      },
      {
        label: "Keys and backups",
        pages: [
          {
            slug: "personal-data/keys",
            details: [{ slug: "personal-data/rotating-keys" }],
          },
          {
            slug: "personal-data/forget-ledger",
            details: [
              { slug: "personal-data/ledger-entries", label: "What it records" },
              { slug: "personal-data/ledger-upkeep" },
              { slug: "personal-data/moving-the-ledger" },
            ],
          },
          { slug: "personal-data/restores" },
        ],
      },
    ],
  },
  {
    label: "Run",
    summary: "Pick a database, ship a change, rebuild, and know what broke.",
    groups: [
      {
        label: "Databases",
        pages: [
          {
            slug: "adapters",
            label: "Choosing one",
            details: [
              { slug: "adapters/tables", label: "The tables it creates" },
              { slug: "adapters/your-own" },
            ],
          },
          { slug: "adapters/sqlite" },
          { slug: "adapters/postgresql" },
          {
            slug: "adapters/cloudflare",
            details: [
              { slug: "adapters/cloudflare/keys", label: "Keys and the forget ledger" },
              { slug: "adapters/cloudflare/data-location", label: "Data location" },
              { slug: "adapters/cloudflare/http-api", label: "The HTTP API" },
            ],
          },
        ],
      },
      {
        label: "In production",
        pages: [
          { slug: "guides/deployment" },
          { slug: "guides/releasing" },
          { slug: "guides/rebuilding" },
          { slug: "guides/backups", details: [{ slug: "guides/after-a-restore" }] },
        ],
      },
      {
        label: "When something fails",
        pages: [
          { slug: "guides/dead-letters", label: "Dead letters" },
          { slug: "guides/reproducing-a-failure" },
          { slug: "guides/what-a-start-refuses" },
          { slug: "reference/observability" },
        ],
      },
    ],
  },
  {
    label: "Design",
    summary: "Why it works this way, what that costs, and what we turned down.",
    groups: [
      {
        label: "The runtime",
        pages: [
          { slug: "concepts/how-it-runs", label: "How it runs and scales" },
          { slug: "concepts/delivery-guarantees", label: "Delivery guarantees" },
          { slug: "concepts/event-store-as-outbox", label: "The store is the outbox" },
          { slug: "concepts/where-a-broker-goes", label: "Where a broker goes" },
          { slug: "concepts/read-your-writes", label: "Reading your own writes" },
        ],
      },
      {
        label: "Modelling",
        pages: [
          { slug: "concepts/sagas-policies-and-processes" },
          { slug: "concepts/rejection-or-event", label: "Rejection or event" },
          { slug: "concepts/deadlines-are-state" },
          { slug: "concepts/when-a-process-fails" },
          { slug: "concepts/projections-call-no-one", label: "Projections call no one" },
          { slug: "concepts/every-module-is-a-hexagon" },
        ],
      },
      {
        label: "A history that lasts",
        pages: [
          { slug: "concepts/ids-causation-and-correlation", label: "Ids and causation" },
          { slug: "concepts/long-streams", label: "Long streams" },
          { slug: "concepts/forgetting-in-an-immutable-log", label: "Forgetting in a log" },
        ],
      },
    ],
  },
  {
    label: "Reference",
    summary:
      "Every command, key, file and error, the GDPR by article, the UK GDPR, the Swiss FADP, the Brazilian LGPD and the Californian CCPA.",
    groups: [
      {
        label: "Look it up",
        pages: [
          {
            slug: "reference/cli",
            details: [
              { slug: "reference/cli/generate" },
              { slug: "reference/cli/operations" },
              { slug: "reference/cli/database" },
              { slug: "reference/cli/person" },
              { slug: "reference/cli/declaration" },
              { slug: "reference/cli/tenant" },
              { slug: "reference/cli/tenant-key" },
              { slug: "reference/cli/forget-ledger" },
              { slug: "reference/cli/shared" },
              { slug: "reference/cli/in-code" },
            ],
          },
          {
            slug: "reference/configuration",
            label: "Every key",
            details: [
              { slug: "reference/configuration/runtime" },
              { slug: "reference/configuration/personal-data" },
            ],
          },
          {
            slug: "reference/conventions",
            details: [
              { slug: "reference/conventions/aggregate" },
              { slug: "reference/conventions/reactions" },
              { slug: "reference/conventions/read-model" },
              { slug: "reference/conventions/root" },
              { slug: "reference/conventions/generated" },
              { slug: "reference/conventions/checks" },
            ],
          },
          { slug: "reference/errors", label: "Every error" },
          {
            slug: "reference/gdpr",
            details: [
              { slug: "reference/gdpr/principles", label: "Principles (5 to 10)" },
              { slug: "reference/gdpr/access", label: "Access (12 to 15)" },
              { slug: "reference/gdpr/erasure", label: "Erasure (17)" },
              { slug: "reference/gdpr/rights", label: "The other rights (16 to 22)" },
              { slug: "reference/gdpr/controller", label: "Your duties (25 to 39)" },
              { slug: "reference/gdpr/transfers", label: "Transfers (44 to 49)" },
            ],
          },
          { slug: "reference/uk-gdpr" },
          { slug: "reference/fadp" },
          { slug: "reference/lgpd" },
          { slug: "reference/ccpa" },
          { slug: "reference/versions" },
          { slug: "reference/limitations" },
        ],
      },
    ],
  },
];

export interface PagesOfFunction {
  (section: DocsSection): readonly DocsPage[];
}

// Every page of a section in reading order, each before the ones that go deeper into it.
export const pagesOf: PagesOfFunction = ({ groups }) =>
  groups.flatMap(({ pages }) => pages.flatMap((page) => [page, ...(page.details ?? [])]));

export interface NumberOfFunction {
  (place: { readonly page: number; readonly detail?: number }): string;
}

// A page's number in its section, from 1, as the ledger writes a position: `07`, and `07.2` for the
// second page that goes deeper into it.
export const numberOf: NumberOfFunction = ({ page, detail }) =>
  `${String(page).padStart(2, "0")}${detail === undefined ? "" : `.${detail}`}`;

const linkTo = ({ slug, label }: DocsPage) => (label === undefined ? { slug } : { slug, label });

// For Starlight, a page and its details are a group that nothing shows the label of: the first link
// of one is the page, as `positions.ts` reads it back.
export const SIDEBAR = SECTIONS.map(({ label, groups }) => ({
  label,
  items: groups.map((group) => ({
    label: group.label,
    items: group.pages.map((page) =>
      page.details === undefined
        ? linkTo(page)
        : { label: page.slug, items: [page, ...page.details].map(linkTo) },
    ),
  })),
}));
