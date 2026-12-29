import { inspect } from "node:util";
import {
  BoundaError,
  ConcurrencyError,
  DomainError,
  ForgetLedgerUnavailableError,
  type Rejection,
  RestoreUnreconciledError,
  ValidationError,
} from "@bounda-dev/core";
import { runtimeText } from "@bounda-dev/core/adapter";
import { redirect } from "next/navigation.js";
import { describe, expect, it } from "vitest";
import { partsWithoutText, withoutText } from "./without-text.ts";

const omitted = (thrown: unknown): Error & Readonly<Record<string, unknown>> =>
  withoutText(thrown, "omit") as Error & Readonly<Record<string, unknown>>;

// All a console or an error tracker can read of an error.
const everythingIn = (error: Error): string =>
  [
    inspect(error, { showHidden: true, depth: 9 }),
    String(error),
    error.stack,
    JSON.stringify(error),
  ].join("\n");

class DatabaseError extends Error {
  readonly code = "23505";
  readonly detail = "Key (email)=(ada@example.com) already exists.";
}

const thrownBy = (work: () => unknown): unknown => {
  try {
    work();
  } catch (error) {
    return error;
  }
  throw new Error("it did not throw");
};

describe("withoutText", () => {
  it("keeps an error's class, code and lines, and nothing else it carries", () => {
    const error = new DatabaseError("duplicate ada@example.com", {
      cause: new Error("ada@example.com"),
    });
    const bare = omitted(error);
    expect(bare).not.toBe(error);
    expect(bare).toBeInstanceOf(DatabaseError);
    expect(bare.code).toBe("23505");
    expect(bare.stack?.split("\n")[0]).toMatch(/^DatabaseError: .*BOUNDA_ERROR_TEXT=include/);
    expect(bare.stack?.split("\n").slice(1)).toEqual(error.stack?.split("\n").slice(1));
    expect(bare.stack).toContain("without-text.test.ts");
    expect(everythingIn(bare)).not.toContain("ada@example.com");
    expect(error.message).toBe("duplicate ada@example.com");
  });

  it("throws it whole with include", () => {
    const error = new DatabaseError("duplicate ada@example.com");
    expect(withoutText(error, "include")).toBe(error);
  });

  it("finds the lines of the stack whatever the message looks like, and when it changed since", () => {
    const multiline = new Error("no\n    at ada@example.com (/a.ts:1:2)\nada@example.com");
    expect(everythingIn(omitted(multiline))).not.toContain("ada@example.com");
    const reworded = new Error("no\n    at ada@example.com (/a.ts:1:2)\nend");
    // Reading it writes it, with the message it has then.
    reworded.stack += "\n";
    expect(reworded.stack).toContain("ada@example.com");
    reworded.message = "it failed";
    const bare = omitted(reworded);
    expect(everythingIn(bare)).not.toContain("ada@example.com");
    expect(bare.stack).toContain("without-text.test.ts");
  });

  it("keeps the lines of what runs in no file", () => {
    const error = new Error("boom");
    const frames = [
      "    at new Promise (<anonymous>)",
      "    at async Promise.all (index 0)",
      "    at Array.map (native)",
      "    at file:///app/a.js:1:2",
      "    at run (/app/b c.js:10:20)",
    ];
    error.stack = ["Error: boom", ...frames, "    at ada (somewhere)", "at x:1:2", ""].join("\n");
    expect(omitted(error).stack?.split("\n").slice(1)).toEqual(frames);
  });

  it("takes an error with no stack", () => {
    const error = new Error("ada@example.com");
    Reflect.set(error, "stack", undefined);
    expect(omitted(error).stack).toMatch(/^Error: [^\n]*$/);
  });

  it.each([
    new ValidationError("Invalid command", [{ path: ["email"], message: "ada is no email" }]),
    new DomainError({ code: "Taken", message: "ada is taken" } as Rejection),
  ])("leaves a refusal as it is: %s", (refusal) => {
    expect(withoutText(refusal, "omit")).toBe(refusal);
  });

  it("leaves out why a refusal came about, which a store may word, and nothing else of it", () => {
    const refusal = Object.assign(new RestoreUnreconciledError(new Error("ada@example.com")), {
      issues: [{ message: "for the caller" }],
    });
    const bare = omitted(refusal);
    expect(bare).toBeInstanceOf(RestoreUnreconciledError);
    expect(bare.message).toBe(refusal.message);
    expect(bare).toMatchObject({ code: "RESTORE_UNRECONCILED", issues: refusal.issues });
    expect(bare.stack).toContain("without-text.test.ts");
    expect(everythingIn(bare)).not.toContain("ada@example.com");
  });

  it("keeps the message and the fields of what Bounda words from names and ids, without its cause", () => {
    const conflict = new ConcurrencyError({
      streamId: "order:o-1",
      expectedVersion: 1,
      actualVersion: 2,
    });
    const bare = omitted(conflict);
    expect(bare).toBeInstanceOf(ConcurrencyError);
    expect(bare).toMatchObject({
      name: "ConcurrencyError",
      message: conflict.message,
      code: conflict.code,
      streamId: "order:o-1",
      expectedVersion: 1,
      actualVersion: 2,
    });
    // As when a handler that called the app again rethrows it.
    expect(omitted(bare)).toMatchObject({ message: conflict.message, streamId: "order:o-1" });

    const unavailable = omitted(new ForgetLedgerUnavailableError(new Error("ada@example.com")));
    expect(unavailable.refusal).toBeNull();
    expect(everythingIn(unavailable)).not.toContain("ada@example.com");
    const vouched = Object.assign(runtimeText(new Error("no binding DB")), {
      cause: "ada@example.com",
      row: { email: "ada@example.com" },
    });
    expect(omitted(vouched).message).toBe("no binding DB");
    expect(everythingIn(omitted(vouched))).not.toContain("ada@example.com");
  });

  it("leaves out the message of any other error of Bounda's", () => {
    const bare = omitted(new BoundaError("ODD", "ada@example.com"));
    expect(bare).toMatchObject({ name: "BoundaError", code: "ODD" });
    expect(everythingIn(bare)).not.toContain("ada@example.com");
  });

  it("keeps the name code goes by, of an error whose class only reads it", () => {
    const aborted = omitted(new DOMException("ada@example.com", "AbortError"));
    expect(aborted.name).toBe("AbortError");
    expect(aborted).toBeInstanceOf(DOMException);
    expect(everythingIn(aborted)).not.toContain("ada@example.com");
  });

  it("leaves out a code or a digest that is no plain value, and adds none the error lacks", () => {
    const odd = Object.assign(new Error("boom"), {
      code: { email: "ada@example.com" },
      digest: ["ada@example.com"],
    });
    expect(everythingIn(omitted(odd))).not.toContain("ada@example.com");
    expect(Object.keys(omitted(new Error("boom")))).toEqual([]);
    expect(Object.keys(omitted("boom"))).toEqual([]);
  });

  it("throws an error whoever receives it can add to, as Next.js does, with its code in sight", () => {
    const bare = omitted(Object.assign(new Error("boom"), { code: "E1", digest: "mine" }));
    expect(JSON.parse(JSON.stringify(bare))).toEqual({ code: "E1", digest: "mine" });
    Object.assign(bare, { digest: "theirs", stack: "mapped" });
    expect(bare).toMatchObject({ digest: "theirs", stack: "mapped" });
  });

  it("keeps what tells Next.js a redirect", () => {
    const thrown = thrownBy(() => redirect("/sign-in")) as { readonly digest: string };
    expect(omitted(thrown).digest).toBe(thrown.digest);
    expect(thrown.digest).toContain("/sign-in");
  });

  it.each(["ada@example.com", null, undefined, { email: "ada@example.com" }])(
    "throws an error for what is none: %j",
    (thrown) => {
      const bare = omitted(thrown);
      expect(bare).toBeInstanceOf(Error);
      expect(bare.stack).toBe(`Error: ${bare.message}`);
      expect(everythingIn(bare)).not.toContain("ada@example.com");
      expect(omitted({ code: 7, digest: "mine" })).toMatchObject({ code: 7, digest: "mine" });
    },
  );
});

describe("partsWithoutText", () => {
  it("closes the parts when their reader stops early", async () => {
    let closed = false;
    const parts = (async function* () {
      try {
        yield 1;
        yield 2;
      } finally {
        closed = true;
      }
    })();
    for await (const part of partsWithoutText(parts, "omit")) {
      expect(part).toBe(1);
      break;
    }
    expect(closed).toBe(true);
  });

  it("stops parts that have nothing to close, and hides why closing them failed", async () => {
    const next = async () => ({ done: false as const, value: 1 });
    const plain = partsWithoutText({ [Symbol.asyncIterator]: () => ({ next }) }, "omit");
    expect(await plain[Symbol.asyncIterator]().return?.("end")).toEqual({
      done: true,
      value: "end",
    });
    const failing = partsWithoutText(
      {
        [Symbol.asyncIterator]: () => ({
          next,
          return: () => Promise.reject(new Error("ada@example.com")),
        }),
      },
      "omit",
    );
    await expect(failing[Symbol.asyncIterator]().return?.()).rejects.toThrow(/BOUNDA_ERROR_TEXT/);
  });
});
