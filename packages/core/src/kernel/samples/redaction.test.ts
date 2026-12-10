import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createRedactor } from "./redaction.ts";

const sealed = (person: string) => ({
  $personal: { person, key: "k", iv: "i", data: "d" },
});

const UUID = "0b8f4c1e-7a52-4d3b-9e61-2f4a8c5d7e90";

describe("createRedactor", () => {
  it("turns sealed envelopes into null at any depth", () => {
    const redact = createRedactor();
    expect(
      redact({
        value: { a: sealed("p"), b: { c: [sealed("p"), 1] }, d: "clear" },
        persons: [],
      }),
    ).toEqual({ a: null, b: { c: [null, 1] }, d: "clear" });
  });

  it("replaces a person id wherever it appears as a value, keeping the rest", () => {
    const redact = createRedactor();
    const out = redact({
      value: { owner: "usr_Ab12-xY", list: ["usr_Ab12-xY", "other"], other: "kept" },
      persons: ["usr_Ab12-xY"],
    }) as { owner: string; list: string[]; other: string };
    expect(out.owner).not.toBe("usr_Ab12-xY");
    expect(out.list).toEqual([out.owner, "other"]);
    expect(out.other).toBe("kept");
  });

  it("keeps length, separators and the class of each character", () => {
    const redact = createRedactor();
    const id = "usr_Ab12-xY";
    const out = redact({ value: id, persons: [id] }) as string;
    expect(out).toHaveLength(id.length);
    const classOf = (char: string): string =>
      /[0-9]/.test(char)
        ? "digit"
        : /[a-z]/.test(char)
          ? "lower"
          : /[A-Z]/.test(char)
            ? "upper"
            : char;
    expect([...out].map(classOf)).toEqual([...id].map(classOf));
  });

  it("gives a UUID a stand-in that is still a UUID of the same version and variant", () => {
    const redact = createRedactor();
    const out = redact({ value: UUID, persons: [UUID] }) as string;
    expect(out).not.toBe(UUID);
    expect(z.uuid().safeParse(out).success).toBe(true);
    expect(out[14]).toBe(UUID[14]);
    expect(out[19]).toBe(UUID[19]);
  });

  const standInOfId = (id: string): string =>
    createRedactor()({ value: id, persons: [id] }) as string;

  it("gives a ULID, hex, cuid and cuid2 id a stand-in the same schema accepts", () => {
    const ulid = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const hex = "9f86d081884c7d659a2feaa0c55ad015";
    const cuid = "cjld2cjxh0000qzrmn831i7rn";
    const cuid2 = "tz4a98xxat96iws9zmbrgj3a";
    for (const id of [ulid, ulid.toLowerCase()]) {
      const out = standInOfId(id);
      expect(out).not.toBe(id);
      expect(z.ulid().safeParse(out).success).toBe(true);
    }
    expect(z.hex().safeParse(standInOfId(hex)).success).toBe(true);
    expect(standInOfId(hex)).not.toBe(hex);
    expect(z.cuid().safeParse(standInOfId(cuid)).success).toBe(true);
    expect(z.cuid2().safeParse(standInOfId(cuid2)).success).toBe(true);
  });

  it("gives an all-hex id of ULID length a stand-in both z.hex() and z.ulid() accept", () => {
    for (const id of ["01234567890abcdef0123456ab", "01234567890ABCDEF0123456AB"]) {
      const out = standInOfId(id);
      expect(out).not.toBe(id);
      expect(z.hex().safeParse(out).success).toBe(true);
      expect(z.ulid().safeParse(out).success).toBe(true);
    }
  });

  it("keeps a short lowercase tag before a mixed-case base62 id", () => {
    const id = "cus_NffrFeUfNVHib";
    const out = standInOfId(id);
    expect(z.string().startsWith("cus_").safeParse(out).success).toBe(true);
    expect(out).not.toBe(id);
    expect(out).toHaveLength(id.length);
  });

  it("gives a TypeID a stand-in its validator accepts", () => {
    const id = "user_01h455vb4pex5vsknk084sn02q";
    const out = standInOfId(id);
    expect(out).not.toBe(id);
    expect(out).toMatch(/^user_[0-7][0-9a-hjkmnp-tv-z]{25}$/);
  });

  it("keeps nothing of an email, a name or a tag that is not a base62 id", () => {
    // Two ids of the same form seen in the same order get the same stand-in, so none keeps a letter.
    for (const [id, other] of [
      ["alice", "zorro"],
      ["alice@example.com", "zorro@exampla.net"],
      ["john.doe", "mary.xyz"],
      ["Alice_Smith", "Zorro_Jones"],
      ["maria_garcia85", "pedro_lopezz85"],
      ["bob_smith1234", "eve_jones9876"],
      ["cus_alice", "cus_zorro"],
      ["john_smithjones1985", "mary_brownwhite2001"],
    ] as const) {
      expect(standInOfId(id)).toBe(standInOfId(other));
    }
  });

  it("gives a stand-in that carries nothing of the id beyond its form", () => {
    const a = createRedactor()({ value: "usr_ab12", persons: ["usr_ab12"] });
    const b = createRedactor()({ value: "usr_zz99", persons: ["usr_zz99"] });
    expect(a).toBe(b);
  });

  it("draws a distinct stand-in for each of several one-digit ids, never the id itself", () => {
    const redact = createRedactor();
    const ids = ["1", "2", "3", "4", "5"];
    const outs = ids.map((id) => redact({ value: id, persons: [id] }) as string);
    expect(new Set(outs).size).toBe(ids.length);
    outs.forEach((out, index) => {
      expect(out).toMatch(/^[0-9]$/);
      expect(out).not.toBe(ids[index]);
    });
  });

  it("retries until ten one-digit ids take every digit once, none its own", () => {
    const redact = createRedactor();
    const ids = ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"];
    const outs = ids.map((id) => redact({ value: id, persons: [id] }));
    expect(new Set(outs)).toEqual(new Set(ids));
    outs.forEach((out, index) => {
      expect(out).not.toBe(ids[index]);
    });
  });

  it("leaves an id with no digit or letter as it is once the retries cannot change it", () => {
    const redact = createRedactor();
    expect(redact({ value: "--", persons: ["--"] })).toBe("--");
  });

  it("gives the same id the same stand-in across calls and runs, and others another", () => {
    const first = createRedactor();
    const second = createRedactor();
    const a = first({ value: "person-1", persons: ["person-1"] });
    expect(first({ value: ["person-1"], persons: ["person-1"] })).toEqual([a]);
    expect(second({ value: "person-1", persons: ["person-1"] })).toBe(a);
    expect(first({ value: "person-1", persons: ["person-1"] })).toBe(a);
    expect(first({ value: "person-2", persons: ["person-2"] })).not.toBe(a);
  });

  it("derives a stand-in from the order ids are seen, not from the id", () => {
    const first = createRedactor();
    const second = createRedactor();
    const a = first({ value: "ghijkl", persons: ["ghijkl"] });
    expect(second({ value: "zyxwvu", persons: ["zyxwvu"] })).toBe(a);
    expect(first({ value: "zyxwvu", persons: ["zyxwvu"] })).not.toBe(a);
  });

  it("does not touch a string equal to an id the record does not name", () => {
    const redact = createRedactor();
    expect(redact({ value: "person-1", persons: [] })).toBe("person-1");
  });

  it("replaces a number id by its ordinal", () => {
    const redact = createRedactor();
    redact({ value: null, persons: ["10"] });
    expect(redact({ value: { id: 42, other: 7 }, persons: ["42"] })).toEqual({ id: 2, other: 7 });
    expect(redact({ value: 10, persons: ["10"] })).toBe(1);
  });

  it("passes other values through", () => {
    const redact = createRedactor();
    expect(redact({ value: [true, null, 1.5, "x"], persons: ["p"] })).toEqual([
      true,
      null,
      1.5,
      "x",
    ]);
  });
});
