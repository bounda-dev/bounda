import type { StoredDeadLetter } from "../../adapter/storage/dead-letter-store.ts";
import type { EventStore } from "../../adapter/storage/event-store.ts";
import type { PersonStore } from "../../adapter/storage/person-store.ts";
import { DeadLetterNotRetriableError } from "../../contracts/errors.ts";
import type { Registry } from "../../modules/registry.ts";
import type { AppEnv } from "../../register/index.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import { sealedKeys } from "../personal-data/commands.ts";
import { letterText, openedText, openTextWith } from "../personal-data/errors.ts";
import { textPersons } from "../personal-data/places.ts";
import { restrictedAmong } from "../personal-data/restricted-reads.ts";
import type { PersonalKeys } from "../personal-data/wrapped-keys.ts";
import { type ErrorIdentity, errorDetails, errorIdentity } from "../shared/retry.ts";
import { runtimeText } from "../shared/runtime-text.ts";
import {
  createReproductionCapture,
  type ReproducibleLetter,
  type ReproductionCapture,
} from "./capture.ts";
import type { Reproduction } from "./format.ts";
import { type Replayed, replay } from "./replay.ts";

/**
 * How the failure of a reproduction compares with the one it was captured from:
 *
 * - `repeats`: the retry fails with the same error, class, code and message.
 * - `ports`: the handler called the ports in `ports`, and Bounda does not store what they did. `when`
 *   says what of them makes it fail the same: `resolve`, answering nothing, or `reject`, with the
 *   error the letter keeps; `null` when neither does, so it depends on an answer only you can write.
 * - `differs`: it fails with `error` instead, or goes through when that is `null`. It may depend on
 *   the exact value of a field in `personal`, or on what no event holds.
 */
export type ReproductionOutcome =
  | { readonly status: "repeats" }
  | {
      readonly status: "ports";
      readonly ports: readonly string[];
      readonly when: "resolve" | "reject" | null;
    }
  | { readonly status: "differs"; readonly error: ErrorIdentity | null };

/**
 * What `app.captureReproduction` returns.
 */
export interface CapturedFailure {
  /**
   * What `createTestApp` takes as `reproduction`: JSON to write to a file, with no personal value.
   */
  readonly reproduction: Reproduction;
  readonly outcome: ReproductionOutcome;
  /**
   * The fields marked personal whose value the file replaces, or holds as `null` where it cannot be
   * read or made up, `customer.CustomerRegistered.email`.
   */
  readonly personal: readonly string[];
}

export interface ReproduceArgs {
  readonly letter: StoredDeadLetter;
  readonly registry: Registry;
  readonly env: AppEnv;
  readonly tenant: string;
  readonly eventStore: Pick<EventStore, "load">;
  readonly aggregates: AggregatesRuntime;
  readonly keys: PersonalKeys;
  readonly persons: Pick<PersonStore, "restrictions">;
  /**
   * Told of each person whose data was read, before anything of it is returned.
   */
  readonly onRead: (persons: Iterable<string>) => void;
}

export interface ReproduceFunction {
  (args: ReproduceArgs): Promise<CapturedFailure>;
}

const reproducible = (letter: StoredDeadLetter): ReproducibleLetter => {
  const { kind } = letter;
  if (kind !== "recipient") return { ...letter, kind };
  throw runtimeText(
    new DeadLetterNotRetriableError(
      `Dead letter "${letter.id}" is a recipient's notice, which cannot be reproduced`,
    ),
  );
};

// What two runs of one handler never word alike: the ids each makes, and the moment it runs at.
const RUN_SPECIFIC =
  /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|\b(?:id|seed)-\d+\b|\d{4}-\d{2}-\d{2}T[\d:.]+Z/gi;

const worded = (message: string): string => message.replace(RUN_SPECIFIC, "#");

interface Failure extends ErrorIdentity {
  // `null` when it cannot be read any more.
  readonly message: string | null;
}

const sameAs = (
  { errorName, errorCode, message }: Failure,
  { failure }: Replayed,
  capture: ReproductionCapture,
): boolean => {
  if (failure === null) return false;
  const identity = errorIdentity(failure.error);
  if (identity.errorName !== errorName || identity.errorCode !== errorCode) return false;
  if (message === null) return true;
  // A short value replaced in the message may be a word of its own: either reading will do.
  const replayed = worded(errorDetails(failure.error).message);
  return [capture.message(message), capture.text(message)].map(worded).includes(replayed);
};

/**
 * Captures what a failed handler read and replays it, taking in each stream the replay asks for
 * that the store held by then, until it asks for no other.
 */
export const reproduce: ReproduceFunction = async ({
  letter: stored,
  registry,
  env,
  tenant,
  eventStore,
  aggregates,
  keys,
  persons,
  onRead,
}) => {
  const letter = reproducible(stored);
  const restricted = restrictedAmong(persons);
  const capture = await createReproductionCapture({
    letter,
    eventStore,
    aggregates,
    keys,
    restricted,
  });
  onRead(capture.persons);

  const isWithheld = (await Promise.all(textPersons(letter).map(restricted))).includes(true);
  const text = isWithheld
    ? null
    : await openedText(openTextWith(sealedKeys(keys)), letterText(letter));
  const failed: Failure = {
    errorName: letter.errorName,
    ...(letter.errorCode === undefined ? {} : { errorCode: letter.errorCode }),
    message: text?.errorMessage ?? null,
  };

  const replayed = async (answer: () => Promise<unknown>): Promise<Replayed> => {
    const asked = new Set<string>();
    for (;;) {
      const { reproduction } = capture.reproduction();
      const result = await replay({ registry, env, tenant, reproduction, answer });
      let added = false;
      for (const stream of result.read) {
        const key = JSON.stringify(stream);
        if (asked.has(key)) continue;
        asked.add(key);
        if (await capture.add(stream)) added = true;
      }
      onRead(capture.persons);
      if (!added) return result;
    }
  };

  // As its port threw it.
  const thrown = (): Error =>
    Object.assign(new Error(failed.message === null ? "" : capture.message(failed.message)), {
      name: failed.errorName,
    });

  const outcomeOf = async (): Promise<ReproductionOutcome> => {
    const answered = await replayed(async () => undefined);
    const same = sameAs(failed, answered, capture);
    if (answered.ports.length > 0) {
      if (same) return { status: "ports", ports: answered.ports, when: "resolve" };
      // An error of Bounda's own is no provider's: it came of what the port answered.
      if (failed.errorCode !== undefined) {
        return { status: "ports", ports: answered.ports, when: null };
      }
      const rejected = await replayed(async () => {
        throw thrown();
      });
      return {
        status: "ports",
        ports: [...new Set([...answered.ports, ...rejected.ports])],
        when: sameAs(failed, rejected, capture) ? "reject" : null,
      };
    }
    if (same) return { status: "repeats" };
    return {
      status: "differs",
      error: answered.failure === null ? null : errorIdentity(answered.failure.error),
    };
  };
  const outcome = await outcomeOf();
  return { ...capture.reproduction(), outcome };
};
