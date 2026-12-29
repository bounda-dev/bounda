import { posix } from "node:path";

export interface Unit {
  // From the repository's root, with `/`. A file, for one that only others' tests read.
  readonly dir: string;
  readonly name: string;
  // Its Vitest project, if it has tests.
  readonly project?: string;
  // The units whose build or sources its tests use: its workspace dependencies, and those its
  // tests reach without one.
  readonly dependsOn: readonly string[];
  // The units whose tests read its files, though they do not depend on it.
  readonly readBy: readonly string[];
}

export type CheckPlan =
  | { readonly kind: "full"; readonly reason: string }
  | { readonly kind: "affected"; readonly projects: readonly string[] };

export interface PlanCheckFunction {
  // The tests a change needs, from the files it touches: those of every unit it touches, and of
  // every unit that depends on one, unless it touches only that unit's tests. A file outside
  // every unit, but for those no check reads, is toolchain or root config: the whole check.
  (changed: readonly string[], units: readonly Unit[]): CheckPlan;
}

// Files no local check reads: CI's own configuration is checked in CI only.
const INERT = [
  /^\.agents\//,
  /^\.claude\//,
  /^skills\//,
  /^\.changeset\//,
  /^\.github\/(?!scripts\/)/,
  /^[^/]+\.md$/,
  /^LICENSE$/,
  /^\.git(ignore|attributes)$/,
];

const isTestFile = (file: string): boolean => /\.test(-d)?\.tsx?$/.test(posix.basename(file));

export const planCheck: PlanCheckFunction = (changed, units) => {
  const byName = new Map(units.map((unit) => [unit.name, unit]));
  const tested = new Set<Unit>();
  const reached = new Set<Unit>();
  const reach = (unit: Unit): void => {
    if (reached.has(unit)) return;
    reached.add(unit);
    for (const other of units) if (other.dependsOn.includes(unit.name)) reach(other);
  };
  for (const file of changed) {
    const unit = units.find(({ dir }) => file === dir || file.startsWith(`${dir}/`));
    if (unit === undefined && INERT.some((pattern) => pattern.test(file))) continue;
    if (unit === undefined) return { kind: "full", reason: `${file} is toolchain or root config` };
    if (isTestFile(file)) tested.add(unit);
    else reach(unit);
    for (const name of unit.readBy) {
      const reader = byName.get(name);
      if (reader !== undefined) tested.add(reader);
    }
  }
  const projects = [...tested, ...reached].flatMap(({ project }) =>
    project === undefined ? [] : [project],
  );
  return { kind: "affected", projects: [...new Set(projects)].sort() };
};
