import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { expect, it } from "vitest";

interface PackageRule {
  readonly matchPackageNames?: readonly string[];
  readonly groupName?: string;
  readonly groupSlug?: string;
  readonly automerge?: boolean;
}

const root = join(import.meta.dirname, "..");
const read = (file: string): string => readFileSync(join(root, file), "utf8");

// pnpm refuses to install while a patch names a version nothing takes, so in a group a patched
// package holds back every other update until someone makes its patch again.
it("keeps every patched package out of Renovate's shared groups, unmerged until its patch is made again", () => {
  const { packageRules } = JSON.parse(read("renovate.json")) as {
    readonly packageRules: readonly PackageRule[];
  };
  const patched = [
    ...read("pnpm-workspace.yaml").matchAll(/^ +"?(@?[^@"\s]+)(?:@[^"\s]+)?"?: patches\//gm),
  ].map(([, name = ""]) => name);
  // Renovate applies the rules in order, the last one winning.
  const lastShared = packageRules.findLastIndex(
    ({ groupName, matchPackageNames }) =>
      groupName !== undefined && matchPackageNames === undefined,
  );
  for (const name of patched) {
    const own = packageRules
      .slice(lastShared + 1)
      .findLast(({ matchPackageNames }) =>
        matchPackageNames?.some((pattern) => posix.matchesGlob(name, pattern)),
      );
    expect(own, `a rule of its own for ${name}, after the shared groups`).toMatchObject({
      groupName: expect.any(String),
      groupSlug: expect.any(String),
      automerge: false,
    });
  }
});
