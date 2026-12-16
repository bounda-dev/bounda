import { afterEach, describe, expect, it, vi } from "vitest";
import { memory } from "../../memory/index.ts";
import { freshMark, sealRows, sealsUnder, setSeals } from "./seal-marks.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

const drawn = (high: number, low: number): void => {
  vi.spyOn(crypto, "getRandomValues").mockImplementation((array) => {
    (array as Uint32Array).set([high, low]);
    return array;
  });
};

describe("freshMark", () => {
  it("draws 52 bits a checkpoint holds exactly, never 0", () => {
    drawn(0, 0);
    expect(freshMark()).toBe(1);
    drawn(0xffffffff, 0xffffffff);
    expect(freshMark()).toBe(2 ** 52);
    drawn(2 ** 20 + 1, 2);
    expect(freshMark()).toBe(2 ** 32 + 3);
  });

  it("takes another mark on each call", () => {
    expect(new Set(Array.from({ length: 100 }, () => freshMark())).size).toBe(100);
  });
});

describe("sealsUnder", () => {
  it("reads the rows under the prefix, per what follows it, those at 0 left out", () => {
    expect(
      sealsUnder(
        [
          { subscriber: "seals:customer.NameSet", position: 4 },
          { subscriber: "seals:customer.AddressSet", position: 0 },
          { subscriber: "other:customer.NameSet", position: 5 },
          { subscriber: "seals", position: 6 },
        ],
        "seals:",
      ),
    ).toEqual(new Map([["customer.NameSet", 4]]));
  });
});

describe("sealRows", () => {
  it("leaves the seals under the prefix, and 0 for a type held and not sealed", () => {
    expect(
      sealRows(
        "seals:",
        new Map([
          ["customer.NameSet", 4],
          ["loyalty.PointsSet", 9],
        ]),
        new Map([
          ["customer.NameSet", 3],
          ["customer.AddressSet", 2],
        ]),
      ),
    ).toEqual({
      "seals:customer.NameSet": 4,
      "seals:customer.AddressSet": 0,
      "seals:loyalty.PointsSet": 9,
    });
  });
});

describe("setSeals", () => {
  it("replaces what the rows under the prefix held, and no other row", async () => {
    const { checkpointStore } = await memory().createStorage();
    await checkpointStore.set("seals:customer.AddressSet", 2);
    await checkpointStore.set("other:customer.AddressSet", 2);
    await setSeals(checkpointStore, "seals:", new Map([["customer.NameSet", 4]]));
    expect(sealsUnder(await checkpointStore.list(), "seals:")).toEqual(
      new Map([["customer.NameSet", 4]]),
    );
    expect(await checkpointStore.get("other:customer.AddressSet")).toBe(2);
  });
});
