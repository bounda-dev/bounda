import { isDeepStrictEqual } from "node:util";
import { createApp, rebuildReadModel } from "@bounda-dev/core";
import type { Config } from "@bounda-dev/core/config";
import { registry } from "../.bounda/registry.ts";
import type { Answers, ReadModelName } from "./answers.ts";

export interface MeasureArgs {
  readonly config: Config;
  readonly env: Readonly<Record<string, string>>;
  readonly readModel: ReadModelName;
  readonly events: number;
  readonly answers: Answers;
}

export interface MeasureFunction {
  // The seconds one rebuild took, from the call to the new table in place.
  (args: MeasureArgs): Promise<number>;
}

export const measure: MeasureFunction = async ({ config, env, readModel, events, answers }) => {
  const rebuild = () => rebuildReadModel({ registry, config, env, name: readModel });
  const app = await createApp({ registry, config, env });
  try {
    // A run stopped halfway left a rebuild under way, which the next one resumes: that is no whole
    // one to time.
    if ((await app.pendingRebuilds()).includes(readModel)) await rebuild();
    const start = performance.now();
    const result = await rebuild();
    const seconds = (performance.now() - start) / 1000;
    if (!result.done || result.position !== events) {
      throw new Error(`The rebuild of ${readModel} got to ${result.position} of ${events} events`);
    }
    const answer = await {
      orderSummary: app.queries.checkOrderSummary,
      orderRecipients: app.queries.checkOrderRecipients,
      salesByDay: app.queries.checkSalesByDay,
      returns: app.queries.checkReturns,
    }[readModel]();
    if (!isDeepStrictEqual({ ...answer }, answers[readModel])) {
      throw new Error(
        `${readModel} answers ${JSON.stringify(answer)} after its rebuild, not ${JSON.stringify(answers[readModel])}`,
      );
    }
    return seconds;
  } finally {
    await app.stop();
  }
};
