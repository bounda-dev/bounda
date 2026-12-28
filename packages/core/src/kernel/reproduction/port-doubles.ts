import type { Registry } from "../../modules/registry.ts";
import type { TestPortsChoice } from "../../register/index.ts";

export interface PortDoubles {
  readonly ports: TestPortsChoice;
  /**
   * What the handlers called, in order, once each: `order.notifier`, `payment.gateway.refund`.
   */
  readonly called: ReadonlySet<string>;
}

export interface CreatePortDoublesFunction {
  (args: {
    readonly registry: Pick<Registry, "aggregates" | "readModels">;
    /**
     * What each call returns.
     */
    readonly answer: () => Promise<unknown>;
  }): PortDoubles;
}

// Whatever the port is, a function or an object of them however deep.
const doubleOf = (path: string, called: Set<string>, answer: () => Promise<unknown>): unknown =>
  new Proxy(() => undefined, {
    // A `then` would make a promise of it, for whoever awaits it.
    get: (_, key) =>
      typeof key === "symbol" || key === "then"
        ? undefined
        : doubleOf(`${path}.${key}`, called, answer),
    apply: () => {
      called.add(path);
      const answered = answer();
      // A rejection no handler waits for would end the process the capture runs in.
      answered.catch(() => undefined);
      return answered;
    },
  });

/**
 * A double of every port of the registry, so no replay reaches a provider.
 */
export const createPortDoubles: CreatePortDoublesFunction = ({ registry, answer }) => {
  const called = new Set<string>();
  const ports = Object.fromEntries(
    Object.entries({ ...registry.aggregates, ...registry.readModels }).map(([owner, entry]) => [
      owner,
      Object.fromEntries(
        Object.keys(entry.ports ?? {}).map((port) => [
          port,
          doubleOf(`${owner}.${port}`, called, answer),
        ]),
      ),
    ]),
  );
  return { ports, called };
};
