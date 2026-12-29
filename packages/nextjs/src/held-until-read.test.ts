import { DEFAULT_TENANT_IDLE_MS } from "@bounda-dev/core/host";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { heldUntilRead } from "./held-until-read.ts";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

const setUp = (failure?: Error) => {
  const release = vi.fn();
  const closed = vi.fn();
  const source = async function* () {
    try {
      yield "one";
      if (failure !== undefined) throw failure;
      yield "two";
    } finally {
      closed();
    }
  };
  return { release, closed, parts: heldUntilRead(source(), release) };
};

describe("heldUntilRead", () => {
  it("releases once the last part is read, not before", async () => {
    const { release, parts } = setUp();
    const read: string[] = [];
    for await (const part of parts) {
      expect(release).not.toHaveBeenCalled();
      read.push(part);
    }
    expect(read).toEqual(["one", "two"]);
    expect(release).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("releases when a part fails", async () => {
    const failure = new Error("changed while it read");
    const { release, parts } = setUp(failure);
    const iterator = parts[Symbol.asyncIterator]();
    await iterator.next();
    await expect(iterator.next()).rejects.toBe(failure);
    expect(release).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("closes the parts and releases when the reader stops early", async () => {
    const { release, closed, parts } = setUp();
    for await (const _part of parts) break;
    expect(closed).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("releases, though the parts cannot be closed", async () => {
    const release = vi.fn();
    const source = (ending: object) =>
      heldUntilRead(
        { [Symbol.asyncIterator]: () => ({ next: async () => ({ value: 1 }), ...ending }) },
        release,
      )[Symbol.asyncIterator]();
    expect(await source({}).return?.("stopped")).toEqual({ done: true, value: "stopped" });
    expect(release).toHaveBeenCalledOnce();
    const down = new Error("database down");
    await expect(source({ return: () => Promise.reject(down) }).return?.()).rejects.toBe(down);
    expect(release).toHaveBeenCalledTimes(2);
  });

  it("releases what nobody reads, or nobody goes on reading", async () => {
    const unread = setUp();
    await vi.advanceTimersByTimeAsync(DEFAULT_TENANT_IDLE_MS - 1);
    expect(unread.release).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(unread.release).toHaveBeenCalledOnce();

    const halfRead = setUp();
    await vi.advanceTimersByTimeAsync(DEFAULT_TENANT_IDLE_MS - 1);
    await halfRead.parts[Symbol.asyncIterator]().next();
    await vi.advanceTimersByTimeAsync(DEFAULT_TENANT_IDLE_MS - 1);
    expect(halfRead.release).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(halfRead.release).toHaveBeenCalledOnce();
  });

  it("does not count the time a part takes to be read", async () => {
    const release = vi.fn();
    const slow = Promise.withResolvers<IteratorResult<string>>();
    const parts = heldUntilRead(
      { [Symbol.asyncIterator]: () => ({ next: () => slow.promise }) },
      release,
    );
    const reading = parts[Symbol.asyncIterator]().next();
    await vi.advanceTimersByTimeAsync(DEFAULT_TENANT_IDLE_MS * 2);
    expect(release).not.toHaveBeenCalled();
    slow.resolve({ value: "one" });
    expect(await reading).toEqual({ value: "one" });
  });
});
