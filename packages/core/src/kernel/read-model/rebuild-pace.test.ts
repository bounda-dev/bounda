import { describe, expect, it } from "vitest";
import { createRebuildPace, type PacedBatch } from "./rebuild-pace.ts";

const ALL = Number.POSITIVE_INFINITY;

const batch = (size: number, payload: unknown = { total: 1 }): PacedBatch => ({
  events: Array.from({ length: size }, () => ({ payload })),
  done: size,
  runs: 1,
  ms: 10,
});

// The sizes it asks for, one batch after another, each as `of` says it went.
const sizesOf = (
  batchSize: number,
  batches: number,
  of: (size: number, index: number) => PacedBatch = (size) => batch(size),
): readonly number[] => {
  const pace = createRebuildPace({ batchSize, maxMs: 250 });
  return Array.from({ length: batches }, (_, index) => {
    const size = pace.next(ALL);
    pace.took(of(size, index));
    return size;
  });
};

describe("createRebuildPace", () => {
  it("grows to five times batchSize while batches go through whole", () => {
    expect(sizesOf(100, 5)).toEqual([100, 200, 400, 500, 500]);
  });

  it("goes no further than a thousand events, unless batchSize does", () => {
    expect(sizesOf(300, 4)).toEqual([300, 600, 1_000, 1_000]);
    expect(sizesOf(2_000, 2)).toEqual([2_000, 2_000]);
  });

  it("goes back to what a batch had time for, and never under batchSize", () => {
    const done = [100, 200, 250, 250, 40];
    expect(
      sizesOf(100, 7, (size, index) => ({ ...batch(size), done: done[index] ?? size })),
    ).toEqual([100, 200, 400, 250, 250, 100, 100]);
  });

  it("grows only while twice as many events would fit in the time a batch has", () => {
    const of = (each: number) => (size: number) => ({ ...batch(size), ms: size * each });
    expect(sizesOf(100, 4, of(0.625))).toEqual([100, 200, 400, 400]);
    expect(sizesOf(100, 3, of(0.626))).toEqual([100, 200, 200]);
    expect(sizesOf(100, 2, of(0))).toEqual([100, 100]);
  });

  it("halves a batch that ran over its time whole", () => {
    const ms = [10, 10, 251];
    expect(sizesOf(100, 5, (size, index) => ({ ...batch(size), ms: ms[index] ?? 10 }))).toEqual([
      100, 200, 400, 200, 200,
    ]);
  });

  it("tries a larger one again once ten batches went well", () => {
    const sizes = sizesOf(100, 25, (size, index) => ({
      ...batch(size),
      ms: index === 0 ? 251 : 10,
    }));
    expect(sizes.slice(0, 11)).toEqual(Array.from({ length: 11 }, () => 100));
    expect(sizes.slice(11, 21)).toEqual(Array.from({ length: 10 }, () => 200));
    expect(sizes.slice(21)).toEqual([400, 400, 400, 400]);
  });

  it("stays at batchSize once a batch was projected again for a key it lacked", () => {
    expect(
      sizesOf(100, 25, (size, index) => ({ ...batch(size), runs: index === 2 ? 2 : 1 })),
    ).toEqual([100, 200, 400, ...Array.from({ length: 22 }, () => 100)]);
  });

  it("reads no more large events at once than memory has room for", () => {
    const text = (length: number): string => "x".repeat(length - 2);
    expect(sizesOf(100, 4, (size) => batch(size, text(10_000)))).toEqual([100, 200, 400, 400]);
    expect(sizesOf(100, 2, (size) => batch(size, text(150_000)))).toEqual([100, 100]);
    const fewLarge = (size: number): PacedBatch => ({
      ...batch(size),
      events: Array.from({ length: size }, (_, index) => ({
        payload: index % 10 === 1 ? text(200_000) : 1,
      })),
    });
    expect(sizesOf(100, 3, fewLarge)).toEqual([100, 199, 198]);
  });

  it("does not grow over payloads it cannot measure, and does over empty ones", () => {
    expect(sizesOf(100, 2, (size) => batch(size, { total: 1n }))).toEqual([100, 100]);
    expect(
      sizesOf(100, 2, (size) => ({
        ...batch(size),
        events: batch(size).events.map(() => ({ payload: undefined })),
      })),
    ).toEqual([100, 200]);
  });

  it("asks for whole events, and for no more than are left past a batchSize", () => {
    const pace = createRebuildPace({ batchSize: 10, maxMs: 250 });
    pace.took(batch(10));
    pace.took(batch(20));
    expect([pace.next(ALL), pace.next(25), pace.next(12.5), pace.next(0.5)]).toEqual([
      40, 25, 13, 10,
    ]);
  });
});
