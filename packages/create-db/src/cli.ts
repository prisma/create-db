import fs from "fs";
import { CliValidationError, type TrpcCliRunParams } from "trpc-cli";

import { createDbCli } from "./index.js";
import { isPlainOutput } from "./utils/agent-env.js";
import {
  argumentErrorToJson,
  toCliJsonError,
  type CliJsonError,
} from "./cli/errors.js";

const NO_WAIT_HELP =
  "Return as soon as the database is created, without waiting until it accepts a connection";

type OptionLike = {
  flags?: string;
  long?: string;
  description?: string;
  hidden?: boolean;
};

type CommandLike = {
  name(): string;
  addHelpText(position: "after", text: string): void;
  helpInformation(): string;
  removeAllListeners(event: "afterHelp"): void;
  options?: OptionLike[];
  commands?: CommandLike[];
};

function simplifyHelpFlags(command: CommandLike) {
  for (const option of command.options ?? []) {
    if (!option.flags) {
      continue;
    }

    // The wait is on by default, so the help lists only the flag that turns it off.
    if (option.long === "--wait") option.hidden = true;
    if (option.long === "--no-wait") option.description = NO_WAIT_HELP;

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
const waitHelp =
  "Waiting for the database:\n" +
  "  The command returns once the database accepts a connection, after 30 s at most.\n" +
  "  If it has not by then, the result is still printed, with a warning on stderr\n" +
  "  and \"ready\": false in --json. Skip the wait with --no-wait or CREATE_DB_WAIT_MS=0.\n" +
  "  CREATE_DB_WAIT_MS=<milliseconds> sets another limit, 300000 (5 minutes) at most.\n" +
  "  Ctrl+C or SIGTERM during the wait prints the result first, with a warning,\n" +
  "  then exits with 130 or 143.";
const agentHelp =
  "For agents: use --json. Give the user claimUrl and the exact deletionDate.\n" +
  "Create one database per task. Pass --user-agent <agent>/<version>.";
const afterHelp = `${connectionHelp}\n\n${waitHelp}\n\n${agentHelp}`;
const createCommand = program.commands?.find((command) => command.name() === "create");
if (createCommand) {
  // trpc-cli copied the create command's help into the root help before the
  // flags were simplified above. Copy it again, so both list the same flags.
  program.removeAllListeners("afterHelp");
  program.addHelpText("after", createCommand.helpInformation());
}
program.addHelpText("after", afterHelp);
createCommand?.addHelpText("after", afterHelp);
void cli.run(runParams, program as never);
