import type { AcceptedRule } from "../../adapter/storage/accepted-declaration-store.ts";
import {
  DEFAULT_PERSONAL_CATEGORY,
  type HeldPersonalKey,
} from "../../adapter/storage/personal-key-store.ts";
import { retentionEnd } from "../../contracts/duration.ts";
import type { RetentionDueFunction } from "./reconciliation.ts";

export interface PastItsDaysArgs {
  readonly stores: Parameters<RetentionDueFunction>[0];
  readonly due: RetentionDueFunction;
  readonly person: string;
  // The keys of the value, each as of the category it was in until then.
  readonly held: readonly HeldPersonalKey[];
  // When the database accepted its field in another.
  readonly acceptedAt: string;
  // What the database held the category to at a time.
  readonly ruleOf: (category: string, at: string) => AcceptedRule | undefined;
}

export interface PastItsDaysFunction {
  (args: PastItsDaysArgs): Promise<boolean>;
}

// Whether every key was past its days when the database accepted the field elsewhere, as the
// retention judges them then: that time and the rule of then, not those a walk comes at, decide, in
// the database and in a copy of it alike. A category first accepted since tells nothing.
export const pastItsDays: PastItsDaysFunction = async ({
  stores,
  due,
  person,
  held,
  acceptedAt,
  ruleOf,
}) => {
  const at = Date.parse(acceptedAt);
  const ended = held.every(({ category, lastActiveAt }) => {
    const rule = ruleOf(category, acceptedAt);
    return (
      rule !== undefined &&
      rule.retention !== null &&
      rule.acceptedAt <= acceptedAt &&
      lastActiveAt !== null &&
      retentionEnd(Date.parse(lastActiveAt), rule.retention) <= at
    );
  });
  if (!ended) return false;
  // As the field was until then: a move that waited kept the category as long as the one it goes
  // to. The default category's retention is the app's, which forgets the person as a whole.
  const then = new Date(at);
  const before = new Date(at - 1).toISOString();
  const own = held.filter(({ category }) => category !== DEFAULT_PERSONAL_CATEGORY);
  return (
    (own.length === 0 || (await due(stores, person, then, own, before))) &&
    (own.length === held.length || (await due(stores, person, then, null, before)))
  );
};

// Whether they surely were not. A category first accepted since tells nothing of then either, nor
// does a key whose activity since hides what there was by then.
export const withinItsDays: PastItsDaysFunction = async (args) =>
  args.held.every(({ category, lastActiveAt }) => {
    const rule = args.ruleOf(category, args.acceptedAt);
    return (
      rule !== undefined &&
      rule.acceptedAt <= args.acceptedAt &&
      (lastActiveAt === null || lastActiveAt <= args.acceptedAt)
    );
  }) && !(await pastItsDays(args));
