import { type GenerateArgs, type GenerateReport, generate } from "./generate.ts";
import { ConventionError } from "./problems.ts";
import { watchFromFirstRun } from "./watch.ts";

export interface WatchArgs extends GenerateArgs {
  /**
   * Called before every run reads the project, the first included; `onReport` or `onError` follows.
   */
  readonly onStart?: () => void;
  /**
   * Called after every run that wrote the project, the first included.
   */
  readonly onReport: (report: GenerateReport) => void;
  /**
   * Called with what a run failed with: a `ConventionError` when the layout breaks a convention.
   * Watching goes on.
   */
  readonly onError: (error: unknown) => void;
  /**
   * Called when the file system has reported no change to a file written to test it, so changes may
   * be missed. Watching goes on.
   */
  readonly onUnconfirmed?: () => void;
  /**
   * Ends the watch once the run in progress, if any, is done.
   */
  readonly signal: AbortSignal;
}

export interface WatchFunction {
  (args: WatchArgs): Promise<void>;
}

/**
 * Runs the generator, and again after each burst of changes to `appDir`, `bounda.personal-data.ts`
 * or `bounda.audit.ts`, until `signal` aborts: for a host whose development server regenerates by
 * itself. When `appDir` is the root, only its `domain/` and `read/` are watched: a module beside
 * them that shapes a state starts no run. No change is lost between the first run and the watch.
 * It does not keep the process running. Resolves when it ends; rejects when the first run fails with anything but a `ConventionError`,
 * and when the file system stops the watch, as it does when the application directory is missing.
 */
export const watch: WatchFunction = async ({
  onStart = () => undefined,
  onReport,
  onError,
  onUnconfirmed,
  signal,
  ...project
}) => {
  const run = async (): Promise<void> => {
    onStart();
    onReport(await generate(project));
  };
  await watchFromFirstRun({
    root: project.root,
    ...(project.appDir === undefined ? {} : { appDir: project.appDir }),
    ...(onUnconfirmed === undefined ? {} : { onUnconfirmed }),
    persistent: false,
    signal,
    firstRun: async () => {
      try {
        await run();
      } catch (error) {
        if (!(error instanceof ConventionError)) throw error;
        onError(error);
      }
      return true;
    },
    onChange: run,
    onError,
    onWatching: () => undefined,
  });
};
