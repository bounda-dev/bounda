import { describe, expect, it } from "vitest";
import { DEFAULT_PERSONAL_CATEGORY } from "../../adapter/storage/personal-key-store.ts";
import { ValidationError } from "../../contracts/errors.ts";
import { memory } from "../../memory/index.ts";
import { keysOver, newStoredKey } from "../test-support.ts";
import { sealedKeys } from "./commands.ts";
import { isSealed, unseal } from "./crypto.ts";
import {
  type ErrorText,
  type ErrorTextField,
  openTextWith,
  sealError,
  sealUnderAll,
} from "./errors.ts";
import { letterPlaces } from "./places.ts";
import { noteReads } from "./reads.ts";

const places = letterPlaces({
  id: "l-1",
  person: "c-1",
  statePerson: "c-4",
  readPersons: ["c-2", "c-3"],
});

const setup = async () => {
  const keys = keysOver((await memory().createStorage()).personalKeys);
  const held = await keys.add("c-1", DEFAULT_PERSONAL_CATEGORY, await newStoredKey());
  const open = () => {
    const opener = openTextWith(sealedKeys(keys));
    return (sealed: ErrorText, field: ErrorTextField = "errorMessage") =>
      opener({ ...sealed, places }, field);
  };
  return { keys, held, open };
};

describe("sealError", () => {
  it("keeps the text in the clear for work that names nobody", async () => {
    const { keys } = await setup();
    const error = new ValidationError("refused", []);
    expect(await sealError({ error, person: null, keys, places })).toEqual({
      errorName: "ValidationError",
      errorCode: "VALIDATION_FAILED",
      errorMessage: "refused",
      errorStack: error.stack,
    });
    expect(await sealError({ error: "boom", person: null, keys, places })).toEqual({
      errorName: "string",
      errorMessage: "boom",
    });
  });

  it("seals the message and the stack under the key the person holds, and opens them again", async () => {
    const { keys, held, open } = await setup();
    const error = new Error("cannot mail ana@example.com");
    const sealed = await sealError({ error, person: "c-1", keys, places });
    expect(sealed).toMatchObject({ errorName: "Error" });
    expect(isSealed(sealed.errorMessage)).toBe(true);
    expect(isSealed(sealed.errorStack)).toBe(true);
    expect(JSON.stringify(sealed)).not.toContain("ana@example.com");
    expect(sealed.errorMessage).toMatchObject({
      $personal: { person: "c-1", key: held.fingerprint },
    });

    const stackless = await sealError({ error: "boom", person: "c-1", keys, places });
    expect(stackless).not.toHaveProperty("errorStack");
    expect(isSealed(stackless.errorMessage)).toBe(true);

    const opener = open();
    expect(await opener(sealed)).toBe("cannot mail ana@example.com");
    expect(await opener(sealed, "errorStack")).toBe(error.stack);
    expect(await opener({ errorMessage: "in the clear" })).toBe("in the clear");
  });

  it("reads null once the person is forgotten", async () => {
    const { keys, held, open } = await setup();
    const before = await sealError({ error: new Error("first"), person: "c-1", keys, places });
    await keys.remove("c-1", held.fingerprint);
    expect(await open()(before)).toBeNull();
    expect(await open()(before, "errorStack")).toBeNull();
  });

  it("never gives a forgotten person a key, and seals what their work read unreadable", async () => {
    const { keys, held, open } = await setup();
    await keys.remove("c-1", held.fingerprint);
    const sealed = await sealError({
      error: new Error("ana@example.com"),
      person: "c-1",
      keys,
      places,
    });
    expect(await keys.list("c-1")).toEqual([]);
    expect(isSealed(sealed.errorMessage)).toBe(true);
    expect(JSON.stringify(sealed)).not.toContain("ana@example.com");
    expect(await open()(sealed)).toBeNull();
  });

  it("seals the text under every key the person holds, one inside the other by category, opening only while they hold all", async () => {
    const { keys, held, open } = await setup();
    const invoices = await keys.add("c-1", "invoices", await newStoredKey());
    const profile = await keys.add("c-1", "profile", await newStoredKey());
    await keys.retain("c-1", invoices.fingerprint, {
      since: "2026-01-01T00:00:00.000Z",
      lastActiveAt: "2025-12-01T00:00:00.000Z",
    });
    const sealed = await sealError({
      error: new Error("ana@example.com"),
      person: "c-1",
      keys,
      places,
    });
    const layers: string[] = [];
    let layer: unknown = sealed.errorMessage;
    while (isSealed(layer)) {
      layers.push(layer.$personal.key);
      const key = await keys.opened("c-1", layer.$personal.key);
      layer = await unseal({ key, sealed: layer, ...places("errorMessage") });
    }
    expect(layers).toEqual([profile.fingerprint, invoices.fingerprint, held.fingerprint]);
    expect(layer).toBe("ana@example.com");
    expect(await open()(sealed)).toBe("ana@example.com");
    expect(await open()(sealed, "errorStack")).toContain("ana@example.com");
    await keys.remove("c-1", invoices.fingerprint);
    expect(await open()(sealed)).toBeNull();
    expect(await open()(sealed, "errorStack")).toBeNull();
  });

  it("seals under a key no store keeps what the work read under a key the person no longer holds", async () => {
    const { keys, held, open } = await setup();
    const read = [
      { person: "c-1", fingerprint: "gone" },
      { person: "c-2", fingerprint: "other" },
    ];
    const sealed = await sealError({
      error: new Error("ana@example.com"),
      person: "c-1",
      keys,
      places,
      read,
    });
    expect(isSealed(sealed.errorMessage)).toBe(true);
    expect(sealed.errorMessage).not.toMatchObject({ $personal: { key: held.fingerprint } });
    expect(await open()(sealed)).toBeNull();
    const readHeld = [{ person: "c-1", fingerprint: held.fingerprint }];
    const kept = await sealError({
      error: new Error("bo"),
      person: "c-1",
      keys,
      places,
      read: readHeld,
    });
    expect(await open()(kept)).toBe("bo");
  });

  it("seals under a key no store keeps what the work read under a key a forgetting kept since", async () => {
    const { keys, held, open } = await setup();
    await keys.retain("c-1", held.fingerprint, {
      since: "2026-02-01T00:00:00.000Z",
      lastActiveAt: "2026-01-01T00:00:00.000Z",
    });
    const readInForce = [{ person: "c-1", fingerprint: held.fingerprint }];
    const dropped = await sealError({
      error: new Error("ana@example.com"),
      person: "c-1",
      keys,
      places,
      read: readInForce,
    });
    expect(await open()(dropped)).toBeNull();
    const readKept = [{ person: "c-1", fingerprint: held.fingerprint, retained: true as const }];
    const kept = await sealError({
      error: new Error("bo"),
      person: "c-1",
      keys,
      places,
      read: readKept,
    });
    expect(await open()(kept)).toBe("bo");
  });

  it("seals the text under everyone else the work read data of, around the person, and names them", async () => {
    const { keys, held, open } = await setup();
    const bea = await keys.add("c-2", DEFAULT_PERSONAL_CATEGORY, await newStoredKey());
    const cai = await keys.add("c-3", DEFAULT_PERSONAL_CATEGORY, await newStoredKey());
    const dan = await keys.add("c-4", DEFAULT_PERSONAL_CATEGORY, await newStoredKey());
    const error = new Error("ana owes bea");
    noteReads(error, [
      { person: "c-3", fingerprint: cai.fingerprint },
      { person: "c-1", fingerprint: held.fingerprint },
    ]);
    const sealed = await sealError({
      error,
      person: "c-1",
      statePerson: "c-4",
      keys,
      places,
      read: [
        { person: "c-2", fingerprint: bea.fingerprint },
        { person: "c-4", fingerprint: dan.fingerprint },
        { person: "c-5", fingerprint: null },
      ],
    });
    expect(sealed.readPersons).toEqual(["c-2", "c-3"]);
    expect(sealed.errorMessage).toMatchObject({ $personal: { person: "c-3" } });
    expect(sealed.errorStack).toMatchObject({ $personal: { person: "c-3" } });
    const layers: string[] = [];
    let opened: unknown = sealed.errorMessage;
    while (isSealed(opened)) {
      layers.push(opened.$personal.person);
      const { person, key } = opened.$personal;
      opened = await unseal({
        key: await sealedKeys(keys)(person, key),
        sealed: opened,
        ...places("errorMessage"),
      });
    }
    expect(layers).toEqual(["c-3", "c-2", "c-4", "c-1"]);
    expect(opened).toBe("ana owes bea");

    const alone = await sealError({ error: new Error("only ana"), person: "c-1", keys, places });
    expect(alone).not.toHaveProperty("readPersons");
    const twice = await sealError({
      error: new Error("bea twice"),
      person: "c-1",
      keys,
      places,
      read: [
        { person: "c-2", fingerprint: bea.fingerprint },
        { person: "c-2", fingerprint: "another" },
      ],
    });
    expect(twice.readPersons).toEqual(["c-2"]);
    expect(await open()(twice)).toBeNull();

    const read = [{ person: "c-2", fingerprint: bea.fingerprint }];
    const both = await sealError({
      error: new Error("ana owes bea"),
      person: "c-1",
      keys,
      places,
      read,
    });
    expect(await open()(both)).toBe("ana owes bea");
    await keys.remove("c-2", bea.fingerprint);
    expect(await open()(both)).toBeNull();
  });

  it("seals for good the text of work that read data of someone who holds no key", async () => {
    const { keys, open } = await setup();
    const read = [{ person: "c-2", fingerprint: "gone" }];
    const sealed = await sealError({ error: new Error("bea"), person: null, keys, places, read });
    expect(sealed.readPersons).toEqual(["c-2"]);
    expect(isSealed(sealed.errorMessage)).toBe(true);
    expect(await open()(sealed)).toBeNull();
    expect(await keys.list("c-2")).toEqual([]);
  });
});

describe("sealUnderAll", () => {
  it("seals under each key in turn, the last one outermost", async () => {
    const { keys, held, open } = await setup();
    const other = await keys.add("c-1", "invoices", await newStoredKey());
    const under = await keys.heldAll("c-1");
    const sealed = await sealUnderAll(under, "c-1", "text", places("errorMessage").place);
    const last = under.at(-1);
    expect(sealed.$personal).toMatchObject({ person: "c-1", key: last?.key.fingerprint });
    expect(under.map(({ key }) => key.fingerprint).toSorted()).toEqual(
      [held.fingerprint, other.fingerprint].toSorted(),
    );
    const opened = await open()({ errorMessage: sealed });
    expect(opened).toBe("text");
  });
});
