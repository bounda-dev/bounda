import { ReadOnlyError } from "../contracts/errors.ts";

export interface RefusingFunction {
  <T extends object>(target: T, writes: readonly (keyof T)[], what: string): T;
}

// `target` as it is, but that each of `writes`, methods all, rejects with `ReadOnlyError`, which
// names `what` was opened to be read.
export const refusing: RefusingFunction = (target, writes, what) => {
  const refused: ReadonlySet<PropertyKey> = new Set(writes);
  return new Proxy(target, {
    get: (object, property) => {
      const member: unknown = Reflect.get(object, property, object);
      if (typeof member !== "function") return member;
      if (!refused.has(property)) return member.bind(object);
      return async () => {
        throw new ReadOnlyError(what);
      };
    },
  });
};
