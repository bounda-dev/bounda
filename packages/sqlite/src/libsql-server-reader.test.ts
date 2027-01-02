import { appReaderContract } from "@bounda-dev/core/adapter/testing";
import { afterAll, describe } from "vitest";
import { sqlite } from "./index.ts";
import { startTestServer } from "./test-support.ts";

// On a server of its own: the more tables a database has, the longer each request takes it, and
// this contract starts three stores for each case.
const server = await startTestServer();
let prefixes = 0;

afterAll(async () => {
  await server?.close();
});

describe.skipIf(server === null)("sqlite adapter opened only to be read on a libSQL server", () => {
  appReaderContract({
    create: async () => {
      prefixes += 1;
      return sqlite({ url: server?.url ?? "", tablePrefix: `t${prefixes}_` });
    },
  });
});
