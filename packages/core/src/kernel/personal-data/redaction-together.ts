import type { CausationContext } from "../../contracts/metadata.ts";
import type { RedactedEvent } from "../../modules/bounda-events.ts";
import { withFreshMarks } from "./fresh-marks.ts";
import {
  allowedIn,
  type ReachedField,
  type RedactOutcome,
  type RedactWithinArgs,
  type Rewriting,
  reachTarget,
  redactWithin,
  waitingIn,
} from "./redaction.ts";
import { appliedParts } from "./redaction-parts.ts";
import { holdsBack } from "./redaction-waits.ts";
import { refusalRowOf } from "./redaction-withdrawal.ts";
import { openSealedWith } from "./resealing.ts";

export interface IntendedRedaction {
  readonly targets: readonly RedactedEvent[];
  readonly identity: { readonly id: string; readonly timestamp: string };
  readonly context: CausationContext;
}

export interface RedactTogetherArgs
  extends Omit<
    RedactWithinArgs,
    "targets" | "identity" | "context" | "among" | "beside" | "keeping"
  > {
  readonly intended: readonly IntendedRedaction[];
}

export interface RedactTogetherFunction {
  (args: RedactTogetherArgs): Promise<readonly (RedactOutcome | undefined)[]>;
}

// What a redaction would do with its events on its own, before any other of them applies.
interface Judged {
  readonly redaction: IntendedRedaction;
  // Its targets, each that writes its event in the current shape with the fields it seals there
  // beside: what it reaches it by once another redaction wrote it so.
  readonly targets: readonly RedactedEvent[];
  // Those fields, by the id of the event.
  readonly beside: ReadonlyMap<string, readonly ReachedField[]>;
  // The events it names in a shape older than their current one.
  readonly older: readonly string[];
  readonly waits: boolean;
}

// Applies a redaction with others of its person in one transaction, and resolves to what each did,
// in the order given: `undefined` for the others where the first waits all the same, which leaves
// each to its own turn. The first to write an event in its current shape would leave the others the names of a
// shape no upcaster reads back, and what they name readable for good. So each seals what it names
// in the shape the events are stored in, as the code it was asked of did, and only those that
// cannot write them in their current one, by what each names there.
export const redactTogether: RedactTogetherFunction = async ({ intended, ...args }) => {
  const [only, ...others] = intended;
  if (only !== undefined && others.length === 0) return [await redactWithin({ ...args, ...only })];
  const among = new Set(intended.map(({ identity }) => identity.id));
  const { judged, heldBack } = await judgedOf(args, intended, among);
  const [first] = judged;
  const outcomes = new Map<IntendedRedaction, RedactOutcome>();
  const keeping = new Map<string, string[]>();
  for (const [id, fields] of judged.flatMap(({ beside }) => [...beside])) {
    keeping.set(id, [...(keeping.get(id) ?? []), ...fields.map(({ field }) => field)]);
  }
  const apply = async (
    { redaction, targets, beside }: Judged,
    asStored: ReadonlySet<string>,
  ): Promise<boolean> => {
    const outcome = await redactWithin({
      ...args,
      ...redaction,
      targets,
      heldBack: asStored,
      among,
      beside,
      keeping,
    });
    outcomes.set(redaction, outcome);
    return outcome === null || !("waiting" in outcome);
  };
  if (first?.waits === true) {
    await apply(first, heldBack);
    return intended.map((one) => outcomes.get(one));
  }
  const older = new Set([...heldBack, ...judged.flatMap((one) => one.older)]);
  const left: Judged[] = [];
  for (const one of judged) {
    if (!(await apply(one, older))) left.push(one);
  }
  for (const one of left) await apply(one, heldBack);
  return intended.map((one) => outcomes.get(one));
};

const judgedOf = async (
  args: Omit<RedactTogetherArgs, "intended">,
  intended: readonly IntendedRedaction[],
  among: ReadonlySet<string>,
): Promise<{ readonly judged: readonly Judged[]; readonly heldBack: ReadonlySet<string> }> => {
  const { transaction, keys, categories, rewrites } = args;
  const { eventStore, checkpointStore } = transaction;
  const aggregates = await withFreshMarks({ eventStore, aggregates: args.aggregates });
  const open = openSealedWith(keys);
  const judge = async (
    redaction: IntendedRedaction,
    heldBack: ReadonlySet<string>,
  ): Promise<Judged> => {
    const { identity } = redaction;
    const { covered } = await appliedParts({
      eventStore,
      personId: args.personId,
      intentionId: identity.id,
      targets: redaction.targets,
    });
    const refused = (await checkpointStore.get(refusalRowOf(identity.id))) > 0;
    const rewriting: Rewriting = {
      allowed: allowedIn({ checkpoints: checkpointStore, rewrites, heldBack, among, identity }),
      waitsFor: waitingIn(transaction, categories, { aggregates, processes: args.processes }),
      // Only which fields it would seal is read, never what they hold.
      payload: async () => ({}),
    };
    const targets: RedactedEvent[] = [];
    const beside = new Map<string, readonly ReachedField[]>();
    const older: string[] = [];
    let waits = false;
    for (const target of redaction.targets) {
      const reached =
        refused || covered.has(target.id)
          ? null
          : await reachTarget({
              eventStore,
              aggregates,
              processes: args.processes,
              personId: args.personId,
              target,
              strict: args.strict,
              open,
              rewriting,
              told: {},
            });
      if (reached !== null) {
        const { event } = "held" in reached ? reached.held : reached;
        if (holdsBack({ aggregates, target, event })) older.push(target.id);
        waits ||= "held" in reached && reached.blocked === null;
      }
      if (reached !== null && !("held" in reached) && reached.rewritten !== null) {
        beside.set(target.id, reached.fields);
      }
      targets.push(
        reached === null || "held" in reached || reached.rewritten === null
          ? target
          : {
              ...target,
              current: {
                schemaVersion: reached.rewritten,
                fields: reached.fields.map(({ field }) => field),
              },
            },
      );
    }
    return { redaction, targets, beside, older, waits };
  };
  // One that finds an event held back may wait too, and hold back others.
  let heldBack: ReadonlySet<string> = args.heldBack ?? new Set();
  for (;;) {
    const judged: Judged[] = [];
    for (const redaction of intended) judged.push(await judge(redaction, heldBack));
    const waited = new Set([
      ...heldBack,
      ...judged.flatMap(({ waits, older }) => (waits ? older : [])),
    ]);
    if (waited.size === heldBack.size) return { judged, heldBack };
    heldBack = waited;
  }
};
