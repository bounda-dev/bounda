import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { planCheck, type Unit } from "./affected.ts";
import { readUnits } from "./workspace.ts";

const unit = (
  dir: string,
  dependsOn: readonly string[] = [],
  readBy: readonly string[] = [],
): Unit => {
  const name = dir.split("/").at(-1) ?? dir;
  return { dir, name, project: name, dependsOn, readBy };
};

const UNITS: readonly Unit[] = [
  unit("packages/core"),
  unit("packages/sqlite", ["core"]),
  unit("packages/kit"),
  unit("examples/shop", ["sqlite"]),
  { dir: "docs", name: "docs", dependsOn: [], readBy: ["core"] },
];

describe("planCheck", () => {
  it("tests a unit whose source changed and every unit that depends on it", () => {
    expect(planCheck(["packages/core/src/store.ts"], UNITS)).toEqual({
      kind: "affected",
      projects: ["core", "shop", "sqlite"],
    });
  });

  it("tests only the unit whose tests alone changed", () => {
    expect(
      planCheck(["packages/core/src/store.test.ts", "packages/sqlite/src/types.test-d.ts"], UNITS),
    ).toEqual({ kind: "affected", projects: ["core", "sqlite"] });
  });

  it("still reaches the dependents of a unit whose tests and source both changed", () => {
    expect(planCheck(["packages/sqlite/src/a.test.ts", "packages/sqlite/src/a.ts"], UNITS)).toEqual(
      { kind: "affected", projects: ["shop", "sqlite"] },
    );
  });

  it("tests the units that read a changed unit's files, but not their dependents", () => {
    expect(planCheck(["docs/src/content/docs/index.md"], UNITS)).toEqual({
      kind: "affected",
      projects: ["core"],
    });
  });

  it("tests nothing for files no check reads", () => {
    expect(
      planCheck(
        [
          "CONTRIBUTING.md",
          ".agents/AGENTS.md",
          ".claude/settings.json",
          ".changeset/quick-fox.md",
          ".github/workflows/ci.yml",
          "skills/bounda/SKILL.md",
        ],
        UNITS,
      ),
    ).toEqual({ kind: "affected", projects: [] });
  });

  it.each([
    "package.json",
    "pnpm-lock.yaml",
    "vitest.config.ts",
    "tsconfig.base.json",
    "scripts/check.ts",
    "packages/gone/src/index.ts",
  ])("runs the whole check when %s changed", (file) => {
    expect(planCheck(["packages/core/src/store.ts", file], UNITS)).toEqual({
      kind: "full",
      reason: `${file} is toolchain or root config`,
    });
  });
});

describe("readUnits", () => {
  const units = readUnits(resolve(import.meta.dirname, ".."));
  const named = (name: string): Unit | undefined => units.find((each) => each.name === name);

  it("finds the Vitest project of every package and example", () => {
    const tested = units.filter(({ dir }) => /^(packages|examples)\//.test(dir));
    expect(tested.length).toBeGreaterThan(0);
    for (const { dir, project } of tested) expect(project, dir).toBeDefined();
  });

  it("makes create-bounda depend on every published package its end-to-end test installs", () => {
    expect(named("create-bounda")?.dependsOn).toEqual(
      expect.arrayContaining([
        "@bounda-dev/core",
        "@bounda-dev/cli",
        "@bounda-dev/sqlite",
        "@bounda-dev/postgresql",
        "@bounda-dev/cloudflare",
        "@bounda-dev/react-router",
        "@bounda-dev/nextjs",
      ]),
    );
  });

  it("tests only core for a change to core's tests", () => {
    expect(planCheck(["packages/core/src/store.test.ts"], units)).toEqual({
      kind: "affected",
      projects: ["core"],
    });
  });

  it("tests every package that builds on core for a change to its source", () => {
    const plan = planCheck(["packages/core/src/index.ts"], units);
    expect(plan.kind === "affected" && plan.projects).toEqual(
      expect.arrayContaining([
        "core",
        "sqlite",
        "postgresql",
        "create-bounda",
        "docs",
        "example-storefront",
      ]),
    );
    expect(plan.kind === "affected" && plan.projects).not.toContain("test-containers");
  });

  it.each(["README.md", "examples/storefront/app/read/my-orders/view.ts"])(
    "tests create-bounda, which holds the READMEs to code that compiles, when %s changed",
    (file) => {
      const plan = planCheck([file], units);
      expect(plan.kind === "affected" && plan.projects).toContain("create-bounda");
    },
  );

  it("tests the CI scripts when they change", () => {
    expect(planCheck([".github/scripts/mutation/plan.ts"], units)).toEqual({
      kind: "affected",
      projects: ["ci-scripts"],
    });
  });
});
