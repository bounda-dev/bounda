import type { StoredDeadLetter } from "../../adapter/storage/dead-letter-store.ts";
import type { EventStore } from "../../adapter/storage/event-store.ts";
import type { PersonStore } from "../../adapter/storage/person-store.ts";
import { DeadLetterNotRetriableError } from "../../contracts/errors.ts";
import { BOUNDA_AGGREGATE } from "../../modules/bounda-events.ts";
import type { RestrictionBasis } from "../../modules/personal-data.ts";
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
  type KnownPersonsFunction,
  type ReproducibleLetter,
  type ReproductionCapture,
} from "./capture.ts";
import type { Reproduction } from "./format.ts";
import { type Replayed, replay } from "./replay.ts";

/**
 * How the failure of a reproduction compares with the one it was captured from. It is what the test
 * does, where each port left out has the same double as here.
 *
 * - `repeats`: the retry fails with the same error, class, code and message.
 * - `unconfirmed`: it fails with an error of the same class and code, but the letter's message can no
 *   longer be read, so it may be another failure: one of the values that are now `null` for the same
 *   reason. `ports` are those it read and never called, whose plain values a double does not have.
 * - `ports`: the handler used the ports in `ports`, and Bounda does not store what they did. `when`
 *   says what of them makes it fail the same: `resolve`, with a promise of nothing, or `reject`, with
 *   an error of the class the letter keeps; `null` when neither is known to, so it depends on an
 *   answer only you can write, or on one that never came.
 * - `differs`: it calls no port, though it may read those in `ports`, and fails with `error` instead,
 *   or goes through when that is `null`. It may depend on the exact value of a field in `personal`,
 *   or on what no event holds.
 */
export type ReproductionOutcome =
  | { readonly status: "repeats" }
  | { readonly status: "unconfirmed"; readonly ports: readonly string[] }
  | {
      readonly status: "ports";
      readonly ports: readonly string[];
      readonly when: "resolve" | "reject" | null;
    }
  | {
      readonly status: "differs";
      readonly error: ErrorIdentity | null;
      readonly ports: readonly string[];
    };

/**
 * What `app.captureReproduction` returns.
 */
export interface CapturedFailure {
  /**
   * What `createTestApp` takes as `reproduction`: JSON to write to a file, with the personal values replaced.
   */
  readonly reproduction: Reproduction;
  readonly outcome: ReproductionOutcome;
  /**
   * The fields whose value the file replaces, or holds as `null` where it cannot be read or made up,
   * `customer.CustomerRegistered.email`: those marked personal, and any that holds the same as one.
   */
  readonly personal: readonly string[];
}

export interface ReproduceArgs {
  readonly letter: StoredDeadLetter;
  readonly registry: Registry;
  readonly env: AppEnv;
  readonly tenant: string;
  readonly eventStore: Pick<EventStore, "load" | "readByPerson" | "firstPositions">;
  readonly aggregates: AggregatesRuntime;
  readonly keys: PersonalKeys;
  readonly persons: Pick<PersonStore, "get" | "restrictions">;
  /**
   * The basis the failed handler processes restricted data on.
   */
  readonly basis: RestrictionBasis | undefined;
  /**
   * Given each person whose data is read, as it is read.
   */
  readonly read: Set<string>;
}

export interface ReproduceFunction {
  (args: ReproduceArgs): Promise<CapturedFailure>;
}

const reproducible = (letter: StoredDeadLetter): ReproducibleLetter => {
  const { kind } = letter;
  if (kind !== "recipient" && letter.aggregateType !== BOUNDA_AGGREGATE) return { ...letter, kind };
  const what = kind === "recipient" ? "a recipient's notice" : "of an event of Bounda's own";
  throw runtimeText(
    new DeadLetterNotRetriableError(
      `Dead letter "${letter.id}" is ${what}, which cannot be reproduced`,
    ),
  );
};

// What two runs of one handler never word alike: the ids each makes, the moment it runs at, and
// the time-out it met, which a test app does not take from the app's configuration.
const RUN_SPECIFIC =
  /\bwithin \d+ms$|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|\b(?:id|seed)-\d+\b|\d{4}-\d{2}-\d{2}T[\d:.]+Z/gi;

const worded = (message: string): string => message.replace(RUN_SPECIFIC, "#");

interface Failure extends ErrorIdentity {
  // `null` when it cannot be read any more.
  readonly message: string | null;
}

type Likeness = "same" | "unconfirmed" | "other";

const likenessOf = (
  { errorName, errorCode, message }: Failure,
  { failure }: Pick<Replayed, "failure">,
  capture: ReproductionCapture,
): Likeness => {
  if (failure === null) return "other";
  const identity = errorIdentity(failure.error);
  if (identity.errorName !== errorName || identity.errorCode !== errorCode) return "other";
  if (message === null) return "unconfirmed";
  const replayed = worded(errorDetails(failure.error).message);
  return capture.messages(message).map(worded).includes(replayed) ? "same" : "other";
};

interface KnownPersonsFromArgs {
  readonly keys: Pick<PersonalKeys, "listMany">;
  readonly persons: Pick<PersonStore, "get">;
  readonly eventStore: Pick<EventStore, "firstPositions">;
}

// A person without a key, as nothing about them is personal or it was forgotten, has an event about
// them. A row of their own alone is what a restriction leaves of someone nothing else is stored of:
// read one by one, it is looked for only where a value is the whole id.
const knownPersons =
  ({ keys, persons, eventStore }: KnownPersonsFromArgs): KnownPersonsFunction =>
  async ({ texts, words }) => {
    const all = [...new Set([...texts, ...words])];
    const keyed = await keys.listMany(all);
    const met = await eventStore.firstPositions(all.filter((text) => !keyed.has(text)));
    const rows = await Promise.all(
      texts.map(async (text) =>
        !keyed.has(text) && !met.has(text) && (await persons.get(text)) !== null ? text : null,
      ),
    );
    return new Set([...keyed.keys(), ...met.keys(), ...rows.filter((text) => text !== null)]);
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
  basis,
  read,
}) => {
  const letter = reproducible(stored);
  const restricted = restrictedAmong(persons);
  const capture = await createReproductionCapture({
    letter,
    eventStore,
    aggregates,
    keys,
    restricted,
    basis,
    known: knownPersons({ keys, persons, eventStore }),
    persons: read,
  });

  const isWithheld = (await Promise.all(textPersons(letter).map(restricted))).includes(true);
  const text = isWithheld
    ? null
    : await openedText(openTextWith(sealedKeys(keys)), letterText(letter));
  const failed: Failure = {
    errorName: letter.errorName,
    ...(letter.errorCode === undefined ? {} : { errorCode: letter.errorCode }),
    message: text?.errorMessage ?? null,
  };

  const replayed = async (ports: Reproduction["ports"]): Promise<Replayed> => {
    const asked = new Set<string>();
    for (;;) {
      const { reproduction } = capture.reproduction(ports);
      const result = await replay({ registry, env, tenant, reproduction });
      let added = false;
      for (const stream of result.read) {
        const key = JSON.stringify(stream);
        if (asked.has(key)) continue;
        asked.add(key);
        if (await capture.add(stream)) added = true;
      }
      if (!added) return result;
    }
  };

  const outcomeOf = async (): Promise<ReproductionOutcome> => {
    const { ports, called, ...answered } = await replayed("resolve");
    const likeness = likenessOf(failed, answered, capture);
    if (likeness === "same") {
      return ports.length === 0
        ? { status: "repeats" }
        : { status: "ports", ports, when: "resolve" };
    }
    if (!called) {
      if (likeness === "unconfirmed") return { status: "unconfirmed", ports };
      const { failure } = answered;
      return {
        status: "differs",
        error: failure === null ? null : errorIdentity(failure.error),
        ports,
      };
    }
    // An error of Bounda's own is no provider's: it came of what the port answered. And one whose
    // message is unreadable may be the handler's, which a double that takes its class would hide.
    if (failed.errorCode !== undefined || failed.message === null)
      return { status: "ports", ports, when: null };
    const rejected = await replayed("reject");
    return {
      status: "ports",
      ports: [...new Set([...ports, ...rejected.ports])],
      when:
        rejected.failure?.isOfPort === true || likenessOf(failed, rejected, capture) === "same"
          ? "reject"
          : null,
    };
  };
  const outcome = await outcomeOf();
  const isRejected = outcome.status === "ports" && outcome.when === "reject";
  return { ...capture.reproduction(isRejected ? "reject" : "resolve"), outcome };
};
