import { ForbiddenError, Queue, QueueClient } from "@vercel/queue";
import { digest } from "./digest.ts";
import { TOPIC } from "./wake-topic.ts";

const SECOND_MS = 1_000;
const DAY_SECONDS = 86_400;
// The longest Vercel keeps a message. A wake-up later than `MAX_DELAY_SECONDS` goes in steps, which
// leaves one that fails at the last of them a day of retries.
const RETENTION_SECONDS = 7 * DAY_SECONDS;
const MAX_DELAY_SECONDS = 6 * DAY_SECONDS;
const TAKE_OVER_MS = 60_000;

export interface WakeMessage {
  readonly tenant: string;
  /**
   * When it was to arrive, in milliseconds.
   */
  readonly at: number;
  /**
   * How many wake-ups in a row found work that has to wait for a retry.
   */
  readonly waits: number;
  /**
   * How many deployments passed it on, when any did.
   */
  readonly forwarded?: number;
  /**
   * Since when, in milliseconds, what it wakes keeps failing, once it has several times.
   */
  readonly failingSince?: number;
}

const pinned = (deployment: string | undefined): QueueClient =>
  new QueueClient(deployment === undefined ? {} : { deploymentId: deployment });

// Vercel does not let every project send to whichever deployment is live when the message arrives.
let follows = true;

const send = async (
  message: WakeMessage,
  { delaySeconds, deployment }: { readonly delaySeconds: number; readonly deployment?: string },
): Promise<void> => {
  const options = {
    delaySeconds,
    retentionSeconds: RETENTION_SECONDS,
    // The same wake-up asked for twice is delivered once. Never what a delivered one asks for: its
    // time has passed, and this one's has not.
    idempotencyKey: digest(
      JSON.stringify([
        process.env.VERCEL_DEPLOYMENT_ID,
        deployment,
        message.tenant,
        message.at,
        message.forwarded,
      ]),
    ),
  };
  if (deployment === undefined && follows) {
    try {
      await new Queue().send(TOPIC, message, options);
      return;
    } catch (error) {
      if (!(error instanceof ForbiddenError)) throw error;
      follows = false;
    }
  }
  await pinned(deployment).send(TOPIC, message, options);
};

/**
 * Has Vercel deliver a message at `at`, to the second, or before when it is too far.
 */
export const wakeAt = (message: WakeMessage): Promise<void> => {
  const now = Date.now();
  const furthest = now + MAX_DELAY_SECONDS * SECOND_MS;
  // Every request asks again for a wake-up that far: on the day, they all ask for the same step.
  const at =
    message.at <= furthest
      ? message.at
      : Math.floor(furthest / (DAY_SECONDS * SECOND_MS)) * DAY_SECONDS * SECOND_MS;
  const delaySeconds = Math.max(0, Math.ceil((at - now) / SECOND_MS));
  return send({ ...message, at }, { delaySeconds });
};

/**
 * When a message left now would take over work that its function did not end: the same time for all
 * that ask within a minute.
 */
export const takeOverAt = (): number =>
  Math.ceil((Date.now() + TAKE_OVER_MS) / TAKE_OVER_MS) * TAKE_OVER_MS;

const FAILING_MS = 300_000;

/**
 * Leaves, for a message that keeps failing, one that all those of its tenant share, so that what
 * visits leave while a database is down does not pile up. `false` once it has failed for as long as
 * Vercel would have tried.
 */
export const wakeWhileFailing = async (message: WakeMessage): Promise<boolean> => {
  const now = Date.now();
  const { tenant, waits, failingSince = now } = message;
  if (now - failingSince > RETENTION_SECONDS * SECOND_MS) return false;
  const at = (Math.floor(now / FAILING_MS) + 1) * FAILING_MS;
  await wakeAt({ tenant, at, waits, failingSince });
  return true;
};

/**
 * Passes a message that arrived on to `deployment`, which runs it without asking which is
 * live, unless it fails.
 */
export const forward = (message: WakeMessage, deployment: string): Promise<void> =>
  send({ ...message, forwarded: (message.forwarded ?? 0) + 1 }, { delaySeconds: 0, deployment });
