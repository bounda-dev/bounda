// One measurement in a process of its own, as `bounda rebuild` is: started by `rebuild.ts` with
// what to measure as JSON, prints the seconds it took.
import type { Answers, ReadModelName } from "./answers.ts";
import { measure } from "./measure.ts";
import { configOf, envOf, type Target } from "./target.ts";

export interface Measurement {
  readonly target: Target;
  readonly readModel: ReadModelName;
  readonly events: number;
  readonly answers: Answers;
}

const { target, ...rest } = JSON.parse(process.argv[2] as string) as Measurement;
console.log(await measure({ config: configOf(target), env: envOf(target), ...rest }));
