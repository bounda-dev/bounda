import { systemClock } from "../../contracts/clock.ts";
import type { Registry } from "../../modules/registry.ts";
import type { AppTestPorts } from "../../register/index.ts";
import { watchedDouble } from "../ports/watched-double.ts";
import type { Reproduction } from "./format.ts";

export interface PortDoubles {
  readonly ports: AppTestPorts;
  /**
   * Whether `error` is what a double rejected with, handed on as it was.
   */
  threw(error: unknown): boolean;
  /**
   * What the handlers called, `payment.gateway.refund`, and each port they read and called nothing
   * of, `order.notifier`, which a test has to give all the same.
   */
  used(): readonly string[];
  wasCalled(): boolean;
  /**
   * Leaves every later call without an answer, so what a replay left running ends there.
   */
  close(): void;
}

export interface CreatePortDoublesFunction {
  (args: {
    readonly registry: Pick<Registry, "aggregates" | "readModels">;
    readonly reproduction: Pick<Reproduction, "letter" | "ports">;
  }): PortDoubles;
}

// A handler that asks again until it hears what no double says would never end.
const CALLS_ANSWERED = 100_000;
// Timers run in between, and with them the limit of the replay, which promises alone would starve.
const CALLS_BETWEEN_TIMERS = 100;

// The letter's own message is left out of a reproduction, since it may quote a person.
const FAILED = "The port failed, as this double of it does";

const ignored = (): void => undefined;

const CHAIN = "then";

// A handler may leave what it makes of an answer unawaited, and a rejection nobody waits for would
// end the process the capture runs in.
const unwatched = (answer: Promise<unknown>): Promise<unknown> => {
  const heard = Promise.prototype.then.bind(answer);
  heard(undefined, ignored);
  return Object.defineProperties(answer, {
    [CHAIN]: { value: (...on: Parameters<typeof heard>) => unwatched(heard(...on)) },
  });
};

/**
 * A double of every port of the registry, so no replay reaches a provider.
 */
export const createPortDoubles: CreatePortDoublesFunction = ({
  registry,
  reproduction: { letter, ports: does },
}) => {
  const read = new Set<string>();
  const called = new Set<string>();
  let calls = 0;
  let isClosed = false;
  const thrown = new WeakSet<object>();

  const answer = async (): Promise<unknown> => {
    if (does === "resolve") return undefined;
    const error = Object.assign(new Error(FAILED), { name: letter.errorName });
    thrown.add(error);
    throw error;
  };

  const answered = (): Promise<unknown> => {
    calls += 1;
    if (!isClosed && calls <= CALLS_ANSWERED) {
      return unwatched(
        calls % CALLS_BETWEEN_TIMERS === 0
          ? new Promise<void>((resolve) => systemClock.after(0, resolve)).then(answer)
          : answer(),
      );
    }
    // Never, so whoever awaits it meets the handler's time-out; one that does not await is thrown at.
    if (calls <= CALLS_ANSWERED * 2) return new Promise(ignored);
    throw new Error("The handler calls its ports without end");
  };

  // Whatever the port is, a function or an object of them however deep.
  const doubleOf = (path: string): object =>
    new Proxy(ignored, {
      // A `then` would make a promise of it, for whoever awaits it.
      get: (_, key) =>
        typeof key === "symbol" || key === "then" ? undefined : doubleOf(`${path}.${key}`),
      apply: () => {
        called.add(path);
        return answered();
      },
    });

  const ports = Object.fromEntries(
    Object.entries({ ...registry.aggregates, ...registry.readModels }).map(([owner, entry]) => [
      owner,
      Object.fromEntries(
        Object.keys(entry.ports ?? {}).map((port) => {
          const path = `${owner}.${port}`;
          return [port, watchedDouble(doubleOf(path), () => read.add(path))];
        }),
      ),
    ]),
  );
  return {
    // Of every port there is, whichever the project registers.
    ports: ports as unknown as AppTestPorts,
    close: () => {
      isClosed = true;
    },
    threw: (error) => typeof error === "object" && error !== null && thrown.has(error),
    wasCalled: () => called.size > 0,
    used: () => [
      ...called,
      ...[...read].filter(
        (port) => ![...called].some((path) => path === port || path.startsWith(`${port}.`)),
      ),
    ],
  };
};
