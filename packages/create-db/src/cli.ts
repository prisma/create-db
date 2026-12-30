import fs from "fs";
import {
  CliValidationError,
  createBuiltInPrompts,
  isAgent,
  type Prompter,
  type TrpcCliRunParams,
} from "trpc-cli";

import { unusedEnvFileUrls } from "./core/services.js";
import { createDbCli } from "./index.js";
import { isPlainOutput } from "./utils/agent-env.js";
import {
  argumentErrorToJson,
  plainArgumentError,
  toCliJsonError,
  withoutKeys,
  type CliJsonError,
} from "./cli/errors.js";

const NO_WAIT_HELP =
  "Return as soon as the database is created, without waiting until it accepts a connection";

const NO_TELEMETRY_HELP = "Send no analytics events, like DO_NOT_TRACK=1";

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

    // Both are on by default, so the help lists only the flags that turn them off.
    if (option.long === "--wait" || option.long === "--telemetry") option.hidden = true;
    if (option.long === "--no-wait") option.description = NO_WAIT_HELP;
    if (option.long === "--no-telemetry") option.description = NO_TELEMETRY_HELP;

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
        message ??= withoutKeys(parts.join(" "))
          .replace(/\n+Usage: [\s\S]*$/, "")
          .trim()
          .replace(/^error: /, "");
      },
    },
    process: {
      exit: (code) => {
        if (code !== 0 && (json || message)) {
          const output = json ?? argumentErrorToJson(message!, process.argv[2]);
          // Written synchronously, so the JSON isn't cut off by the exit.
          fs.writeSync(1, `${JSON.stringify(output, null, 2)}\n`);
          console.error(output.hint ? `${output.message}\n${output.hint}` : output.message);
        }
        process.exit(code);
      },
    },
  };
}

/**
 * Without a project id, trpc-cli asks for it, and then for every other flag of
 * `claim`. These ones only make sense after a yes to the question of a new
 * database, so nobody is asked for them.
 */
const NEVER_ASKED = ["email", "code", "env"];

function prompts(): Prompter {
  const builtIn = createBuiltInPrompts();
  return {
    ...builtIn,
    input: async (params, context) =>
      NEVER_ASKED.includes(context.option?.name() ?? "") ? "" : builtIn.input(params, context),
  };
}

/** Without --json, trpc-cli prints failures itself. */
const plainCliErrors: TrpcCliRunParams = {
  logger: {
    error: (...parts) =>
      console.error(
        ...parts.map((part) =>
          typeof part === "string" ? plainArgumentError(withoutKeys(part)) : part
        )
      ),
  },
};

// Subcommands take their error output and exit from buildProgram's params,
// the root command from run's, so both get the same ones.
const runParams: TrpcCliRunParams = requestsJson(process.argv.slice(2))
  ? jsonCliErrors()
  : plainCliErrors;
// trpc-cli would also ask when only stdin is a terminal. It leaves its own checks
// to whoever passes the prompts.
const canAsk = !isPlainOutput() && process.stdin.isTTY && !isAgent();
runParams.prompts = canAsk ? prompts() : false;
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
  "  The command returns once the direct connection works, after 30 s at most.\n" +
  "  The pooled one can need up to 20 more seconds: a warning on stderr then says\n" +
  "  so, and --json has \"pooledReady\": false. If the direct one does not work in\n" +
  "  time, the result is still printed, with a warning and \"ready\": false.\n" +
  "  Skip the wait with --no-wait or CREATE_DB_WAIT_MS=0.\n" +
  "  CREATE_DB_WAIT_MS=<milliseconds> sets another limit, 300000 (5 minutes) at most.\n" +
  "  Ctrl+C or SIGTERM during the wait prints the result first, with a warning,\n" +
  "  then exits with 130 or 143.";
const rerunHelp =
  "Running the command again:\n" +
  "  After a run that succeeded, the command creates another database. After one\n" +
  "  that failed or was stopped, it can give you the same one, with \"reused\": true\n" +
  "  in --json: in the same folder, within an hour of the first run, without\n" +
  "  another --region or --ttl, and if the create service supports it.\n" +
  "  For this, it saves a key in your cache folder. If that folder can't be\n" +
  "  written, or is lost between runs, set your own key in the environment variable\n" +
  "  CREATE_DB_IDEMPOTENCY_KEY: the output of uuidgen, and the same key, --region\n" +
  "  and --ttl for every run. You can then get the same database after a success\n" +
  "  too. Keep the key private: whoever has it can connect to the database.";
const agentHelp =
  "For agents: use --json. Give the user claimUrl and the exact deletionDate.\n" +
  "If the output has needsUserDecision, ask the user its question and do what it says.\n" +
  "Create one database per task. Pass --user-agent <agent>/<version> when you create\n" +
  "a database, never with claim.";
const telemetryHelp =
  "Telemetry:\n" +
  "  create, status and claim send analytics events, never a connection string or claim URL.\n" +
  "  Turn them off with --no-telemetry or DO_NOT_TRACK=1.";
const afterHelp = `${connectionHelp}\n\n${waitHelp}\n\n${rerunHelp}\n\n${telemetryHelp}\n\n${agentHelp}`;
const createCommand = program.commands?.find((command) => command.name() === "create");
if (createCommand) {
  // trpc-cli copied the create command's help into the root help before the
  // flags were simplified above. Copy it again, so both list the same flags.
  program.removeAllListeners("afterHelp");
  program.addHelpText("after", createCommand.helpInformation());
}
program.addHelpText("after", afterHelp);
createCommand?.addHelpText("after", afterHelp);
// Said on stderr in every mode: whoever put the URL there expects it to be used.
for (const name of unusedEnvFileUrls()) {
  console.error(`${name} in .env is not used. Set it in the environment of the command instead.`);
}
void cli.run(runParams, program as never);
