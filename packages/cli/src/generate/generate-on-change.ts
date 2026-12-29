import { type GenerateArgs, type GenerateReport, generateProject } from "./generate.ts";
import { ConventionError } from "./problems.ts";
import { type FollowFunction, watchFromFirstRun } from "./watch.ts";

export interface WatchArgs extends GenerateArgs {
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
 * Runs the generator, and again after each burst of changes to `domain/`, `read/`,
 * `bounda.personal-data.ts`, `bounda.audit.ts` or a module outside them that shapes a state, until
 * `signal` aborts: for a host whose development server regenerates by itself. No change is lost between the first run and the watch.
 * Resolves when it ends; rejects when the first run fails with anything but a `ConventionError`,
 * and when the file system stops the watch, as it does when the application directory is missing.
 */
export const watch: WatchFunction = async ({
  onReport,
  onError,
  onUnconfirmed,
  signal,
  ...project
}) => {
  const run = async (follow: FollowFunction): Promise<void> => {
    const report = await generateProject(project);
    follow(report.stateModules);
    onReport(report);
  };
  await watchFromFirstRun({
    root: project.root,
    ...(project.appDir === undefined ? {} : { appDir: project.appDir }),
    ...(onUnconfirmed === undefined ? {} : { onUnconfirmed }),
    signal,
    firstRun: async (follow) => {
      try {
        await run(follow);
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
