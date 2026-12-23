import fs from "fs";
import { CliValidationError, type TrpcCliRunParams } from "trpc-cli";

import { createDbCli } from "./index.js";
import { isPlainOutput } from "./utils/agent-env.js";
import {
  argumentErrorToJson,
  toCliJsonError,
  type CliJsonError,
} from "./cli/errors.js";

type OptionLike = {
  flags?: string;
  long?: string;
};

type CommandLike = {
  name(): string;
  addHelpText(position: "after", text: string): void;
  options?: OptionLike[];
  commands?: CommandLike[];
};

function simplifyHelpFlags(command: CommandLike) {
  for (const option of command.options ?? []) {
    if (!option.flags) {
      continue;
    }

    option.flags = option.flags
      .replace(" [boolean]", "")
      .replace(" [string]", " [value]")
      .replace(" <string>", " <value>");

    if (option.long === "--ttl" || option.flags.includes("--ttl")) {
      option.flags = option.flags
        .replace("<value>", "<duration>")
        .replace("[value]", "[duration]");
    }
  }

  for (const subcommand of command.commands ?? []) {
    simplifyHelpFlags(subcommand);
  }
}

/** Whether the arguments ask for JSON: `--json`, `-j`, or `-j` in a short-flag group such as `-jq`. */
function requestsJson(args: string[]) {
  return args.some(
    (arg) => arg === "--json" || arg === "--json=true" || /^-[a-z]*j[a-z]*$/i.test(arg)
  );
}

/**
 * With --json, print every failure as one JSON object on stdout: argument
 * errors (an unknown flag or region, a bad --ttl), raised while parsing before
 * the command runs, and errors the command throws (see cli/errors.ts). The
 * message also goes to stderr; the usage text is left out, since it's for
 * people.
 */
function jsonCliErrors(): TrpcCliRunParams {
  let json: CliJsonError | undefined;
  let message: string | undefined;
  return {
    // Commander's parse errors skip formatError; trpc-cli passes it input
    // validation failures (CliValidationError) and errors thrown by the command.
    formatError: (cause) => {
      if (!(cause instanceof CliValidationError)) json = toCliJsonError(cause);
      return cause instanceof Error ? cause.message : String(cause);
    },
    logger: {
      error: (...parts) => {
        // trpc-cli appends the command's help to validation errors.
        message ??= parts
          .join(" ")
          .replace(/\n+Usage: [\s\S]*$/, "")
          .trim()
          .replace(/^error: /, "");
      },
    },
    process: {
      exit: (code) => {
        if (code !== 0 && (json || message)) {
          const output = json ?? argumentErrorToJson(message!);
          // Written synchronously, so the JSON isn't cut off by the exit.
          fs.writeSync(1, `${JSON.stringify(output, null, 2)}\n`);
          console.error(output.hint ? `${output.message}\n${output.hint}` : output.message);
        }
        process.exit(code);
      },
    },
  };
}

// Subcommands take their error output and exit from buildProgram's params,
// the root command from run's, so both get the same ones.
const runParams: TrpcCliRunParams = requestsJson(process.argv.slice(2))
  ? jsonCliErrors()
  : {};
// trpc-cli can prompt for missing arguments when only stdin is a terminal.
if (isPlainOutput()) runParams.prompts = false;
const cli = createDbCli();
const program = cli.buildProgram(runParams) as unknown as CommandLike;
simplifyHelpFlags(program);
const connectionHelp =
  "Connection strings:\n" +
  "  pooled (pooledConnectionString, DATABASE_URL_POOLED): for your app at runtime\n" +
  "  direct (connectionString, DATABASE_URL): for migrations and Prisma Studio\n" +
  "  If the service returns no direct one, connectionString is the pooled one.";
const agentHelp =
  "For agents: use --json. Give the user claimUrl and the exact deletionDate.\n" +
  "Create one database per task. Pass --user-agent <agent>/<version>.";
const afterHelp = `${connectionHelp}\n\n${agentHelp}`;
program.addHelpText("after", afterHelp);
program.commands
  ?.find((command) => command.name() === "create")
  ?.addHelpText("after", afterHelp);
void cli.run(runParams, program as never);
