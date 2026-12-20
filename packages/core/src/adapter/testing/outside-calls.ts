/// <reference types="node" />
import { AsyncLocalStorage } from "node:async_hooks";
import type { Adapter } from "../adapter.ts";

export interface Witnessed {
  readonly adapter: Adapter;
  /**
   * Every call refused, by the name it was made under: `storage.indexKeys.get`.
   */
  readonly calls: readonly string[];
}

export interface WitnessedFunction {
  /**
   * `entering` runs as the work of each transaction begins, so a test can move its clock between
   * what the caller read before the transaction and what it does inside.
   */
  (adapter: Adapter, entering?: () => void): Witnessed;
}

interface Transaction {
  readonly database: object;
  open: boolean;
}

// The transactions whose work the code running now is part of, whatever it awaited since.
const running = new AsyncLocalStorage<readonly Transaction[]>();

const isPort = (value: unknown): value is object =>
  typeof value === "object" &&
  value !== null &&
  Object.getPrototypeOf(value) === Object.prototype &&
  Object.values(value).some((member) => typeof member === "function");

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  typeof value === "object" && value !== null && typeof Reflect.get(value, "then") === "function";

type Work = (transaction: unknown) => Promise<unknown>;

const isWork = (value: unknown): value is Work => typeof value === "function";

/**
 * The adapter with every call on what it hands out refused while the caller is inside the work of
 * a transaction of the same adapter, unless it goes through the stores that transaction was given.
 * A database with one connection, as a local SQLite file, makes such a call wait for the
 * transaction, which waits for the call: the app stops there for good. Here it throws instead, on
 * any adapter, with the call's name.
 */
export const witnessed: WitnessedFunction = (adapter, entering) => {
  const database = {};
  const calls: string[] = [];

  const refuse = (name: string): void => {
    const inside = (running.getStore() ?? []).some(
      (transaction) => transaction.open && transaction.database === database,
    );
    if (!inside) return;
    calls.push(name);
    throw new Error(`${name} was called inside a transaction of its database, outside it`);
  };

  const inside =
    (work: Work): Work =>
    async (given) => {
      const transaction: Transaction = { database, open: true };
      try {
        return await running.run([...(running.getStore() ?? []), transaction], () => {
          entering?.();
          return work(given);
        });
      } finally {
        // What the work started and did not wait for is no longer part of it.
        transaction.open = false;
      }
    };

  // `Storage.transact` and `ReadModelRebuild.transact` take the work; `ReadModelStorage.transact`,
  // arguments that hold it.
  const transacting = (argument: unknown): unknown => {
    if (isWork(argument)) return inside(argument);
    if (typeof argument !== "object" || argument === null) return argument;
    const work: unknown = Reflect.get(argument, "work");
    return isWork(work) ? { ...argument, work: inside(work) } : argument;
  };

  const watched = <T>(value: T, name: string): T => {
    if (!isPort(value)) return value;
    return new Proxy(value, {
      get: (target, property, receiver) => {
        const member: unknown = Reflect.get(target, property, receiver);
        const called = `${name}.${String(property)}`;
        if (typeof member !== "function") return watched(member, called);
        return (...given: unknown[]) => {
          refuse(called);
          const result: unknown = Reflect.apply(
            member,
            target,
            property === "transact" ? given.map(transacting) : given,
          );
          return isThenable(result)
            ? Promise.resolve(result).then((settled) => watched(settled, `${called}()`))
            : watched(result, `${called}()`);
        };
      },
    });
  };

  return { adapter: watched(adapter, "adapter"), calls };
};
