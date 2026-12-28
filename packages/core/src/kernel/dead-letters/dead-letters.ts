import { codePointOrder } from "../../adapter/sql/order.ts";
import type {
  DeadLetter,
  ListDeadLettersArgs,
  StoredDeadLetter,
} from "../../adapter/storage/dead-letter-store.ts";
import type { RestrictionView } from "../../adapter/storage/restricted-persons.ts";
import type { ErrorText } from "../../config/types.ts";
import type { Clock } from "../../contracts/clock.ts";
import {
  DeadLetterSettledError,
  NotFoundError,
  RestoreUnreconciledError,
  SealedElsewhereError,
} from "../../contracts/errors.ts";
import type { Logger } from "../../contracts/logger.ts";
import type { CallOutcome } from "../../modules/audit.ts";
import { type LetterNames, letterUnderCurrentName, storedHandler } from "../aggregate/lineage.ts";
import { letterCommandOf } from "../command/stored-commands.ts";
import type { AppStorage } from "../events/app-event-store.ts";
import { checked, type RecordAccess, recorded } from "../personal-data/access.ts";
import { type KeyOfFunction, openCommandPayload, sealedKeys } from "../personal-data/commands.ts";
import { letterText, openedText, openTextWith } from "../personal-data/errors.ts";
import { commandPlaces, textPersons } from "../personal-data/places.ts";
import {
  checkIncludeRestricted,
  type IncludeRestrictedOptions,
  isRestrictionBasis,
  restrictedAmong,
  restrictionViewOf,
  sealedLeft,
} from "../personal-data/restricted-reads.ts";
import type { ProcessDeadLetters } from "../process/dead-letter-retry.ts";
import { actedBy } from "../shared/causation.ts";
import { thrownValue } from "../shared/retry.ts";
import { runtimeText } from "../shared/runtime-text.ts";
import type { WorkByHand } from "../shared/work-vouch.ts";
import { type TracerFunction, tracedOperation } from "../telemetry.ts";
import type { DeadLetterRetry } from "./retry.ts";

/**
 * What an operator can do with the handler runs that gave up. Retrying or discarding a letter
 * leaves its row in place as a record. `list`, `get`, `retry` and `discard` hand out the error's
 * text and the payload opened, so each call is recorded in the access log once it settles, with
 * its outcome, naming the persons the letters name, and rejects with what the log's hook throws.
 */
export interface DeadLetters {
  /**
   * The letters of the store, process ones with how many events are `parked` behind them, with
   * the error's message and stack opened, and a scheduled command's payload with its personal
   * fields opened: `null` for what was sealed under a person forgotten since. A scheduled
   * command's letter names the command as it runs now, its payload as it was stored, in the
   * `schemaVersion` it gives, and a `handler` that names a command takes the letters filed under
   * any of its names. A letter that names a person whose processing is restricted, or holds fields
   * a forgetting kept under a legal obligation, keeps them sealed, reading as `null`, and says
   * `restricted`, unless `includeRestricted` names the basis it is read on. Rejects with
   * `SealedElsewhereError`, naming the letter, when one holds a sealed value that was not sealed for
   * it: discard that one by its id.
   */
  list(
    args?: ListDeadLettersArgs,
    options?: IncludeRestrictedOptions,
  ): Promise<readonly DeadLetter[]>;
  /**
   * How many letters `list` gives with these `args`, all its pages together.
   */
  count(args?: ListDeadLettersArgs): Promise<number>;
  /**
   * One letter of the store, as `list` gives it.
   */
  get(id: string, options?: IncludeRestrictedOptions): Promise<DeadLetter | null>;
  /**
   * Runs the failed handler once more: the policy or process handler for the stored event, the
   * process deadline that failed, or the dropped scheduled command with its recorded payload, and
   * marks the letter `retried`: a policy's, a scheduled command's or that of a process event that
   * follows its instance's timeout in the same transaction as what the run writes, any other
   * process's once its instance has drained what was parked, since a retry cut short there is
   * taken up again by retrying the same letter. A scheduled command filed under a former name, or
   * in an older schema version, runs as the command it became, through its upcasts. A scheduled
   * command its aggregate now rejects counts as retried, as the scheduler would have settled it.
   * Rejects with the handler's error when it fails again, and the letter stays `failed`, as it does
   * with `CommandAheadError` for a scheduled command newer code wrote, and with `SCHEMA_AHEAD` when
   * a step a process drains meets what newer code wrote, keeping the steps drained before it.
   * Rejects without running anything with `NotFoundError` when the letter, or the event or process
   * instance it names, is missing, and with `DeadLetterNotRetriableError` when the app as it now is
   * cannot retry it, or the person whose personal fields a scheduled command holds was forgotten
   * since. Rejects with `DeadLetterSettledError` a letter that is no longer `failed`, or that
   * another retry or a discard settled while this one ran: a retry marked in its own transaction
   * then writes nothing, any other process's has already handled its events. Whoever retries acts
   * in what the run writes, the client's actor (`as`) taking the place of the one the failed run
   * had.
   */
  retry(id: string): Promise<DeadLetter>;
  /**
   * Marks the letter `discarded`. A process letter whose instance is still failed on it ends the
   * instance with `ProcessAbandoned` in the same transaction, acted by the client's actor: the
   * events parked behind it stay unhandled, and later ones are no longer parked. Rejects a letter
   * that is missing, and with `DeadLetterSettledError` one that is no longer `failed`, or that a
   * retry settled while this ran. What was not sealed for the letter reads as `null` in what it
   * resolves to.
   */
  discard(id: string): Promise<DeadLetter>;
}

export interface CreateDeadLettersArgs {
  readonly storage: AppStorage;
  // Whose lineages name a letter's handler, aggregate, event and command as they read now, while
  // its row keeps the identities and the command name it was written with.
  readonly names: LetterNames;
  readonly retries: DeadLetterRetry;
  readonly processes: Pick<ProcessDeadLetters, "parkedBehind" | "stillParked" | "abandon">;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly errorText: ErrorText;
  readonly tracer: TracerFunction;
  /**
   * Who retries and discards, for the client bound to them.
   */
  readonly actor?: string | undefined;
  readonly recordAccess: RecordAccess;
  /**
   * Called before a read: resolves the check run once it read, which throws to refuse what it
   * would hand out, and the access log records the refusal as the read's outcome.
   */
  readonly vouch?: () => Promise<() => Promise<void>>;
  /**
   * What a retry waits for before it reads its letter, and runs under.
   */
  readonly byHand?: WorkByHand;
}

export interface CreateDeadLettersFunction {
  (args: CreateDeadLettersArgs): DeadLetters;
}

// A letter's place in the store's order, which `list` keeps: oldest `firstFailedAt` first, then by
// `id`.
const byFiling = (a: StoredDeadLetter, b: StoredDeadLetter): number =>
  codePointOrder(a.firstFailedAt, b.firstFailedAt) || codePointOrder(a.id, b.id);

// The persons the error's text is sealed under, and those whose fields a payload holds.
const personsOf = (
  letter: Pick<StoredDeadLetter, "person" | "statePerson" | "readPersons" | "persons">,
): string[] => [...textPersons(letter), ...(letter.persons ?? []).map(({ person }) => person)];

export const createDeadLetters: CreateDeadLettersFunction = ({
  storage,
  names,
  retries,
  processes,
  clock,
  logger,
  errorText,
  tracer,
  actor,
  recordAccess,
  vouch,
  byHand,
}) => {
  // What the store is asked for a `handler` filter, by any name of its lineage: a policy's or a
  // process's identity, as rows keep it, and each name of a scheduled command's lineage, as its
  // letters keep the name their command had when they were filed.
  const filedUnder = (
    args: ListDeadLettersArgs,
  ): readonly [ListDeadLettersArgs, ...ListDeadLettersArgs[]] => {
    const { kind, handler } = args;
    if (handler === undefined) return [args];
    const stored = { ...args, handler: storedHandler(names, kind, handler) };
    const of =
      kind !== undefined && kind !== "scheduled"
        ? undefined
        : names.aggregates.commandLineage.get(handler);
    if (of === undefined) return [stored];
    const others = [of.command.type, ...of.command.formerly].filter((name) => name !== handler);
    return [
      stored,
      ...others.map((name) => ({ ...args, kind: "scheduled" as const, handler: name })),
    ];
  };

  // Each name's letters through the page asked for, merged in the store's order.
  const listed = async (args: ListDeadLettersArgs = {}): Promise<readonly StoredDeadLetter[]> => {
    const asked = filedUnder(args);
    if (asked.length === 1) return storage.deadLetterStore.list(asked[0]);
    const offset = args.offset ?? 0;
    const through = args.limit === undefined ? undefined : offset + args.limit;
    const pages = await Promise.all(
      asked.map(({ limit: _limit, offset: _offset, ...filter }) =>
        storage.deadLetterStore.list(
          through === undefined ? filter : { ...filter, limit: through },
        ),
      ),
    );
    return pages.flat().sort(byFiling).slice(offset, through);
  };

  const failedLetter = async (id: string): Promise<StoredDeadLetter> => {
    const letter = await storage.deadLetterStore.get(id);
    if (letter === null) throw runtimeText(new NotFoundError(`Dead letter "${id}" not found`));
    if (letter.status !== "failed") {
      throw new DeadLetterSettledError({ id, status: letter.status });
    }
    return letter;
  };

  // The letter with its text read as `null` and its payload as it is stored.
  const unopened = (stored: StoredDeadLetter): DeadLetter => {
    const {
      errorMessage: _message,
      errorStack,
      payload,
      ...letter
    } = letterUnderCurrentName(names, stored);
    return {
      ...letter,
      errorMessage: null,
      ...(errorStack === undefined ? {} : { errorStack: null }),
      ...(payload === undefined ? {} : { payload: sealedLeft(payload) }),
    };
  };

  // A forgotten person's error text and fields read as `null`, as an event's do; a restricted
  // person's stay sealed, read as `null` too, unless the view lets them out.
  const opened = async (
    stored: StoredDeadLetter,
    keyOf: KeyOfFunction = sealedKeys(storage.personalKeys),
    view: RestrictionView = "unrestricted",
    restricted: (person: string) => Promise<boolean> = restrictedAmong(storage.persons),
    letThrough: Set<string> = new Set(),
  ): Promise<DeadLetter> => {
    const {
      errorMessage: _message,
      errorStack: _stack,
      payload,
      ...letter
    } = letterUnderCurrentName(names, stored);
    const sealed = (): DeadLetter => ({ ...unopened(stored), restricted: true });
    for (const person of personsOf(letter)) {
      if (!(await restricted(person))) continue;
      if (view !== "all") return sealed();
      letThrough.add(person);
    }
    const open = openTextWith(keyOf);
    const fields =
      payload === undefined
        ? undefined
        : await openCommandPayload({
            payload,
            places: commandPlaces(letterCommandOf(stored)),
            keys: storage.personalKeys,
            keyOf,
          });
    const kept = (fields?.opened ?? []).filter(({ retained }) => retained === true);
    if (view === "unrestricted" && kept.length > 0) return sealed();
    for (const { person } of kept) letThrough.add(person);
    return {
      ...letter,
      ...(await openedText(open, letterText(stored))),
      ...(fields === undefined ? {} : { payload: fields.payload }),
    };
  };

  // A letter once settled: rejecting for what does not open in it, or for a restore it may have been
  // read from, as `list` and `get` do, would say it was not.
  const openedSettled = async (letter: StoredDeadLetter): Promise<DeadLetter> => {
    try {
      const check = await vouch?.();
      const read = await opened(letter);
      await check?.();
      return read;
    } catch (error) {
      if (error instanceof SealedElsewhereError || error instanceof RestoreUnreconciledError) {
        return unopened(letter);
      }
      throw error;
    }
  };

  // The letter as its retry left it, with the `resolvedAt` the retry stored.
  const retried = async (letter: StoredDeadLetter): Promise<DeadLetter> => ({
    ...(await openedSettled((await storage.deadLetterStore.get(letter.id)) ?? letter)),
    status: "retried",
  });

  const withParked = async (
    letter: StoredDeadLetter,
    keyOf?: KeyOfFunction,
    view?: RestrictionView,
    restricted?: (person: string) => Promise<boolean>,
    letThrough?: Set<string>,
  ): Promise<DeadLetter> => {
    const result = await opened(letter, keyOf, view, restricted, letThrough);
    if (letter.kind !== "process") return result;
    return { ...result, parked: await processes.parkedBehind(letter) };
  };

  // The restricted persons whose data a call opened on a basis, for its record: those a
  // restriction names, and those whose fields a forgetting kept. Only a call refused before it
  // read can name what is no basis.
  const restrictedRecord = (asked: unknown, letThrough: Iterable<string>) =>
    isRestrictionBasis(asked) ? { basis: asked, persons: [...letThrough] } : null;

  // Each call is recorded however it settles, with the letter it read: a retry that fails again
  // rejects with the handler's error, which may quote the person. One refused before it read the
  // letter, or that found none, names no one.
  const letterRecord =
    (
      operation: "deadLetters.get" | "deadLetters.retry" | "deadLetters.discard",
      id: string,
      letter: StoredDeadLetter | null,
      asked?: unknown,
      letThrough: ReadonlySet<string> = new Set(),
    ) =>
    (outcome: CallOutcome, error: unknown) =>
      recordAccess({
        operation,
        detail: { letter: id },
        actor,
        persons: letter === null ? [] : personsOf(letter),
        outcome,
        error,
        restricted: restrictedRecord(asked, letThrough),
      });

  const retry = async (id: string): Promise<DeadLetter> => {
    const letter = await checked(letterRecord("deadLetters.retry", id, null), () =>
      failedLetter(id),
    );
    return recorded(letterRecord("deadLetters.retry", id, letter), async () => {
      await retries.retry(letter, actor).catch((error: unknown) => {
        throw thrownValue(error);
      });
      logger.info("dead letter retried", {
        id,
        kind: letter.kind,
        handler: letterUnderCurrentName(names, letter).handler,
        at: clock.now().toISOString(),
        ...actedBy(actor),
      });
      const settled = await retried(letter);
      if (letter.kind !== "process") return settled;
      return { ...settled, parked: await processes.stillParked(letter) };
    });
  };

  const calls: DeadLetters = {
    list: async (args, options) => {
      const asked = options?.includeRestricted;
      const letThrough = new Set<string>();
      const record =
        (letters: readonly StoredDeadLetter[]) => (outcome: CallOutcome, error: unknown) =>
          recordAccess({
            operation: "deadLetters.list",
            detail: { letters: letters.length },
            actor,
            persons: letters.flatMap(personsOf),
            outcome,
            error,
            restricted: restrictedRecord(asked, letThrough),
          });
      const { includeRestricted, check, letters } = await checked(record([]), async () => {
        const includeRestricted = checkIncludeRestricted("deadLetters.list", asked);
        const check = await vouch?.();
        return { includeRestricted, check, letters: await listed(args) };
      });
      const view = restrictionViewOf(includeRestricted);
      // Each person's key and restrictions read once for the whole page.
      const keyOf = sealedKeys(storage.personalKeys);
      const restricted = restrictedAmong(storage.persons);
      return recorded(record(letters), async () => {
        const read = await Promise.all(
          letters.map((letter) => withParked(letter, keyOf, view, restricted, letThrough)),
        );
        await check?.();
        return read;
      });
    },
    count: async (args = {}) => {
      const counts = await Promise.all(
        filedUnder(args).map((asked) => storage.deadLetterStore.count(asked)),
      );
      return counts.reduce((sum, count) => sum + count, 0);
    },
    get: async (id, options) => {
      const asked = options?.includeRestricted;
      const letThrough = new Set<string>();
      const { includeRestricted, check, letter } = await checked(
        letterRecord("deadLetters.get", id, null, asked),
        async () => {
          const includeRestricted = checkIncludeRestricted("deadLetters.get", asked);
          const check = await vouch?.();
          return { includeRestricted, check, letter: await storage.deadLetterStore.get(id) };
        },
      );
      const record = letterRecord("deadLetters.get", id, letter, asked, letThrough);
      // Recorded as a query that matches no row is.
      if (letter === null) {
        await record("ok", undefined);
        return null;
      }
      return recorded(record, async () => {
        const read = await withParked(
          letter,
          undefined,
          restrictionViewOf(includeRestricted),
          undefined,
          letThrough,
        );
        await check?.();
        return read;
      });
    },
    retry: async (id) => {
      await checked(letterRecord("deadLetters.retry", id, null), async () => byHand?.ready());
      return byHand === undefined ? retry(id) : byHand.during(() => retry(id));
    },
    discard: async (id) => {
      const letter = await checked(letterRecord("deadLetters.discard", id, null), () =>
        failedLetter(id),
      );
      return recorded(letterRecord("deadLetters.discard", id, letter), async () => {
        const at = clock.now();
        if (letter.kind === "process") await processes.abandon({ letter, at, actor });
        else await storage.deadLetterStore.updateStatus(id, "discarded", at);
        logger.info("dead letter discarded", {
          id,
          kind: letter.kind,
          handler: letterUnderCurrentName(names, letter).handler,
          ...actedBy(actor),
        });
        return {
          ...(await openedSettled(letter)),
          status: "discarded",
          resolvedAt: at.toISOString(),
        };
      });
    },
  };
  const withSpan =
    <Args extends unknown[], Result>(
      name: keyof DeadLetters,
      call: (...args: Args) => Promise<Result>,
    ) =>
    (...args: Args): Promise<Result> =>
      tracedOperation({
        tracer,
        operation: `deadLetters.${name}`,
        actor,
        errorText,
        run: () => call(...args),
      });
  return {
    list: withSpan("list", calls.list),
    count: withSpan("count", calls.count),
    get: withSpan("get", calls.get),
    retry: withSpan("retry", calls.retry),
    discard: withSpan("discard", calls.discard),
  };
};
