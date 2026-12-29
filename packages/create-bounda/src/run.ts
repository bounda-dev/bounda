import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import * as clack from "@clack/prompts";
import { Command, CommanderError } from "commander";
import {
  type CreateOptions,
  frameworksOffered,
  OFFER_NEXTJS,
  type Prompts,
  resolveOptions,
} from "./options.ts";
import { scaffoldProject } from "./scaffold.ts";
import { type Exec, generateCommand, installCommand, realExec, runCommand } from "./steps.ts";
import { currentVersions } from "./versions.ts";

export interface Output {
  write(text: string): void;
}

export interface RunCreateArgs {
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly stdout: Output;
  readonly stderr: Output;
  // `null` means non-interactive: the defaults are used.
  readonly prompts?: Prompts | null;
  readonly exec?: Exec;
  readonly userAgent?: string | undefined;
  readonly templateRoot?: string;
  readonly offerNextjs?: boolean;
}

export interface RunCreateFunction {
  (args: RunCreateArgs): Promise<number>;
}

export const EXIT_OK: number = 0;
export const EXIT_FAILURE: number = 1;

const defaultTemplateRoot = (): string => fileURLToPath(new URL("../template/", import.meta.url));

const clackPrompts: Prompts = {
  text: async (message, fallback) => {
    const answer = await clack.text({ message, placeholder: fallback, defaultValue: fallback });
    return clack.isCancel(answer) ? null : answer;
  },
  select: async <Value extends string>(
    message: string,
    options: readonly { readonly value: Value; readonly label: string; readonly hint?: string }[],
  ) => {
    const answer = await clack.select({
      message,
      options: options.map((option) => ({
        value: option.value,
        label: option.label,
        ...(option.hint === undefined ? {} : { hint: option.hint }),
      })) as clack.Option<Value>[],
    });
    return clack.isCancel(answer) ? null : answer;
  },
};

interface Flags {
  readonly runtime?: string;
  readonly framework?: string;
  readonly database?: string;
  readonly pm?: string;
  readonly install: boolean;
  readonly git: boolean;
  readonly yes: boolean;
}

const nextSteps = (options: CreateOptions, cwd: string): string => {
  const where = relative(cwd, options.directory) || ".";
  const lines = [`cd ${where}`];
  if (!options.install) lines.push(runCommand(options.packageManager, "install"));
  lines.push(
    runCommand(options.packageManager, "test"),
    ...(options.database === "postgresql" ? ["docker compose up --wait"] : []),
    runCommand(
      options.packageManager,
      options.runtime === "node" && options.framework === "none" ? "start" : "dev",
    ),
  );
  return lines.map((line) => `  ${line}`).join("\n");
};

const generate = async (
  options: CreateOptions,
  exec: Exec,
  stderr: RunCreateArgs["stderr"],
): Promise<void> => {
  const [command, args] = generateCommand(options.packageManager);
  try {
    await exec(command, args, options.directory);
  } catch (error) {
    stderr.write(
      `warning: generating types failed (${error instanceof Error ? error.message : String(error)}); run ${runCommand(options.packageManager, "generate")} yourself\n`,
    );
  }
};

const create = async (
  directory: string | undefined,
  flags: Flags,
  {
    cwd,
    stdout,
    stderr,
    prompts,
    exec,
    userAgent,
    templateRoot,
    offerNextjs,
  }: Required<
    Pick<
      RunCreateArgs,
      | "cwd"
      | "stdout"
      | "stderr"
      | "prompts"
      | "exec"
      | "userAgent"
      | "templateRoot"
      | "offerNextjs"
    >
  >,
): Promise<number> => {
  const resolved = await resolveOptions({
    raw: {
      ...(directory === undefined ? {} : { directory }),
      ...(flags.runtime === undefined ? {} : { runtime: flags.runtime }),
      ...(flags.framework === undefined ? {} : { framework: flags.framework }),
      ...(flags.database === undefined ? {} : { database: flags.database }),
      ...(flags.pm === undefined ? {} : { packageManager: flags.pm }),
      install: flags.install,
      git: flags.git,
      yes: flags.yes,
    },
    cwd,
    userAgent,
    prompts,
    offerNextjs,
  });
  if (resolved === "cancelled") {
    stderr.write("cancelled\n");
    return EXIT_FAILURE;
  }
  const report = await scaffoldProject({
    templateRoot,
    options: resolved,
    versions: currentVersions(),
  });
  const stack = [
    resolved.runtime,
    ...(resolved.framework === "none" ? [] : [resolved.framework]),
    resolved.database,
  ];
  stdout.write(
    `created ${resolved.name} in ${relative(cwd, resolved.directory) || "."} (${report.files.length} files, ${stack.join(", ")})\n`,
  );
  if (resolved.git) {
    try {
      await exec("git", ["init", "--quiet"], resolved.directory);
      stdout.write("initialised a git repository\n");
    } catch (error) {
      stderr.write(
        `warning: git init failed (${error instanceof Error ? error.message : String(error)})\n`,
      );
    }
  }
  if (resolved.install) {
    const [command, args] = installCommand(resolved.packageManager);
    stdout.write(`installing dependencies with ${resolved.packageManager}\n`);
    try {
      await exec(command, args, resolved.directory);
      if (resolved.runtime === "cloudflare") await generate(resolved, exec, stderr);
    } catch (error) {
      stderr.write(
        `warning: install failed (${error instanceof Error ? error.message : String(error)}); run ${runCommand(resolved.packageManager, "install")} yourself\n`,
      );
    }
  }
  stdout.write(`\nnext:\n${nextSteps(resolved, cwd)}\n`);
  return EXIT_OK;
};

export const runCreate: RunCreateFunction = async ({
  argv,
  cwd,
  stdout,
  stderr,
  prompts = process.stdin.isTTY ? clackPrompts : null,
  exec = realExec,
  userAgent = process.env.npm_config_user_agent,
  templateRoot = defaultTemplateRoot(),
  offerNextjs = OFFER_NEXTJS,
}) => {
  let exitCode = EXIT_OK;
  const program = new Command("create-bounda")
    .description("Create a Bounda project")
    .argument("[directory]", "where to create it (default: bounda-app, or asked)")
    .option("--runtime <name>", "node or cloudflare (default: node, or asked)")
    .option(
      "--framework <name>",
      `${new Intl.ListFormat("en", { type: "disjunction" }).format(frameworksOffered(offerNextjs))} (default: none, or asked)`,
    )
    .option("--database <name>", "sqlite or postgresql, on node (default: sqlite, or asked)")
    .option(
      "--pm <name>",
      "package manager: pnpm, npm, yarn or bun (default: the one running this)",
    )
    .option("--no-install", "do not install dependencies")
    .option("--no-git", "do not run git init")
    .option("-y, --yes", "take the defaults instead of asking", false)
    .configureOutput({
      writeOut: (text) => stdout.write(text),
      writeErr: (text) => stderr.write(text),
    })
    .exitOverride()
    .action(async (directory: string | undefined, flags: Flags) => {
      exitCode = await create(directory, flags, {
        cwd,
        stdout,
        stderr,
        prompts,
        exec,
        userAgent,
        templateRoot,
        offerNextjs,
      });
    });
  try {
    await program.parseAsync([...argv], { from: "user" });
    return exitCode;
  } catch (error) {
    if (error instanceof CommanderError) return error.exitCode === 0 ? EXIT_OK : EXIT_FAILURE;
    stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
    return EXIT_FAILURE;
  }
};
