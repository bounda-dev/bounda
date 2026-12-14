// Writes what a shard job took, for the report to measure the package's pace by:
// `node .github/scripts/mutation-timing.ts <package>`, with the epoch second the job started in
// MUTATION_STARTED and whether Stryker ended in MUTATION_FINISHED (`true` or not). It reads
// Stryker's log from `reports/mutation/stryker.log` in the package and writes
// `reports/mutation/timing.json` there (mutation/pace.ts's ShardTiming, less the plan's work).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { shardClock } from "./mutation/timing.ts";

const [name = ""] = process.argv.slice(2);
const started = Number(process.env.MUTATION_STARTED) * 1000;
if (name === "" || !(started > 0)) {
  throw new Error("usage: MUTATION_STARTED=<epoch seconds> mutation-timing.ts <package>");
}
const reports = join("packages", name, "reports", "mutation");
const logPath = join(reports, "stryker.log");
const clock = shardClock({
  started,
  ended: Date.now(),
  log: existsSync(logPath) ? readFileSync(logPath, "utf8") : "",
});
mkdirSync(reports, { recursive: true });
writeFileSync(
  join(reports, "timing.json"),
  `${JSON.stringify({ ...clock, finished: process.env.MUTATION_FINISHED === "true" })}\n`,
);
