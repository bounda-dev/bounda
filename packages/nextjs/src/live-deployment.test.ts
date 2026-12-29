import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { headersNaming, liveDeployment } from "./live-deployment.ts";

type Answer = (address: URL) => Response;

const NAMED = { "x-bounda-deployment": "dpl_live" };

const answering = (...answers: Answer[]) => {
  const asked: URL[] = [];
  const fetched = vi.fn(async (address: URL) => {
    asked.push(address);
    const answer = answers[Math.min(asked.length, answers.length) - 1] as Answer;
    return answer(address);
  });
  vi.stubGlobal("fetch", fetched);
  return asked;
};

const status = (code: number, headers: Record<string, string> = {}): Response =>
  new Response(null, { status: code, headers });

beforeEach(() => {
  vi.stubEnv("VERCEL_ENV", "production");
  vi.stubEnv("VERCEL_PROJECT_PRODUCTION_URL", "shop.example");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("liveDeployment", () => {
  it("is the one the production address names, asked where no cache has an answer", async () => {
    const asked = answering(() => status(404, NAMED));
    expect(await liveDeployment()).toBe("dpl_live");
    await liveDeployment();
    expect(asked[0]?.host).toBe("shop.example");
    expect(asked[0]?.pathname).toBe("/_bounda/deployment");
    expect(asked[0]?.search).not.toBe(asked[1]?.search);
  });

  it("is found behind a domain that redirects, and on a redirect to a login", async () => {
    const asked = answering(
      () => status(308, { location: "https://www.shop.example/_bounda/deployment" }),
      () => status(307, { ...NAMED, location: "/login" }),
    );
    expect(await liveDeployment()).toBe("dpl_live");
    expect(asked.map(({ host }) => host)).toEqual(["shop.example", "www.shop.example"]);
  });

  it("is unknown when the address does not say, which is not asked twice", async () => {
    const asked = answering(() => status(200));
    expect(await liveDeployment()).toBeUndefined();
    expect(asked).toHaveLength(1);
  });

  it("is unknown when the address redirects for ever", async () => {
    const asked = answering(() => status(302, { location: "/again" }));
    expect(await liveDeployment()).toBeUndefined();
    expect(asked).toHaveLength(6);
  });

  it("is asked once more when the address is out of reach or answers an error", async () => {
    const unreachable = () => {
      throw new Error("timeout");
    };
    answering(unreachable, () => status(404, NAMED));
    expect(await liveDeployment()).toBe("dpl_live");
    answering(
      () => status(503),
      () => status(404, NAMED),
    );
    expect(await liveDeployment()).toBe("dpl_live");
    const asked = answering(unreachable);
    expect(await liveDeployment()).toBeUndefined();
    expect(asked).toHaveLength(2);
  });

  it.each([
    ["a preview", "VERCEL_ENV", "preview"],
    ["a project whose variables are not exposed", "VERCEL_PROJECT_PRODUCTION_URL", undefined],
  ])("is not asked by %s", async (_, name, value) => {
    vi.stubEnv(name, value);
    const asked = answering(() => status(404, NAMED));
    expect(await liveDeployment()).toBeUndefined();
    expect(asked).toEqual([]);
  });
});

describe("headersNaming", () => {
  it("adds the deployment to the project's own headers", async () => {
    const own = [{ source: "/:path*", headers: [{ key: "x-own", value: "1" }] }];
    const naming = {
      source: "/_bounda/deployment",
      basePath: false,
      headers: [
        { key: "x-bounda-deployment", value: "dpl_1" },
        { key: "cache-control", value: "no-store" },
      ],
    };
    expect(await headersNaming("dpl_1", async () => own)()).toEqual([...own, naming]);
    expect(await headersNaming("dpl_1", undefined)()).toEqual([naming]);
  });
});
