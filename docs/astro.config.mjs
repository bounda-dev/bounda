import starlight from "@astrojs/starlight";
import { defineConfig, fontProviders } from "astro/config";
import starlightLlmsTxt from "starlight-llms-txt";
import starlightPageActions from "starlight-page-actions";
import { indexOf, plainMarkdown } from "./src/markdown-pages.ts";
import { SIDEBAR } from "./src/sidebar.ts";
import { analytics, DESCRIPTION, PROMPT, SITE, socialImage } from "./src/site.ts";

// The fonts of bounda.dev, with metric-matched fallbacks: the Latin subsets Google Fonts serves, kept
// here because a build that cannot reach Google goes on without them. Science Gothic is only ever
// set at 600, so it holds that one weight across the width axis it uses.
const LATIN = [
  "U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329",
  "U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD",
];

export default defineConfig({
  site: SITE,
  // Pages that moved keep their old address working, since links to them live outside the docs.
  redirects: {
    "/guides/how-it-runs/": "/concepts/how-it-runs/",
    "/guides/storefront-example/": "/examples/storefront/",
    "/guides/onboarding-example/": "/examples/onboarding/",
  },
  fonts: [
    {
      provider: fontProviders.local(),
      name: "Science Gothic",
      cssVariable: "--font-science-gothic",
      fallbacks: ["sans-serif"],
      options: {
        variants: [
          {
            src: ["./src/fonts/science-gothic-latin-600.woff2"],
            weight: 600,
            style: "normal",
            stretch: "100% 125%",
            unicodeRange: LATIN,
          },
        ],
      },
    },
    {
      provider: fontProviders.local(),
      name: "IBM Plex Sans",
      cssVariable: "--font-ibm-plex-sans",
      fallbacks: ["sans-serif"],
      options: {
        variants: [
          {
            src: ["./src/fonts/ibm-plex-sans-latin-italic.woff2"],
            weight: "400 600",
            style: "italic",
            unicodeRange: LATIN,
          },
          {
            src: ["./src/fonts/ibm-plex-sans-latin-normal.woff2"],
            weight: "400 600",
            style: "normal",
            unicodeRange: LATIN,
          },
        ],
      },
    },
    {
      provider: fontProviders.local(),
      name: "Red Hat Mono",
      cssVariable: "--font-red-hat-mono",
      fallbacks: ["monospace"],
      options: {
        variants: [
          {
            src: ["./src/fonts/red-hat-mono-latin-normal.woff2"],
            weight: "400 600",
            style: "normal",
            unicodeRange: LATIN,
          },
        ],
      },
    },
  ],
  integrations: [
    starlight({
      title: "Bounda",
      favicon: "/favicon.svg",
      logo: {
        light: "./public/wordmark-light.svg",
        dark: "./public/wordmark-dark.svg",
        replacesTitle: true,
      },
      description: DESCRIPTION,
      customCss: ["./src/styles/bounda.css"],
      head: [...socialImage(`${SITE}/og.jpg`), analytics],
      routeMiddleware: "./src/route-data.ts",
      // src/pages/404.astro keeps the sidebar and offers the search.
      disable404Route: true,
      components: {
        Head: "./src/components/Head.astro",
        Header: "./src/components/Header.astro",
        Hero: "./src/components/Hero.astro",
        PageTitle: "./src/components/PageTitle.astro",
        Pagination: "./src/components/Pagination.astro",
        Sidebar: "./src/components/Sidebar.astro",
        TableOfContents: "./src/components/TableOfContents.astro",
        MobileTableOfContents: "./src/components/MobileTableOfContents.astro",
        Footer: "./src/components/Footer.astro",
        ThemeSelect: "./src/components/ThemeSelect.astro",
        SocialIcons: "./src/components/SocialIcons.astro",
        MobileMenuToggle: "./src/components/MobileMenuToggle.astro",
        Search: "./src/components/Search.astro",
      },
      // starlight-page-actions writes each page's `.md`; its interface is replaced by
      // src/components/PageActions.astro. No `baseUrl`: with one it writes its own llms.txt over
      // starlight-llms-txt's.
      plugins: [
        // What only runs in a browser says nothing to a reader of text.
        starlightLlmsTxt({
          details: await indexOf(SITE),
          customSelectors: { all: ["[data-live]"] },
        }),
        starlightPageActions({
          prompt: PROMPT,
          actions: {
            chatgpt: true,
            claude: true,
            markdown: true,
            t3chat: false,
            v0: false,
            cursor: false,
            perplexity: false,
            githubCopilot: false,
          },
        }),
      ],
      sidebar: SIDEBAR,
    }),
    plainMarkdown(),
  ],
});
