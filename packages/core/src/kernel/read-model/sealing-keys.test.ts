import { describe, expect, it } from "vitest";
import { pendingEvent } from "../../adapter/testing/fixtures.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { memory } from "../../memory/index.ts";
import type { PersonalDataForgottenPayload } from "../../modules/bounda-events.ts";
import type { EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import { buildAggregates } from "../aggregate/build-aggregates.ts";
import { storedTypesOf } from "../aggregate/stored-types.ts";
import { appStorage } from "../events/app-event-store.ts";
import { buildPersonalCategories } from "../personal-data/categories.ts";
import { createDisposableKey, type PersonalKey, seal } from "../personal-data/crypto.ts";
import type { Forgetting } from "../personal-data/forgettings.ts";
import { eventPlaces } from "../personal-data/places.ts";
import type { CategoryKey } from "../personal-data/wrapped-keys.ts";
import { batchPersons } from "../projection/runner.ts";
import { eachPerson, sealingKeysOf, testWrapping } from "../test-support.ts";
import { rememberingReplaced } from "./sealing.ts";
import { createSealingKeyRing, KeysMissingError } from "./sealing-keys.ts";

const key = async (retained = false): Promise<PersonalKey> => ({
  ...(await createDisposableKey()),
  retained,
});

const held = (category: string, of: PersonalKey, retainedSince: string | null = null) =>
  ({ category, key: of, retainedSince }) satisfies CategoryKey;

describe("createSealingKeyRing", () => {
  it("writes under the key in force, else the latest kept, else a disposable one", async () => {
    const inForce = await key();
    const older = await key(true);
    const newer = await key(true);
    const fetched: string[] = [];
    const ring = createSealingKeyRing({
      keys: eachPerson(async (person) => {
        fetched.push(person);
        if (person === "ana")
          return [
            held("invoices", newer, "2026-02-01"),
            held("invoices", older, "2026-01-01"),
            held("default", inForce),
          ];
        if (person === "bo") return [held("invoices", older, "2026-01-01")];
        return [];
      }),
      fetching: true,
    });
    expect(await ring.forWrite("ana", "default", null)).toBe(inForce);
    expect(await ring.forWrite("ana", "invoices", null)).toBe(newer);
    expect(await ring.forWrite("bo", "invoices", null)).toBe(older);
    // A person without a key gets one no one keeps, as does a row that names nobody.
    const disposable = await ring.forWrite("cy", "invoices", null);
    expect(disposable).not.toBe(inForce);
    // One for each such person, whatever they write.
    expect(await ring.forWrite("cy", "default", null)).toBe(disposable);
    expect(await ring.forWrite("dee", "invoices", null)).not.toBe(disposable);
    const nobody = await ring.forWrite(null, "default", null);
    expect(nobody.fingerprint).toEqual(expect.any(String));
    expect([inForce, newer, older]).not.toContain(nobody);
    expect(await ring.forWrite(null, "default", null)).toBe(nobody);
    expect(await ring.forOpen("ana", older.fingerprint)).toBe(older);
    expect(await ring.forOpen("ana", "gone")).toBeNull();
    expect(fetched).toEqual(["ana", "bo", "cy", "dee"]);
  });

  it("opens under a key a reseal superseded, and never writes under one", async () => {
    const replaced = await key();
    const inForce = await key();
    const ring = createSealingKeyRing({
      keys: eachPerson(() => [
        held("default", { ...replaced, successor: inForce.fingerprint }),
        held("default", inForce),
      ]),
      fetching: true,
    });
    expect(await ring.forWrite("ana", "default", null)).toBe(inForce);
    expect((await ring.forOpen("ana", replaced.fingerprint))?.fingerprint).toBe(
      replaced.fingerprint,
    );
    expect(await ring.kept("ana", "default")).toBe(false);
  });

  it("throws for a person it has not fetched, naming them, until it fetches them", async () => {
    const inForce = await key();
    const ring = createSealingKeyRing({
      keys: eachPerson(() => [held("default", inForce)]),
      fetching: false,
    });
    await expect(ring.forWrite("ana", "default", null)).rejects.toEqual(
      new KeysMissingError(["ana"]),
    );
    await expect(ring.forOpen("ana", inForce.fingerprint)).rejects.toBeInstanceOf(KeysMissingError);
    await ring.fetch(["ana", "ana"]);
    expect(await ring.forWrite("ana", "default", null)).toBe(inForce);
    expect(await ring.forOpen("ana", inForce.fingerprint)).toBe(inForce);
  });
});

describe("the key an event opened under", () => {
  const registry = {
    aggregates: {
      customer: {
        events: {
          customerRegistered: {
            payload: ({ z, personal }: EventPayloadArgs) =>
              z.object({ email: personal(z.string()) }),
            evolve: () => ({}),
          },
        },
        commands: {},
        policies: {},
        processes: {},
      },
    },
    readModels: {},
  } as unknown as Registry;

  it("writes a value of the event's person under the key the event was opened under, even with a key in force, and another person's under theirs", async () => {
    const storage = appStorage({
      categories: buildPersonalCategories({ module: undefined, retention: null }),
      stored: storedTypesOf([]),
      storage: await memory().createStorage(),
      aggregates: buildAggregates({ registry, ports: {} }),
      processes: { byName: {} },
      wrapping: testWrapping(),
    });
    await storage.eventStore.append({
      aggregateType: "customer",
      aggregateId: "ana",
      expectedVersion: 0,
      events: [
        pendingEvent({
          aggregateType: "customer",
          aggregateId: "ana",
          version: 1,
          type: "CustomerRegistered",
          payload: { email: "a@x" },
        }),
      ],
    });
    const [event] = await storage.eventStore.readAll({ afterPosition: 0, limit: 10 });
    const first = await storage.personalKeys.get("ana", "default");
    if (event === undefined || first === null) throw new Error("no event or key");
    await storage.personalKeys.retain("ana", first.fingerprint, {
      since: "2026-01-01T00:00:00.000Z",
      lastActiveAt: "2026-01-01T00:00:00.000Z",
    });
    const newer = await storage.personalKeys.create("ana", "default");
    const bo = await storage.personalKeys.create("bo", "default");
    const ring = createSealingKeyRing({ keys: sealingKeysOf(storage), fetching: true });
    expect((await ring.forWrite("ana", "default", event)).fingerprint).toBe(first.fingerprint);
    // Whatever the value: the one key of the category the event opened under leaves nothing to tell.
    for (const value of ["a@x", "A@X", null]) {
      expect((await ring.forWrite("ana", "default", event, value)).fingerprint).toBe(
        first.fingerprint,
      );
    }
    expect((await ring.forWrite("ana", "default", null)).fingerprint).toBe(newer.fingerprint);
    expect((await ring.forWrite("bo", "default", event)).fingerprint).toBe(bo.fingerprint);
    expect(await ring.kept("ana", "default")).toBe(true);
    expect(await ring.kept("ana", "invoices")).toBe(false);
    expect(await ring.kept("bo", "default")).toBe(false);
    expect(batchPersons([event, event])).toEqual(["ana"]);
  });

  // An invoice of ana, its tax id sealed under the key in force of its category, and its address
  // under one kept, which a move from another category left it; read through an upcast that makes
  // a code of the one, and a label of both.
  const invoiced = async (taxId: unknown, address: unknown) => {
    const invoices = ({ z, personal }: EventPayloadArgs) =>
      personal(z.unknown(), { category: "invoices" as never });
    const read = {
      aggregates: {
        customer: {
          events: {
            invoiceIssued: {
              payload: (args: EventPayloadArgs) =>
                args.z.object({
                  taxId: invoices(args),
                  address: invoices(args),
                  code: invoices(args),
                  label: invoices(args),
                }),
              evolve: () => ({}),
            },
          },
          upcasts: {
            invoiceIssued: {
              upcasts: [
                (payload: Readonly<Record<string, unknown>>) => ({
                  ...payload,
                  code: `code of ${payload.taxId}`,
                  label: `${payload.taxId}, ${payload.address}`,
                }),
              ],
            },
          },
          commands: {},
          policies: {},
          processes: {},
        },
      },
      readModels: {},
    } as unknown as Registry;
    const stores = await memory().createStorage();
    const storage = appStorage({
      categories: buildPersonalCategories({ module: undefined, retention: null }),
      stored: storedTypesOf([]),
      storage: stores,
      aggregates: buildAggregates({ registry: read, ports: {} }),
      processes: { byName: {} },
      wrapping: testWrapping(),
    });
    await storage.eventStore.append({
      aggregateType: "customer",
      aggregateId: "ana",
      expectedVersion: 0,
      events: [
        pendingEvent({
          aggregateType: "customer",
          aggregateId: "ana",
          version: 1,
          type: "InvoiceIssued",
          payload: { taxId, address },
        }),
      ],
    });
    const inForce = await storage.personalKeys.held("ana", "invoices");
    const kept = await storage.personalKeys.createKept("ana", "invoices", {
      since: "2026-01-01T00:00:00.000Z",
      lastActiveAt: "2026-01-01T00:00:00.000Z",
    });
    const [written] = await stores.eventStore.readAll({ afterPosition: 0, limit: 1 });
    if (written === undefined || inForce === null) throw new Error("no event or key");
    await stores.eventStore.reseal([
      {
        position: written.position,
        person: "ana",
        payload: {
          ...(written.payload as object),
          address: await seal({
            key: kept,
            place: eventPlaces({ storedStream: (type) => type }, written)("address").place,
            person: "ana",
            category: "invoices",
            value: address,
          }),
        },
      },
    ]);
    const [event] = await storage.eventStore.readAll({ afterPosition: 0, limit: 1 });
    if (event === undefined) throw new Error("no event");
    const ring = createSealingKeyRing({ keys: sealingKeysOf(storage), fetching: true });
    const names = new Map([
      [inForce.fingerprint, "in force"],
      [kept.fingerprint, "kept"],
    ]);
    return async (...value: readonly unknown[]) =>
      names.get((await ring.forWrite("ana", "invoices", event, ...value)).fingerprint);
  };

  // Which of the two keys the store lists first is chance: each repeats until both came first.
  const TIMES = Array.from({ length: 12 }, (_, time) => time);

  it("writes each value of an event opened under two keys of the category under the one of the field that holds it", async () => {
    for (const _ of TIMES) {
      const under = await invoiced("ES-1", "Main street");
      expect(await under("ES-1")).toBe("in force");
      expect(await under("Main street")).toBe("kept");
    }
    const dated = await invoiced("2026-01-01T00:00:00.000Z", { street: "Main", number: 1 });
    expect(await dated(new Date("2026-01-01"))).toBe("in force");
    expect(await dated({ number: 1, street: "Main" })).toBe("kept");
  });

  it("writes under the kept one what no field holds as it is, and what fields under both hold alike", async () => {
    for (const _ of TIMES) {
      const under = await invoiced("ES-1", "Main street");
      expect(await under("MAIN STREET")).toBe("kept");
      expect(await under("es-1")).toBe("kept");
      expect(await under(null)).toBe("kept");
      expect(await under()).toBe("kept");
      const alike = await invoiced("the same", "the same");
      expect(await alike("the same")).toBe("kept");
    }
  });

  it("goes by every value an upcast made the field of", async () => {
    for (const _ of TIMES) {
      const under = await invoiced("ES-1", "Main street");
      expect(await under("code of ES-1")).toBe("in force");
      expect(await under("ES-1, Main street")).toBe("kept");
    }
  });
});

describe("a forgetting recorded after the event", () => {
  const at = (position: number): StoredEvent => ({
    ...pendingEvent({ aggregateId: "ana", version: 1 }),
    position,
  });
  const JANUARY = "2026-01-01T00:00:00.000Z";
  const FEBRUARY = "2026-02-01T00:00:00.000Z";
  interface Did {
    readonly whole?: boolean;
    readonly forgot?: readonly string[];
    readonly kept?: readonly string[];
    // The keys it covered; left out, as one recorded before fingerprints.
    readonly named?: readonly PersonalKey[];
    readonly at?: string;
  }
  const forgetting = (position: number, did: Did): Forgetting => ({
    position,
    timestamp: did.at ?? JANUARY,
    payload: {
      personId: "ana",
      reason: "requested",
      whole: did.whole ?? false,
      categories: did.forgot ?? [],
      retained: did.kept ?? [],
      expired: [],
      ...(did.named === undefined
        ? {}
        : { fingerprints: did.named.map(({ fingerprint }) => fingerprint) }),
      cancelledCommands: [],
      removedDeadLetters: [],
    } as unknown as PersonalDataForgottenPayload,
  });

  describe("and committed while the keys are read", () => {
    // Answers the keys of ana as `reads` lists them, one after another, and the last from then on.
    const readInTurn = (
      reads: readonly (readonly CategoryKey[])[],
      forgettings: readonly Forgetting[],
    ) => {
      const asked: string[][] = [];
      const source = eachPerson(
        (person) => (person === "ana" ? (reads[asked.length - 1] ?? reads.at(-1) ?? []) : []),
        (person) => (person === "ana" ? forgettings : []),
      );
      const ring = createSealingKeyRing({
        keys: {
          ...source,
          heldAllOf: (persons) => {
            asked.push([...persons]);
            return source.heldAllOf(persons);
          },
        },
        fetching: false,
      });
      return { ring, asked };
    };

    it("reads again the keys of that person alone, and writes under the one it kept", async () => {
      const before = await key();
      const after = { ...before, retained: true };
      const { ring, asked } = readInTurn(
        [[held("invoices", before)], [held("invoices", after, JANUARY)]],
        [forgetting(5, { kept: ["invoices"], named: [before] })],
      );
      await ring.fetch(["ana", "bo"]);
      expect(asked).toEqual([["ana", "bo"], ["ana"]]);
      expect(await ring.forWrite("ana", "invoices", at(1))).toBe(after);
      expect(await ring.kept("ana", "invoices")).toBe(true);
    });

    it("holds none of the person's once the second read finds them gone", async () => {
      const before = await key();
      const { ring } = readInTurn(
        [[held("invoices", before)], []],
        [forgetting(5, { kept: ["invoices"], named: [before] })],
      );
      await ring.fetch(["ana"]);
      expect(await ring.forOpen("ana", before.fingerprint)).toBeNull();
    });

    it("reads them once more for each forgetting that comes in between", async () => {
      const [first, second] = [await key(), await key()];
      const kept = held("invoices", { ...first, retained: true }, JANUARY);
      const both = [kept, held("invoices", { ...second, retained: true }, FEBRUARY)];
      const { ring, asked } = readInTurn(
        [[held("invoices", first)], [kept, held("invoices", second)], both],
        [
          forgetting(5, { kept: ["invoices"], named: [first] }),
          forgetting(9, { kept: ["invoices"], named: [second] }),
        ],
      );
      await ring.fetch(["ana"]);
      expect(asked).toHaveLength(3);
      expect(await ring.forWrite("ana", "invoices", at(7))).toBe(both[1]?.key);
    });

    it("asks no more once a second read answers the same", async () => {
      const inForce = await key();
      const { ring, asked } = readInTurn(
        [[held("invoices", inForce)]],
        [forgetting(5, { kept: ["invoices"], named: [inForce] })],
      );
      await ring.fetch(["ana"]);
      expect(asked).toHaveLength(2);
    });

    it.each<[string, (named: PersonalKey) => Did]>([
      ["destroyed the key", (named) => ({ forgot: ["invoices"], named: [named] })],
      ["kept another category", (named) => ({ kept: ["contact"], named: [named] })],
      ["kept another key", () => ({ kept: ["invoices"], named: [] })],
      ["names no key", () => ({ kept: ["invoices"] })],
    ])("reads them once when the forgetting %s", async (_, did) => {
      const inForce = await key();
      const { ring, asked } = readInTurn(
        [[held("invoices", inForce)]],
        [forgetting(5, did(inForce))],
      );
      await ring.fetch(["ana"]);
      expect(asked).toHaveLength(1);
    });

    it("reads them once when what it kept is already read as kept, or superseded", async () => {
      const kept = await key(true);
      const replaced = { ...(await key()), successor: kept.fingerprint };
      const { ring, asked } = readInTurn(
        [[held("invoices", kept, JANUARY), held("invoices", replaced)]],
        [forgetting(5, { kept: ["invoices"], named: [kept, replaced] })],
      );
      await ring.fetch(["ana"]);
      expect(asked).toHaveLength(1);
    });
  });

  it("writes under a key no one keeps what the event gave a category it forgot, never under the key in force given since", async () => {
    const inForce = await key();
    const ring = createSealingKeyRing({
      keys: eachPerson(
        () => [held("contact", inForce), held("profile", inForce)],
        () => [forgetting(5, { forgot: ["contact"] })],
      ),
      fetching: true,
    });
    const gone = await ring.forWrite("ana", "contact", at(4));
    expect(gone).not.toBe(inForce);
    // One such key for all the person writes so.
    expect(await ring.forWrite("ana", "contact", at(1))).toBe(gone);
    // The forgetting itself, and what came after it, are written under the key in force.
    expect(await ring.forWrite("ana", "contact", at(5))).toBe(inForce);
    expect(await ring.forWrite("ana", "contact", at(6))).toBe(inForce);
    expect(await ring.forWrite("ana", "contact", null)).toBe(inForce);
    // A category it did not cover is as it was.
    expect(await ring.forWrite("ana", "profile", at(4))).toBe(inForce);
  });

  it("forgets every category it did not keep when it forgot the person as a whole, and all of them when recorded before categories", async () => {
    const inForce = await key();
    const kept = await key(true);
    const whole = createSealingKeyRing({
      keys: eachPerson(
        () => [held("contact", inForce), held("invoices", kept, JANUARY)],
        () => [forgetting(5, { whole: true, kept: ["invoices"], named: [kept] })],
      ),
      fetching: true,
    });
    expect(await whole.forWrite("ana", "contact", at(4))).not.toBe(inForce);
    expect(await whole.forWrite("ana", "invoices", at(4))).toBe(kept);
    const older = createSealingKeyRing({
      keys: eachPerson(
        () => [held("invoices", inForce)],
        () => [{ position: 5, timestamp: JANUARY, payload: null }],
      ),
      fetching: true,
    });
    expect(await older.forWrite("ana", "invoices", at(4))).not.toBe(inForce);
    expect(await older.forWrite("ana", "invoices", at(6))).toBe(inForce);
  });

  it("writes under the key the first one to cover the category names among those it kept, whenever each was kept", async () => {
    const first = await key(true);
    const second = await key(true);
    const inForce = await key();
    // A clock that does not move between them, as a test's: only the names tell the keys apart.
    const ring = createSealingKeyRing({
      keys: eachPerson(
        () => [
          held("invoices", inForce),
          held("invoices", second, JANUARY),
          held("invoices", first, JANUARY),
        ],
        () => [
          forgetting(3, { forgot: ["contact"], named: [] }),
          forgetting(5, { kept: ["invoices"], named: [first] }),
          forgetting(9, { kept: ["invoices"], named: [second] }),
        ],
      ),
      fetching: true,
    });
    expect(await ring.forWrite("ana", "invoices", at(1))).toBe(first);
    expect(await ring.forWrite("ana", "invoices", at(4))).toBe(first);
    expect(await ring.forWrite("ana", "invoices", at(5))).toBe(second);
    expect(await ring.forWrite("ana", "invoices", at(8))).toBe(second);
    expect(await ring.forWrite("ana", "invoices", at(9))).toBe(inForce);
  });

  it("writes under the key it kept though it was kept after the forgetting was asked for", async () => {
    const kept = await key(true);
    const ring = createSealingKeyRing({
      keys: eachPerson(
        () => [held("invoices", kept, "2026-01-01T00:00:00.250Z")],
        () => [forgetting(5, { kept: ["invoices"], named: [kept], at: JANUARY })],
      ),
      fetching: true,
    });
    expect(await ring.forWrite("ana", "invoices", at(4))).toBe(kept);
  });

  it("writes under a key no one keeps once the key it kept is gone, never under one a later forgetting kept", async () => {
    const first = await key(true);
    const second = await key(true);
    const inForce = await key();
    const ring = createSealingKeyRing({
      keys: eachPerson(
        () => [held("invoices", inForce), held("invoices", second, FEBRUARY)],
        () => [
          forgetting(5, { kept: ["invoices"], named: [first], at: JANUARY }),
          forgetting(9, { kept: ["invoices"], named: [second], at: FEBRUARY }),
        ],
      ),
      fetching: true,
    });
    const gone = await ring.forWrite("ana", "invoices", at(4));
    expect([inForce, second]).not.toContain(gone);
    expect(await ring.forWrite("ana", "invoices", at(8))).toBe(second);
  });

  // Persons whose two kept keys of a category a reseal replaced, each by one no forgetting names;
  // a restore kept both again after the second forgetting was asked for.
  const replacedTwice = async (...persons: readonly string[]) => {
    const own = Object.fromEntries(
      await Promise.all(
        persons.map(async (person) => {
          const [first, second] = [await key(true), await key(true)];
          const [firstNow, secondNow] = [await key(true), await key(true)];
          return [person, { first, second, firstNow, secondNow }] as const;
        }),
      ),
    );
    const of = (person: string) => own[person] as NonNullable<(typeof own)[string]>;
    const asked: string[] = [];
    return {
      of,
      asked,
      keys: {
        ...eachPerson(
          (person) => [
            held("invoices", of(person).secondNow, "2026-03-01T00:00:00.500Z"),
            held("invoices", of(person).firstNow, "2026-03-01T00:00:00.250Z"),
          ],
          (person) => [
            forgetting(5, { kept: ["invoices"], named: [of(person).first], at: JANUARY }),
            forgetting(9, { kept: ["invoices"], named: [of(person).second], at: FEBRUARY }),
          ],
        ),
        predecessors: async (person: string, [fingerprint]: readonly string[]) => {
          asked.push(person);
          const { first, second, firstNow } = of(person);
          return [(fingerprint === firstNow.fingerprint ? first : second).fingerprint];
        },
      },
    };
  };

  it("writes under the key a reseal replaced the one it kept by", async () => {
    const { keys, asked, of } = await replacedTwice("ana");
    const ring = createSealingKeyRing({ keys, fetching: true });
    expect(await ring.forWrite("ana", "invoices", at(4))).toBe(of("ana").firstNow);
    expect(await ring.forWrite("ana", "invoices", at(8))).toBe(of("ana").secondNow);
    expect(asked).toEqual(["ana", "ana"]);
  });

  it("asks what the kept keys of every person it holds replaced at once, and only when a value takes it", async () => {
    const { keys, asked, of } = await replacedTwice("ana", "bo", "cy");
    const ring = createSealingKeyRing({ keys, fetching: false });
    await ring.fetch(["ana", "bo"]);
    expect(await ring.forWrite("ana", "invoices", null)).toBe(of("ana").secondNow);
    expect(asked).toEqual([]);
    await expect(ring.forWrite("ana", "invoices", at(4))).rejects.toEqual(
      new KeysMissingError(["ana"]),
    );
    await ring.fetch(["ana"]);
    expect(asked).toEqual(["ana", "ana", "bo", "bo"]);
    // One met later in the batch is asked for with the rest of what is fetched of them.
    await ring.fetch(["cy"]);
    for (const person of ["ana", "bo", "cy"]) {
      expect(await ring.forWrite(person, "invoices", at(4))).toBe(of(person).firstNow);
      expect(await ring.forWrite(person, "invoices", at(8))).toBe(of(person).secondNow);
    }
    expect(asked).toEqual(["ana", "ana", "bo", "bo", "cy", "cy"]);
  });

  it.each([true, false])(
    "fails instead of asking for ever when what it fetched does not name a kept key, fetching on its own: %s",
    async (fetching) => {
      const { keys, of } = await replacedTwice("ana", "bo");
      const ring = createSealingKeyRing({
        keys: {
          ...keys,
          // The answer is held by a fingerprint the key of `ana` no longer goes by.
          predecessors: async (person, fingerprints) => {
            if (person === "ana") Object.assign(of("ana").firstNow, { fingerprint: "other" });
            return keys.predecessors(person, fingerprints);
          },
        },
        fetching,
      });
      const write = async (person: string): Promise<PersonalKey> => {
        for (let turn = 0; turn < 3; turn += 1) {
          try {
            return await ring.forWrite(person, "invoices", at(4));
          } catch (error) {
            if (!(error instanceof KeysMissingError)) throw error;
            await ring.fetch(error.persons);
          }
        }
        throw new Error("still asking");
      };
      await expect(write("ana")).rejects.toThrow('a person\'s category "invoices" replaced');
      expect(await write("bo")).toBe(of("bo").firstNow);
    },
  );

  it("asks nothing of a person with one key kept by one forgetting, which names it", async () => {
    const { keys, asked, of } = await replacedTwice("ana", "bo");
    const inForce = await key();
    const superseded = await key(true);
    const ring = createSealingKeyRing({
      keys: {
        ...keys,
        heldAllOf: async (persons) =>
          new Map([
            ...(await keys.heldAllOf(persons)),
            [
              "bo",
              [
                held("invoices", of("bo").firstNow, JANUARY),
                held("invoices", inForce),
                held(
                  "invoices",
                  { ...superseded, successor: of("bo").firstNow.fingerprint },
                  JANUARY,
                ),
              ],
            ],
          ]),
        forgettingsOf: async (persons) =>
          new Map([
            ...(await keys.forgettingsOf(persons)),
            ["bo", [forgetting(5, { kept: ["invoices"], named: [of("bo").firstNow] })]],
          ]),
      },
      fetching: false,
    });
    await ring.fetch(["ana", "bo"]);
    expect(await ring.forWrite("bo", "invoices", at(4))).toBe(of("bo").firstNow);
    await expect(ring.forWrite("ana", "invoices", at(4))).rejects.toBeInstanceOf(KeysMissingError);
    await ring.fetch(["ana"]);
    expect(asked).toEqual(["ana", "ana"]);
  });

  it("writes a copy of a kept value in another category as the forgetting that kept it left that one", async () => {
    const [invoices, contracts] = [await key(true), await key(true)];
    const [later, inForce] = [await key(true), await key()];
    const ring = createSealingKeyRing({
      keys: eachPerson(
        () => [
          held("invoices", invoices, JANUARY),
          held("contracts", contracts, JANUARY),
          held("invoices", later, FEBRUARY),
          held("contracts", inForce),
          held("contact", inForce),
          held("profile", inForce),
        ],
        () => [
          forgetting(5, {
            kept: ["invoices", "contracts"],
            forgot: ["contact"],
            named: [invoices, contracts],
          }),
          forgetting(9, { kept: ["invoices"], named: [later], at: FEBRUARY }),
        ],
      ),
      fetching: true,
    });
    expect(await ring.forCopy("ana", "contracts", { key: invoices })).toBe(contracts);
    expect(await ring.forCopy("ana", "contracts", { key: later })).toBe(inForce);
    expect(await ring.forCopy("ana", "invoices", { key: contracts })).toBe(invoices);
    const gone = await ring.forCopy("ana", "contact", { key: invoices });
    expect([invoices, contracts, later, inForce]).not.toContain(gone);
    // No forgetting covered it: it is as it was.
    expect(await ring.forCopy("ana", "profile", { key: invoices })).toBe(inForce);
    // One that is no longer held says nothing of what was done to the others.
    expect(await ring.forCopy("ana", "contracts", { key: await key(true) })).toBe(gone);
    expect(await ring.forCopy("ana", "contracts", { key: inForce })).toBe(gone);
  });

  it("writes a copy by the only forgetting that kept the category, though it names no key", async () => {
    const [invoices, contracts] = [await key(true), await key(true)];
    const ring = createSealingKeyRing({
      keys: eachPerson(
        () => [held("invoices", invoices, JANUARY), held("contracts", contracts, JANUARY)],
        () => [
          forgetting(3, { forgot: ["contact"] }),
          forgetting(5, { kept: ["invoices", "contracts"] }),
        ],
      ),
      fetching: true,
    });
    expect(await ring.forCopy("ana", "contracts", { key: invoices })).toBe(contracts);
  });

  it("writes a copy of what moved to the category already kept by the first forgetting to cover the other, never by one that kept another value", async () => {
    const [invoices, moved, inForce] = [await key(true), await key(true), await key()];
    const asked: string[] = [];
    const ringOf = (...forgettings: Forgetting[]) =>
      createSealingKeyRing({
        keys: {
          ...eachPerson(
            () => [
              held("invoices", invoices, FEBRUARY),
              held("invoices", moved, JANUARY),
              held("contact", inForce),
            ],
            () => forgettings,
          ),
          predecessors: async (_, fingerprints) => {
            asked.push(...fingerprints);
            return [];
          },
        },
        fetching: true,
      });
    const last = forgetting(9, { kept: ["invoices"], named: [invoices], at: FEBRUARY });
    // The one that kept it forgot `contact`, though the only one that kept `invoices` did not.
    const ring = ringOf(forgetting(5, { kept: ["records"], forgot: ["contact"] }), last);
    const copied = await ring.forCopy("ana", "contact", { key: moved });
    expect([invoices, moved, inForce]).not.toContain(copied);
    expect(asked).toEqual([moved.fingerprint]);
    expect(await ring.forCopy("ana", "contact", { key: invoices })).toBe(inForce);
    // None ever covered it, or none kept `invoices`, which leaves nothing to ask.
    expect(
      await ringOf(forgetting(5, { kept: ["records"] }), last).forCopy("ana", "contact", {
        key: moved,
      }),
    ).toBe(inForce);
    asked.length = 0;
    const none = ringOf(forgetting(5, { kept: ["records"], forgot: ["contact"] }));
    expect(await none.forCopy("ana", "contact", { key: moved })).not.toBe(inForce);
    expect(asked).toEqual([]);
  });

  it("asks what a reseal replaced to tell which forgetting kept the value copied, and in which key's place it is", async () => {
    const { keys, asked, of } = await replacedTwice("ana");
    const contracts = await key(true);
    const { first, firstNow, secondNow } = of("ana");
    const source = {
      ...keys,
      heldAllOf: async (persons: readonly string[]) => {
        const all = await keys.heldAllOf(persons);
        return new Map([
          [
            "ana",
            [
              ...(all.get("ana") ?? []),
              held("invoices", { ...first, successor: firstNow.fingerprint }, JANUARY),
              held("contracts", contracts, FEBRUARY),
            ],
          ],
        ]);
      },
      forgettingsOf: async () =>
        new Map([
          [
            "ana",
            [
              forgetting(5, { kept: ["invoices"], forgot: ["contracts"], named: [first] }),
              forgetting(9, {
                kept: ["invoices", "contracts"],
                named: [of("ana").second, contracts],
              }),
            ],
          ],
        ]),
    };
    const ring = createSealingKeyRing({ keys: source, fetching: false });
    await ring.fetch(["ana"]);
    await expect(ring.forCopy("ana", "contracts", { key: secondNow })).rejects.toEqual(
      new KeysMissingError(["ana"]),
    );
    await ring.fetch(["ana"]);
    expect(asked).toEqual(["ana", "ana"]);
    expect(await ring.forCopy("ana", "contracts", { key: secondNow })).toBe(contracts);
    const gone = await ring.forCopy("ana", "contracts", { key: firstNow });
    expect(gone).not.toBe(contracts);
    const superseded = { ...first, successor: firstNow.fingerprint };
    expect(await ring.forCopy("ana", "contracts", { key: superseded })).toBe(gone);
    // Whichever was read first, the one kept first.
    const reads = [{ key: secondNow }, { key: superseded }];
    expect(await ring.inPlaceOf("ana", reads)).toBe(firstNow);
    expect(await ring.inPlaceOf("ana", [{ key: secondNow }])).toBe(secondNow);
    expect(await ring.inPlaceOf("ana", [{ key: await key(true) }])).toBe(gone);
  });

  it("asks once through a rebuild what a key replaced, whatever ring asks", async () => {
    const { keys, asked, of } = await replacedTwice("ana");
    const source = rememberingReplaced(keys);
    for (let batch = 0; batch < 3; batch += 1) {
      const ring = createSealingKeyRing({ keys: source, fetching: true });
      expect(await ring.forWrite("ana", "invoices", at(4))).toBe(of("ana").firstNow);
    }
    expect(asked).toEqual(["ana", "ana"]);
  });

  it("writes under the last key kept by then when the one it kept is not named: kept by an earlier one, or recorded before fingerprints", async () => {
    const second = await key(true);
    // The person held no key in force when the second came: the first one's stood.
    const earlier = await key(true);
    const standing = createSealingKeyRing({
      keys: eachPerson(
        () => [held("invoices", earlier, JANUARY)],
        () => [
          forgetting(2, { kept: ["invoices"], named: [earlier], at: JANUARY }),
          forgetting(5, { whole: true, kept: ["invoices"], named: [], at: FEBRUARY }),
        ],
      ),
      fetching: true,
    });
    expect(await standing.forWrite("ana", "invoices", at(3))).toBe(earlier);
    // One recorded before fingerprints names none either.
    const unnamed = createSealingKeyRing({
      keys: eachPerson(
        () => [held("invoices", earlier, JANUARY), held("invoices", second, FEBRUARY)],
        () => [forgetting(5, { kept: ["invoices"], at: JANUARY })],
      ),
      fetching: true,
    });
    expect(await unnamed.forWrite("ana", "invoices", at(4))).toBe(second);
  });

  it("reads the forgettings of the persons who hold a key with their keys, once, when it does not fetch on its own", async () => {
    const inForce = await key();
    const read: string[] = [];
    const source = eachPerson(
      (person) => (person === "cy" ? [] : [held("contact", inForce)]),
      () => [forgetting(5, { forgot: ["contact"] })],
    );
    const ring = createSealingKeyRing({
      keys: {
        ...source,
        heldAllOf: async (persons) => {
          read.push(`keys:${persons.join()}`);
          return new Map(
            [...(await source.heldAllOf(persons))].filter(([, own]) => own.length > 0),
          );
        },
        forgettingsOf: (persons) => {
          read.push(`forgettings:${persons.join()}`);
          return source.forgettingsOf(persons);
        },
      },
      fetching: false,
    });
    await ring.fetch(["ana", "cy"]);
    await ring.fetch(["ana"]);
    expect(read).toEqual(["keys:ana,cy", "forgettings:ana"]);
    expect(await ring.forWrite("ana", "contact", at(4))).not.toBe(inForce);
    expect(await ring.forWrite("ana", "contact", at(6))).toBe(inForce);
    expect(read).toHaveLength(2);
    await ring.fetch(["cy"]);
    await ring.fetch([]);
    expect(read).toHaveLength(2);
  });

  it("takes a person never forgotten as one with no forgetting, when it asks what another's keys replaced", async () => {
    const { keys, of } = await replacedTwice("ana");
    const inForce = await key();
    const ring = createSealingKeyRing({
      keys: {
        ...keys,
        heldAllOf: async () =>
          new Map([...(await keys.heldAllOf(["ana"])), ["dee", [held("invoices", inForce)]]]),
        forgettingsOf: () => keys.forgettingsOf(["ana"]),
      },
      fetching: true,
    });
    await ring.fetch(["ana", "dee"]);
    expect(await ring.forWrite("dee", "invoices", at(4))).toBe(inForce);
    expect(await ring.forWrite("ana", "invoices", at(4))).toBe(of("ana").firstNow);
  });

  it("reads no forgetting of persons who hold no key", async () => {
    const read: string[][] = [];
    const ring = createSealingKeyRing({
      keys: {
        ...eachPerson(() => []),
        heldAllOf: async () => new Map(),
        forgettingsOf: async (persons) => {
          read.push([...persons]);
          return new Map();
        },
      },
      fetching: false,
    });
    await ring.fetch(["cy"]);
    expect(read).toEqual([]);
  });

  it("reads them only to write what an event gave, when it fetches on its own", async () => {
    const inForce = await key();
    const read: string[][] = [];
    const source = eachPerson(
      (person) => (person === "cy" ? [] : [held("contact", inForce)]),
      () => [forgetting(5, { forgot: ["contact"] })],
    );
    const ring = createSealingKeyRing({
      keys: {
        ...source,
        forgettingsOf: (persons) => {
          read.push([...persons]);
          return source.forgettingsOf(persons);
        },
      },
      fetching: true,
    });
    await ring.fetch(["ana"]);
    expect(await ring.forOpen("ana", inForce.fingerprint)).toBe(inForce);
    expect(await ring.forWrite("ana", "contact", null)).toBe(inForce);
    await ring.forWrite("cy", "contact", at(4));
    expect(read).toEqual([]);
    expect(await ring.forWrite("ana", "contact", at(4))).not.toBe(inForce);
    expect(await ring.forWrite("ana", "contact", at(6))).toBe(inForce);
    expect(read).toEqual([["ana"]]);
  });
});

describe("the latest key kept", () => {
  it("writes under the key a forgetting kept last, whatever order the store lists them in", async () => {
    const older = await key(true);
    const newer = await key(true);
    for (const listed of [
      [held("invoices", older, "2026-01-01"), held("invoices", newer, "2026-02-01")],
      [held("invoices", newer, "2026-02-01"), held("invoices", older, "2026-01-01")],
    ]) {
      const ring = createSealingKeyRing({ keys: eachPerson(() => listed), fetching: true });
      expect(await ring.forWrite("ana", "invoices", null)).toBe(newer);
      expect(await ring.kept("ana", "invoices")).toBe(true);
    }
    const mixed = createSealingKeyRing({
      keys: eachPerson(() => [held("default", older, "2026-01-01"), held("invoices", newer)]),
      fetching: true,
    });
    expect(await mixed.kept("ana", "invoices")).toBe(false);
    expect(await mixed.kept("ana", "default")).toBe(true);
  });

  it("names the error that says keys are missing", () => {
    const error = new KeysMissingError(["ana"]);
    expect(error.name).toBe("KeysMissingError");
    expect(error.message).toBe("Keys of persons a read model writes or reads were not fetched yet");
    expect(error.persons).toEqual(["ana"]);
  });
});

describe("a ring's reads", () => {
  it("fetches only the persons it does not hold yet, in one read, and names the category of a key it holds", async () => {
    const inForce = await key();
    const asked: string[][] = [];
    const ring = createSealingKeyRing({
      keys: {
        discarded: () => createDisposableKey(),
        heldAllOf: async (persons) => {
          asked.push([...persons]);
          return new Map(
            persons.filter((p) => p !== "cy").map((p) => [p, [held("invoices", inForce)]]),
          );
        },
        predecessors: async () => [],
        forgettingsOf: async () => new Map(),
        keptAsMuch: async () => () => true,
      },
      fetching: false,
    });
    await ring.fetch(["ana", "bo", "ana"]);
    await ring.fetch(["ana", "cy"]);
    await ring.fetch(["bo"]);
    expect(asked).toEqual([["ana", "bo"], ["cy"]]);
    expect(await ring.categoryOf("ana", inForce.fingerprint)).toBe("invoices");
    expect(await ring.categoryOf("ana", "other")).toBeNull();
    expect(await ring.categoryOf("cy", inForce.fingerprint)).toBeNull();
  });

  it.each([true, false])(
    "reads what each category keeps once, fetching on its own: %s",
    async (fetching) => {
      let reads = 0;
      const ring = createSealingKeyRing({
        keys: {
          ...eachPerson(() => []),
          keptAsMuch: async () => {
            reads += 1;
            return (from, into) => from === "contact" && into === "invoices";
          },
        },
        fetching,
      });
      if (!fetching) {
        await expect(ring.keptAsMuch("contact", "invoices")).rejects.toThrow("was not fetched yet");
        await ring.fetchKeeping();
      }
      expect(await ring.keptAsMuch("contact", "invoices")).toBe(true);
      expect(await ring.keptAsMuch("invoices", "contact")).toBe(false);
      expect(reads).toBe(1);
    },
  );
});
