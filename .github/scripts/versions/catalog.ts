export interface VersionRequest {
  /** A package of the catalog, or `@scope/*` for every one the catalog has of it. */
  readonly name: string;
  /** A version or a dist-tag, or `oldest`: the lowest the packages' peer ranges take. */
  readonly version: string;
}

export interface UseVersionsArgs {
  readonly workspace: string;
  readonly requests: readonly VersionRequest[];
  readonly peerRanges: Readonly<Record<string, string>>;
}

export interface UseVersionsFunction {
  (args: UseVersionsArgs): string;
}

export interface OldestOfFunction {
  (range: string): string;
}

const LOWER_BOUND = /^>=(\d+)(?:\.(\d+))?(?:\.(\d+))?$/;

export const oldestOf: OldestOfFunction = (range) => {
  const bound = LOWER_BOUND.exec(range);
  if (bound === null) throw new Error(`"${range}" is not a lower bound such as ">=15.5"`);
  return bound
    .slice(1)
    .map((part) => part ?? "0")
    .join(".");
};

const ENTRY = /^ {2}"?([^\s":]+)"?: (\S+)$/;

/**
 * The text of `pnpm-workspace.yaml` with other versions in its default catalog. A name that is not
 * there throws: the run would test the version every other one does, and say it passed.
 */
export const useVersions: UseVersionsFunction = ({ workspace, requests, peerRanges }) =>
  requests.reduce((text, { name, version }) => {
    const wanted = (entry: string): boolean =>
      name.endsWith("/*") ? entry.startsWith(name.slice(0, -1)) : entry === name;
    const resolved = (): string => {
      if (version !== "oldest") return version;
      const range = peerRanges[name];
      if (range === undefined) throw new Error(`no published package has ${name} as a peer`);
      return oldestOf(range);
    };
    const start = text.indexOf("\ncatalog:\n") + 1;
    const end = text.indexOf("\n\n", start);
    if (start === 0 || end === -1) throw new Error("no default catalog in the workspace");
    let found = false;
    const catalog = text
      .slice(start, end)
      .split("\n")
      .map((line) => {
        const entry = ENTRY.exec(line)?.[1];
        if (entry === undefined || !wanted(entry)) return line;
        found = true;
        return `  "${entry}": ${resolved()}`;
      })
      .join("\n");
    if (!found) throw new Error(`${name} is not in the catalog`);
    return text.slice(0, start) + catalog + text.slice(end);
  }, workspace);
