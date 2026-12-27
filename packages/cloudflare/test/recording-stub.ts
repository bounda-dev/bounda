import type { BoundaStub } from "../src/client.ts";

/**
 * A stand-in for a Bounda object's stub that records the arguments of every command, query and
 * operation on a person, a dead letter or a subscriber's failure, and answers each call with an empty success.
 */
export const recordingStub = (): {
  readonly stub: BoundaStub;
  readonly commands: unknown[][];
  readonly queries: unknown[][];
  readonly forgets: unknown[][];
  readonly exports: unknown[][];
  readonly deadLetters: unknown[][];
  readonly failures: unknown[][];
} => {
  const commands: unknown[][] = [];
  const queries: unknown[][] = [];
  const forgets: unknown[][] = [];
  const exports: unknown[][] = [];
  const deadLetters: unknown[][] = [];
  const failures: unknown[][] = [];
  const answer = async () => ({ ok: true, value: null });
  return {
    commands,
    queries,
    forgets,
    exports,
    deadLetters,
    failures,
    stub: {
      command: async (...args) => {
        commands.push(args);
        return answer();
      },
      forget: async (...args) => {
        forgets.push(args);
        return answer();
      },
      query: async (...args) => {
        queries.push(args);
        return answer();
      },
      lag: answer,
      status: answer,
      listSubscriberFailures: async (...args) => {
        failures.push(["list", ...args]);
        return answer();
      },
      getSubscriberFailure: async (...args) => {
        failures.push(["get", ...args]);
        return answer();
      },
      readEvents: answer,
      listDeadLetters: async (...args) => {
        deadLetters.push(["list", ...args]);
        return answer();
      },
      retryDeadLetter: async (...args) => {
        deadLetters.push(["retry", ...args]);
        return answer();
      },
      discardDeadLetter: async (...args) => {
        deadLetters.push(["discard", ...args]);
        return answer();
      },
      rebuildReadModel: answer,
      freezeTenant: answer,
      unfreezeTenant: answer,
      exportPersonalData: async (...args) => {
        exports.push(args);
        return answer();
      },
      streamPersonalData: async (...args) => {
        exports.push(["stream", ...args]);
        return { ok: true, value: new Blob([]).stream() };
      },
      getLaws: answer,
      recipientsOf: async (...args) => {
        exports.push(args);
        return answer();
      },
      restrict: async (...args) => {
        forgets.push(["restrict", ...args]);
        return answer();
      },
      forgetTenant: async (...args) => {
        forgets.push(["forgetTenant", ...args]);
        return answer();
      },
      exportTenant: async (...args) => {
        exports.push(["exportTenant", ...args]);
        return { ok: true, value: new Blob([]).stream() };
      },
      rotateTenantKey: async (...args) => {
        forgets.push(["rotateTenantKey", ...args]);
        return answer();
      },
      retireTenantKeys: async (...args) => {
        forgets.push(["retireTenantKeys", ...args]);
        return answer();
      },
      personalDataChanges: async (...args) => {
        forgets.push(["personalDataChanges", ...args]);
        return answer();
      },
      previewPersonalDataChanges: async (...args) => {
        forgets.push(["previewPersonalDataChanges", ...args]);
        return answer();
      },
      acceptPersonalDataChanges: async (...args) => {
        forgets.push(["acceptPersonalDataChanges", ...args]);
        return answer();
      },
      unrestrict: async (...args) => {
        forgets.push(["unrestrict", ...args]);
        return answer();
      },
      redact: async (...args) => {
        forgets.push(["redact", ...args]);
        return answer();
      },
    },
  };
};
