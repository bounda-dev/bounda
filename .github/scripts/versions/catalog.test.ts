import { describe, expect, it } from "vitest";
import { oldestOf, useVersions } from "./catalog.ts";

const workspace = `packages:
  - packages/*

catalog:
  "@react-router/dev": 8.5.5
  "@react-router/node": 8.5.5
  next: 16.5.3
  # The oldest a project may have.
  react-router: 8.5.5

catalogs:
  docs:
    next: 14.0.0
`;
const use = (name: string, version: string): string =>
  useVersions({ workspace, requests: [{ name, version }], peerRanges: { next: ">=15.5" } });

describe("the oldest version a peer range takes", () => {
  it.each([
    [">=8", "8.0.0"],
    [">=15.5", "15.5.0"],
    [">=22.18.1", "22.18.1"],
  ])("of %s is %s", (range, oldest) => {
    expect(oldestOf(range)).toBe(oldest);
  });

  it.each(["^8.0.0", ">=15.5 <17", "workspace:*"])("is not guessed from %s", (range) => {
    expect(() => oldestOf(range)).toThrow(range);
  });
});

describe("the versions of the catalog", () => {
  it("changes the package asked for, and nothing else", () => {
    expect(use("next", "canary")).toBe(workspace.replace("  next: 16.5.3", '  "next": canary'));
  });

  it("takes the oldest from the peer range", () => {
    expect(use("next", "oldest")).toContain('"next": 15.5.0');
  });

  it("changes every package of a scope", () => {
    const text = use("@react-router/*", "8.0.0");
    expect(text).toContain('"@react-router/dev": 8.0.0');
    expect(text).toContain('"@react-router/node": 8.0.0');
    expect(text).toContain("  react-router: 8.5.5");
  });

  it("refuses a package the catalog does not have, or no peer range names", () => {
    expect(() => use("nuxt", "4.0.0")).toThrow("nuxt is not in the catalog");
    expect(() => use("react-router", "oldest")).toThrow("no published package has react-router");
  });
});
