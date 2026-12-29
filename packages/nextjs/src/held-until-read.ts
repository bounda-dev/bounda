import { DEFAULT_TENANT_IDLE_MS } from "@bounda-dev/core/host";

export interface HeldUntilReadFunction {
  <Part>(parts: AsyncIterable<Part>, release: () => void): AsyncIterable<Part>;
}

/**
 * The same parts, calling `release` once they are read to the end, fail or are stopped early, or
 * once nobody has asked for the next one in `DEFAULT_TENANT_IDLE_MS`: Next.js answers a `HEAD` with
 * a response whose body it neither reads nor cancels.
 */
export const heldUntilRead: HeldUntilReadFunction = <Part>(
  parts: AsyncIterable<Part>,
  release: () => void,
): AsyncIterable<Part> => {
  let abandoned: NodeJS.Timeout | undefined;
  const awaitReader = (): void => {
    clearTimeout(abandoned);
    abandoned = setTimeout(release, DEFAULT_TENANT_IDLE_MS).unref();
  };
  const end = (): void => {
    clearTimeout(abandoned);
    release();
  };
  awaitReader();
  return {
    [Symbol.asyncIterator]: () => {
      const iterator = parts[Symbol.asyncIterator]();
      return {
        next: async () => {
          clearTimeout(abandoned);
          try {
            const result = await iterator.next();
            if (result.done === true) end();
            else awaitReader();
            return result;
          } catch (error) {
            end();
            throw error;
          }
        },
        return: async (value?: unknown) => {
          try {
            return (await iterator.return?.(value)) ?? { done: true, value };
          } finally {
            end();
          }
        },
      };
    },
  };
};
