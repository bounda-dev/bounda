export interface DocsPage {
  readonly slug: string;
  // What the sidebar calls the page, when its title is too long or only reads well on the page.
  readonly label?: string;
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
        ],
      },
      {
        label: "Examples",
        pages: [
          { slug: "examples/storefront", label: "Storefront" },
          { slug: "examples/onboarding", label: "Onboarding" },
        ],
      },
    ],
  },
  {
    label: "Build",
    summary: "One page per kind of module, then how they change over the years.",
    groups: [
      {
        label: "Deciding",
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
        label: "Reacting",
        pages: [
          { slug: "guides/reacting-to-events" },
          { slug: "guides/deadlines-and-delays" },
          { slug: "guides/policies" },
          { slug: "guides/processes" },
          { slug: "guides/sagas" },
        ],
      },
      {
        label: "The app",
        pages: [
          { slug: "guides/testing" },
          { slug: "guides/testing-old-history" },
          { slug: "guides/serving-requests" },
          { slug: "guides/react-router", label: "With React Router" },
          { slug: "guides/react-router-hosting" },
        ],
      },
      {
        label: "Changing what is stored",
        pages: [
          { slug: "guides/changing-events" },
          { slug: "guides/renaming-events" },
          { slug: "guides/merging-events" },
          { slug: "guides/retiring-events" },
          { slug: "guides/what-a-start-refuses" },
          { slug: "guides/stored-state", label: "Process states and commands" },
          { slug: "guides/renaming-aggregates", label: "Aggregates and processes" },
          { slug: "guides/guarding-the-store" },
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
          { slug: "personal-data/marking" },
          { slug: "personal-data/categories" },
          { slug: "personal-data/read-models", label: "In read models" },
          { slug: "personal-data/marking-later" },
          { slug: "personal-data/changing-the-declaration" },
        ],
      },
      {
        label: "What a person can ask",
        pages: [
          { slug: "personal-data/forgetting", label: "Forget me" },
          { slug: "personal-data/exporting", label: "Show me my data" },
          { slug: "personal-data/what-an-export-holds" },
          { slug: "personal-data/correcting", label: "Correct it" },
          { slug: "personal-data/how-a-correction-works" },
          { slug: "personal-data/restricting", label: "Stop using it" },
          { slug: "personal-data/restrictions-and-restores" },
          { slug: "personal-data/retention" },
          { slug: "personal-data/testing" },
        ],
      },
      {
        label: "Accounting for it",
        pages: [
          { slug: "personal-data/access-log" },
          { slug: "personal-data/access-log-changes" },
          { slug: "personal-data/host-log" },
          { slug: "personal-data/recipients" },
          { slug: "personal-data/recipients-over-time" },
          { slug: "personal-data/transfers" },
          { slug: "personal-data/processing-record" },
        ],
      },
      {
        label: "Keys",
        pages: [{ slug: "personal-data/keys" }, { slug: "personal-data/rotating-keys" }],
      },
      {
        label: "Tenants",
        pages: [
          { slug: "personal-data/freezing-a-tenant", label: "Freezing one" },
          { slug: "personal-data/handing-back-a-tenant", label: "Handing one back" },
          { slug: "personal-data/forgetting-a-tenant", label: "Forgetting one" },
        ],
      },
      {
        label: "Backups",
        pages: [
          { slug: "personal-data/forget-ledger" },
          { slug: "personal-data/ledger-entries", label: "What it records" },
          { slug: "personal-data/ledger-upkeep" },
          { slug: "personal-data/moving-the-ledger" },
          { slug: "personal-data/restores" },
        ],
      },
      {
        label: "The GDPR, article by article",
        pages: [
          { slug: "reference/gdpr", label: "What Bounda covers" },
          { slug: "reference/gdpr/principles", label: "Principles (5 to 10)" },
          { slug: "reference/gdpr/access", label: "Access (12 to 15)" },
          { slug: "reference/gdpr/erasure", label: "Erasure (17)" },
          { slug: "reference/gdpr/rights", label: "The other rights (16 to 22)" },
          { slug: "reference/gdpr/controller", label: "Your duties (25 to 39)" },
          { slug: "reference/gdpr/transfers", label: "Transfers (44 to 49)" },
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
          { slug: "adapters", label: "Choosing one" },
          { slug: "adapters/sqlite" },
          { slug: "adapters/postgresql" },
          { slug: "adapters/cloudflare" },
          { slug: "adapters/cloudflare/keys", label: "Cloudflare: keys and ledger" },
          { slug: "adapters/cloudflare/data-location", label: "Cloudflare: data location" },
          { slug: "adapters/cloudflare/http-api", label: "Cloudflare: HTTP API" },
          { slug: "adapters/tables", label: "The tables it creates" },
          { slug: "adapters/your-own", label: "One of your own" },
        ],
      },
      {
        label: "In production",
        pages: [
          { slug: "guides/deployment" },
          { slug: "guides/releasing" },
          { slug: "guides/rebuilding" },
          { slug: "guides/backups" },
          { slug: "guides/after-a-restore" },
        ],
      },
      {
        label: "When something fails",
        pages: [
          { slug: "guides/dead-letters", label: "Dead letters" },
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
    summary: "Every command, key, file name and error.",
    groups: [
      {
        label: "Commands",
        pages: [
          { slug: "reference/cli" },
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
        label: "Configuration",
        pages: [
          { slug: "reference/configuration", label: "Every key" },
          { slug: "reference/configuration/runtime" },
          { slug: "reference/configuration/personal-data" },
        ],
      },
      {
        label: "Files",
        pages: [
          { slug: "reference/conventions", label: "Every file" },
          { slug: "reference/conventions/aggregate" },
          { slug: "reference/conventions/reactions" },
          { slug: "reference/conventions/read-model" },
          { slug: "reference/conventions/root" },
          { slug: "reference/conventions/generated" },
          { slug: "reference/conventions/checks" },
        ],
      },
      {
        label: "Errors and limits",
        pages: [{ slug: "reference/errors" }, { slug: "reference/limitations" }],
      },
    ],
  },
];

export const SIDEBAR = SECTIONS.map(({ label, groups }) => ({
  label,
  items: groups.map((group) => ({
    label: group.label,
    items: group.pages.map(({ slug, label: name }) =>
      name === undefined ? { slug } : { slug, label: name },
    ),
  })),
}));
