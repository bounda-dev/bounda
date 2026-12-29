import { afterEach, describe, expect, it } from "vitest";
import {
  type DeployArgs,
  type Marks,
  markedLaterWorld,
} from "../../adapter/testing/marked-later.ts";
import { memory } from "../../memory/index.ts";

const nothing: Marks = { name: "none", referrer: "none" };
const sealed: Marks = { name: "sealed", referrer: "sealed" };
// The deploys before and after the events are marked, their columns having been marked already.
const before: DeployArgs = { marks: nothing, columns: sealed };
const after: DeployArgs = { marks: sealed };

const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

type Deployed = Awaited<ReturnType<ReturnType<typeof markedLaterWorld>["deploy"]>>;

// Everyone named holds a key: code that marks the events registered them.
const world = async (people: readonly string[], columns = sealed) => {
  const { stopAll, ...rest } = markedLaterWorld(memory());
  stops.push(stopAll);
  const first = await rest.deploy({ marks: sealed, columns });
  for (const person of people) await first.register(person, "nobody");
  await first.work();
  await first.app.stop();
  return rest;
};

const referrerOf = async ({ people }: Deployed, person: string) => (await people())[person]?.[1];

// Reads after each pass of the worker, and after each rest of the backfill.
const readsWhileWorking = async (
  clock: { advance(ms: number): void },
  deployed: Deployed,
  person: string,
) => {
  const seen: unknown[] = [];
  for (let passes = 0; passes < 12; passes += 1) {
    await deployed.app.runUntilIdle({ maxPasses: 1 });
    seen.push(
      await referrerOf(deployed, person).catch((error: { readonly code: string }) => error.code),
    );
    if (passes % 4 === 3) clock.advance(120_000);
  }
  return seen;
};

describe("a copy in someone else's row of what an event marked later gave", () => {
  it("is served until its read model is rebuilt, once", async () => {
    const { deploy, clock } = await world(["ana", "bo"]);
    const former = await deploy(before);
    await former.refer("bo", "ana");
    await former.work();
    await former.app.stop();
    const next = await deploy(after);
    const seen = await readsWhileWorking(clock, next, "bo");
    expect(new Set(seen)).toEqual(new Set(["ana Example"]));
    expect(next.rebuilt()).toBe(1);
  });

  it.each([
    ["before the backfill seals the event", 0],
    ["once it is sealed", 1],
    ["once the table is rebuilt", 6],
  ])("is not shown after a forgetting %s", async (_, passes) => {
    const { deploy, clock } = await world(["ana", "bo", "cy"]);
    const former = await deploy(before);
    await former.refer("bo", "ana");
    await former.refer("cy", "bo");
    await former.work();
    await former.app.stop();
    const next = await deploy(after);
    for (let pass = 0; pass < passes; pass += 1) await next.app.runUntilIdle({ maxPasses: 1 });
    await next.app.forget("ana");
    await next.app.runUntilIdle();
    const seen = await readsWhileWorking(clock, next, "bo");
    expect(seen).not.toContain("ana Example");
    expect(seen.at(-1)).toBeNull();
    expect(await referrerOf(next, "cy")).toBe("bo Example");
  });

  it("goes with its person where the previous code gave it beside the one that marks it", async () => {
    const { deploy } = await world(["ana", "bo", "cy"]);
    const former = await deploy(before);
    await former.refer("bo", "ana");
    await former.work();
    const next = await deploy(after);
    await next.work();
    await former.refer("cy", "ana");
    await former.app.runUntilIdle();
    for (const deployed of [former, next]) {
      expect(await referrerOf(deployed, "cy")).toBe("ana Example");
    }
    await former.app.stop();
    await next.work();
    await next.app.forget("ana");
    await next.work();
    expect(await next.people()).toEqual({ bo: ["bo Example", null], cy: ["cy Example", null] });
  });

  it.each<[string, Marks]>([
    ["is new in that deploy", { name: "sealed", referrer: null }],
    ["is marked in that deploy", { name: "sealed", referrer: "none" }],
    ["was marked by none before", nothing],
  ])("goes with its person where the column %s", async (_, columns) => {
    const { deploy } = await world(["ana", "bo", "cy"], columns);
    const former = await deploy({ marks: nothing, columns });
    await former.refer("bo", "ana");
    await former.work();
    const next = await deploy(after);
    await next.work();
    await next.app.stop();
    const again = await deploy(after);
    await former.refer("cy", "ana");
    await again.app.runUntilIdle();
    await former.app.stop();
    await again.work();
    expect(await referrerOf(again, "cy")).toBe("ana Example");
    await again.app.forget("ana");
    await again.work();
    expect(await again.people()).toEqual({ bo: ["bo Example", null], cy: ["cy Example", null] });
  });
});

describe("a forgetting while an event of the previous code is in the clear", () => {
  it("has the backfill go on at once", async () => {
    const { deploy } = await world(["ana", "bo"]);
    const former = await deploy(before);
    const next = await deploy(after);
    await next.work();
    await former.refer("bo", "ana");
    await next.app.runUntilIdle();
    expect(await referrerOf(next, "bo")).toBe("ana Example");
    await next.app.forget("ana");
    await next.app.runUntilIdle();
    expect(await referrerOf(next, "bo")).toBeNull();
  });
});

describe("what a read model gave to others", () => {
  it("asks for no rebuild when no event gave it before the seal", async () => {
    const { deploy } = await world(["ana", "bo"]);
    const former = await deploy(before);
    await former.refer("ana", "ana");
    await former.work();
    await former.app.stop();
    const next = await deploy(after);
    await next.work();
    await next.refer("bo", "ana");
    await next.work();
    await next.app.stop();
    const again = await deploy(after);
    await again.work();
    expect([next.rebuilt(), again.rebuilt()]).toEqual([0, 0]);
    await again.app.forget("ana");
    expect(await referrerOf(again, "bo")).toBeNull();
  });

  it("asks for none once a rebuild filled it without giving it", async () => {
    const { deploy, rebuild } = await world(["ana", "bo"]);
    const former = await deploy(before);
    await former.refer("bo", "ana");
    await former.work();
    await former.app.stop();
    const columns: Marks = { name: "sealed", referrer: null };
    await rebuild({ marks: nothing, columns });
    const next = await deploy({ marks: sealed, columns });
    await next.work();
    expect(next.rebuilt()).toBe(0);
  });
});

describe("an event marked later that gave its values to its own person's row alone", () => {
  it("neither rebuilds nor refuses the read model", async () => {
    const { deploy, clock } = await world(["ana", "bo"]);
    const former = await deploy(before);
    await former.refer("ana", "ana");
    await former.work();
    await former.app.stop();
    const next = await deploy(after);
    const seen = await readsWhileWorking(clock, next, "ana");
    expect(new Set(seen)).toEqual(new Set(["ana Example"]));
    expect(next.rebuilt()).toBe(0);
    await next.app.forget("ana");
    await next.work();
    expect(await next.people()).toEqual({ bo: ["bo Example", null] });
  });
});
