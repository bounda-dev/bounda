// Runs a command as a heavy run, one at a time on the machine: `node scripts/heavy-run.ts <command> [args...]`.
import { runCommand, withHeavyRunLock } from "./heavy.ts";

const [command, ...args] = process.argv.slice(2);
if (command === undefined) {
  process.stderr.write("Usage: node scripts/heavy-run.ts <command> [args...]\n");
  process.exit(2);
}
process.exitCode = await withHeavyRunLock([command, ...args].join(" "), () =>
  runCommand(command, args),
);
