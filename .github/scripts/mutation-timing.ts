// Writes what a shard job took, for the report to measure the package's pace by:
// `node .github/scripts/mutation-timing.ts <package>`, with the epoch second the job started in
// MUTATION_STARTED, whether Stryker ended in MUTATION_FINISHED (`true` or not) and the job's
// timeout in MUTATION_TIMEOUT_MINUTES. It reads
// Stryker's log from `reports/mutation/stryker.log` in the package and writes
// `reports/mutation/timing.json` there (mutation/pace.ts's ShardTiming, less the plan's work).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cutShort, shardClock } from "./mutation/timing.ts";

const [name = ""] = process.argv.slice(2);
const started = Number(process.env.MUTATION_STARTED) * 1000;
const timeoutMinutes = Number(process.env.MUTATION_TIMEOUT_MINUTES);
if (name === "" || !(started > 0) || !(timeoutMinutes > 0)) {
  throw new Error(
    "usage: MUTATION_STARTED=<epoch seconds> MUTATION_TIMEOUT_MINUTES=<minutes> mutation-timing.ts <package>",
  );
}
const ended = Date.now();
const finished = process.env.MUTATION_FINISHED === "true";
const reports = join("packages", name, "reports", "mutation");
const logPath = join(reports, "stryker.log");
const clock = shardClock({
  started,
  ended,
  log: existsSync(logPath) ? readFileSync(logPath, "utf8") : "",
});
mkdirSync(reports, { recursive: true });
const cut = !finished && cutShort({ started, ended, timeoutMinutes });
writeFileSync(join(reports, "timing.json"), `${JSON.stringify({ ...clock, finished, cut })}\n`);
