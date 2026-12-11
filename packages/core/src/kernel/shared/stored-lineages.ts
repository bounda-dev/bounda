import { codePointOrder } from "../../adapter/sql/order.ts";
import type { LineageName, LineageRole } from "../../adapter/storage/event-store.ts";

export interface DeclaredName {
  readonly name: string;
  readonly role: LineageRole;
}

// One lineage as the code declares it: its current or retired name, the names it had before, oldest
// first, and those of the lineages it merged in. Its names are unique within its kind and scope.
export interface DeclaredLineage {
  readonly kind: string;
  readonly scope: string;
  readonly names: readonly DeclaredName[];
}

interface Located {
  readonly kind: string;
  readonly scope: string;
  // The lineage's current or retired name.
  readonly head: string;
}

/**
 * Why the lineages declared cannot be read against those the store recorded:
 * - `split`: lineages that hold names the store recorded as one lineage's, `names`.
 * - `joined`: names a lineage holds, other than those it merges in, that the store recorded as two
 *   lineages' or more.
 * - `headless`: names of a lineage, `names`, that the store recorded in a lineage whose current or
 *   retired names, `missing`, no lineage declares; `absorbed` when the lineage merges them in.
 * - `unretired`: a name the store recorded as retired that a lineage declares current.
 * - `remerged`: a name the store recorded in the lineage's own identity that it merges in now and
 *   did not then, or the other way round; `into` is what the store holds as the lineage's head.
 */
export type LineageConflict = Located &
  (
    | {
        readonly conflict: "split";
        readonly heads: readonly string[];
        readonly names: readonly string[];
      }
    | { readonly conflict: "joined"; readonly names: readonly string[] }
    | {
        readonly conflict: "headless";
        readonly names: readonly string[];
        readonly missing: readonly string[];
        readonly absorbed: boolean;
      }
    | { readonly conflict: "unretired"; readonly name: string }
    | {
        readonly conflict: "remerged";
        readonly name: string;
        readonly stored: LineageRole;
        readonly into: string;
      }
  );

// A name the store keeps data under, as it keeps an aggregate's streams under its name.
export interface HeldName {
  readonly kind: string;
  readonly scope: string;
  readonly name: string;
}

export interface ResolveLineagesArgs {
  readonly declared: readonly DeclaredLineage[];
  readonly stored: readonly LineageName[];
  readonly held: readonly HeldName[];
}

// A lineage the store recorded none of its own names of, which it keeps data under two of, `names`.
export type ForkedLineage = Located & { readonly names: readonly string[] };

export interface ResolvedLineages {
  /**
   * The identity of each lineage declared, in their order.
   */
  readonly identities: readonly string[];
  readonly conflicts: readonly LineageConflict[];
  readonly forked: readonly ForkedLineage[];
  /**
   * The names the store records otherwise than declared, or not at all, as they are to be recorded
   * once nothing conflicts, in the code-point order of their kind, scope and name.
   */
  readonly changes: readonly LineageName[];
}

export interface ResolveLineagesFunction {
  (args: ResolveLineagesArgs): ResolvedLineages;
}

const keyOf = (kind: string, scope: string, name: string): string =>
  JSON.stringify([kind, scope, name]);

const isHead = (role: LineageRole): boolean => role === "current" || role === "retired";

const sorted = (names: Iterable<string>): readonly string[] =>
  [...new Set(names)].sort(codePointOrder);

interface Held {
  readonly declared: DeclaredName;
  readonly row: LineageName;
}

/**
 * The identity of each lineage declared, what conflicts with the store's record, and what to record
 * of it. A lineage keeps the identity the store recorded for its names other than those it merges
 * in; one the store records none of takes the one of them the store holds data under, or else its
 * oldest former name, or its current or retired name, and is forked when the store holds data
 * under two. A lineage that merges in names of another recorded identity takes in every name
 * recorded of it, those it no longer declares too. A name recorded in a lineage is never another's:
 * the conflicts keep it so, refusing rather than reading one lineage's events as another's.
 */
export const resolveLineages: ResolveLineagesFunction = ({ declared, stored, held }) => {
  const rows = new Map(stored.map((row) => [keyOf(row.kind, row.scope, row.name), row]));
  const holds = new Set(held.map(({ kind, scope, name }) => keyOf(kind, scope, name)));
  const ofIdentity = new Map<string, LineageName[]>();
  for (const row of stored) {
    const key = keyOf(row.kind, row.scope, row.identity);
    ofIdentity.set(key, [...(ofIdentity.get(key) ?? []), row]);
  }
  const named = new Set(
    declared.flatMap(({ kind, scope, names }) => names.map(({ name }) => keyOf(kind, scope, name))),
  );
  const lineages = declared.map((lineage) => {
    const { kind, scope, names } = lineage;
    const head = names.find(({ role }) => isHead(role))?.name ?? "";
    const held: Held[] = names.flatMap((name) => {
      const row = rows.get(keyOf(kind, scope, name.name));
      return row === undefined ? [] : [{ declared: name, row }];
    });
    const own = sorted(
      held.filter(({ declared }) => declared.role !== "merged").map(({ row }) => row.identity),
    );
    const holding =
      own.length > 0
        ? []
        : names
            .filter(({ name, role }) => role !== "merged" && holds.has(keyOf(kind, scope, name)))
            .map(({ name }) => name);
    const identity =
      own[0] ??
      (holding.length === 1 ? holding[0] : undefined) ??
      names.find(({ role }) => role === "former")?.name ??
      head;
    return {
      lineage,
      at: { kind, scope, head },
      held,
      own,
      holding,
      identity,
      touched: sorted(held.map(({ row }) => row.identity)),
    };
  });
  const conflicts: LineageConflict[] = [];
  // By identity recorded, the lineages that hold names of it.
  const touching = new Map<string, { readonly identity: string; readonly by: typeof lineages }>();
  for (const resolved of lineages) {
    const { at, held, own, identity, touched } = resolved;
    for (const touchedIdentity of touched) {
      const key = keyOf(at.kind, at.scope, touchedIdentity);
      const entry = touching.get(key) ?? { identity: touchedIdentity, by: [] };
      touching.set(key, { ...entry, by: [...entry.by, resolved] });
      const missing = (ofIdentity.get(key) ?? [])
        .filter(({ role, name }) => isHead(role) && !named.has(keyOf(at.kind, at.scope, name)))
        .map(({ name }) => name);
      if (missing.length === 0) continue;
      const through = held.filter(({ row }) => row.identity === touchedIdentity);
      conflicts.push({
        ...at,
        conflict: "headless",
        names: sorted(through.map(({ row }) => row.name)),
        missing: sorted(missing),
        absorbed: through.every(({ declared }) => declared.role === "merged"),
      });
    }
    if (own.length > 1) {
      conflicts.push({
        ...at,
        conflict: "joined",
        names: sorted(
          held.filter(({ declared }) => declared.role !== "merged").map(({ row }) => row.name),
        ),
      });
    }
    for (const { declared: name, row } of held) {
      if (name.role === "current" && row.role === "retired") {
        conflicts.push({ ...at, conflict: "unretired", name: name.name });
      }
      if (own.length > 1 || row.identity !== identity) continue;
      if ((row.role === "merged") === (name.role === "merged")) continue;
      const heads = (ofIdentity.get(keyOf(at.kind, at.scope, identity)) ?? []).filter(({ role }) =>
        isHead(role),
      );
      conflicts.push({
        ...at,
        conflict: "remerged",
        name: name.name,
        stored: row.role,
        into: sorted(heads.map(({ name: headName }) => headName))[0] ?? identity,
      });
    }
  }
  for (const { identity, by } of touching.values()) {
    const [first, ...others] = by;
    if (first === undefined || others.length === 0) continue;
    conflicts.push({
      ...first.at,
      conflict: "split",
      heads: sorted(by.map((resolved) => resolved.at.head)),
      names: sorted(
        by.flatMap(({ held }) =>
          held.filter(({ row }) => row.identity === identity).map(({ row }) => row.name),
        ),
      ),
    });
  }
  // What each lineage declares, then, of each identity it absorbs, every name it does not declare.
  const wanted = new Map<string, LineageName>();
  for (const { lineage, identity } of lineages) {
    for (const { name, role } of lineage.names) {
      const { kind, scope } = lineage;
      wanted.set(keyOf(kind, scope, name), { kind, scope, name, identity, role });
    }
  }
  for (const { at, identity, touched } of lineages) {
    for (const absorbed of touched) {
      if (absorbed === identity) continue;
      for (const row of ofIdentity.get(keyOf(at.kind, at.scope, absorbed)) ?? []) {
        const key = keyOf(row.kind, row.scope, row.name);
        if (!wanted.has(key)) wanted.set(key, { ...row, identity, role: "merged" });
      }
    }
  }
  const changes = [...wanted.entries()]
    .filter(([key, row]) => {
      const was = rows.get(key);
      return was === undefined || was.identity !== row.identity || was.role !== row.role;
    })
    .map(([, row]) => row)
    .sort(
      (a, b) =>
        codePointOrder(a.kind, b.kind) ||
        codePointOrder(a.scope, b.scope) ||
        codePointOrder(a.name, b.name),
    );
  const forked = lineages
    .filter(({ holding }) => holding.length > 1)
    .map(({ at, holding }) => ({ ...at, names: sorted(holding) }));
  return { identities: lineages.map(({ identity }) => identity), conflicts, forked, changes };
};
