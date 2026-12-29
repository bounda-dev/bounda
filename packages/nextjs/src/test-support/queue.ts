const initial = () => ({
  sent: [] as {
    readonly message: Readonly<Record<string, unknown>>;
    readonly delaySeconds: number;
    readonly idempotencyKey: string;
    /**
     * Absent when it goes to whichever deployment is live as it arrives.
     */
    readonly to?: string;
  }[],
  /**
   * Whether the project may send to whichever deployment is live.
   */
  follows: false,
  failing: undefined as Error | undefined,
  /**
   * Whether it takes a message and never answers.
   */
  stalled: false,
  /**
   * How many times a message has been delivered, as the route is told.
   */
  deliveries: 1,
  retryAfter: undefined as number | undefined,
});

const store = globalThis as { queueOfTests?: ReturnType<typeof initial> };
store.queueOfTests ??= initial();

/**
 * What stands in for `@vercel/queue`, which speaks only to Vercel: what was sent, by whom and how.
 * The same for every evaluation of this module.
 */
export const queue = store.queueOfTests;

export const resetQueue = (): void => {
  Object.assign(queue, initial());
};

type Message = Readonly<Record<string, unknown>>;

interface SendOptions {
  readonly delaySeconds: number;
  readonly idempotencyKey: string;
}

export class ForbiddenError extends Error {}

const send = (message: Message, options: SendOptions, to?: string): void => {
  if (queue.failing) throw queue.failing;
  const { delaySeconds, idempotencyKey } = options;
  queue.sent.push({ message, delaySeconds, idempotencyKey, ...(to === undefined ? {} : { to }) });
};

export class Queue {
  async send(_topic: string, message: Message, options: SendOptions): Promise<void> {
    if (!queue.follows) throw new ForbiddenError("follow is not enabled for this project");
    send(message, options);
  }

  handleCallback(
    handler: (message: Message, metadata: { deliveryCount: number }) => Promise<void>,
    {
      retry,
    }: { retry: (error: unknown, metadata: { deliveryCount: number }) => { afterSeconds: number } },
  ): (request: Request) => Promise<Response> {
    return async (request) => {
      try {
        await handler((await request.json()) as Message, {
          deliveryCount: queue.deliveries,
        });
      } catch (error) {
        queue.retryAfter = retry(error, { deliveryCount: queue.deliveries }).afterSeconds;
      }
      return Response.json({ status: "success" });
    };
  }
}

export class QueueClient {
  readonly #to: string;

  constructor({ deploymentId = "own" }: { readonly deploymentId?: string }) {
    this.#to = deploymentId;
  }

  async send(_topic: string, message: Message, options: SendOptions): Promise<void> {
    send(message, options, this.#to);
    if (queue.stalled) await new Promise(() => undefined);
  }
}
