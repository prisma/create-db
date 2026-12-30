import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execa } from "execa";
import fs from "fs";
import http from "http";
import type { AddressInfo } from "net";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import * as contract from "../../../apps/create-db-worker/src/keep/contract.js";
import { hashProof, proofHashes } from "../../../apps/create-db-worker/src/keep-proof.js";
import { confirmCode, findProofs, keepError, keepProof, requestCode } from "../src/core/keep.js";

// Keeping a database by email: the question that a create prints when the
// service offers it, and `create-db claim` with --email and --code. The built
// CLI runs against a local stand-in for both services; nothing reaches a real one.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.resolve(__dirname, "../dist");
const { version: PACKAGE_VERSION } = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, "../package.json"), "utf8")
);

const PROJECT_ID = "proj_cmexample0001";
const PASSWORD = "p@ss/wörd";
// The worker's test has the same one.
const PROOF = "ctJZYs_eevxFHPnUSQPSEZClc7J6vWtTMYLgVlByCys";
const EMAIL = "Anna.Lee+db@mail.example.dev";
const CODE = "012345";
const databaseUrl = (password = PASSWORD, host = "db.prisma.io") =>
  `postgresql://user:${encodeURIComponent(password)}@${host}:5432/postgres?sslmode=require`;
const DIRECT = databaseUrl();
const POOLED = databaseUrl(PASSWORD, "pooled.db.prisma.io");

const DELETION_DATE = "2027-01-28T12:00:59Z";
const IN_WORDS = "28 January 2027, 12:00 UTC";
// Far away and long gone, whenever the tests run.
const LINK_WORKS = "2099-01-02T03:04:05Z";
const LINK_WORKS_IN_WORDS = "2 January 2099, 03:04 UTC";
const LINK_ENDED = "2026-01-02T03:04:05Z";

const CODE_SENT = {
  success: true,
  state: "code_sent",
  projectId: PROJECT_ID,
  deletionDate: DELETION_DATE,
  claimLinkEndsAt: LINK_WORKS,
  codeExpiresAt: "2026-12-29T12:15:00Z",
};
const KEPT = {
  success: true,
  state: "kept",
  projectId: PROJECT_ID,
  workspaceId: "wksp_cmworkspace1",
  databaseId: "db_cmdatabase1",
};

type Call = { method: string; path: string; body: string };
type Answer = {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
  /** The connection breaks in the middle of the body. */
  cut?: true;
};

let server: http.Server;
let serviceUrl: string;
let workDir: string;
let calls: Call[] = [];
let offer: unknown;
let direct: string | undefined;
let pooled: string | undefined;
let keepAnswer: Answer | undefined;
let statusAnswer: Answer | undefined;
let onCreate: (() => void) | undefined;
let projectId: string;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const { pathname } = new URL(req.url ?? "/", "http://localhost");
      calls.push({ method: req.method ?? "", path: pathname, body });
      const send = ({ status = 200, body = {}, headers, cut }: Answer) => {
        const text = typeof body === "string" ? body : JSON.stringify(body);
        res.writeHead(status, {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(text),
          ...headers,
        });
        if (cut) res.write(text.slice(0, 40), () => req.socket.destroy());
        else res.end(text);
      };

      if (pathname === "/create") {
        onCreate?.();
        return send({
          status: 201,
          body: {
            data: {
              id: projectId,
              database: {
                name: "db",
                region: { id: "us-east-1" },
                connections: [
                  {
                    endpoints: {
                      ...(direct ? { direct: { connectionString: direct } } : {}),
                      ...(pooled ? { pooled: { connectionString: pooled } } : {}),
                    },
                  },
                ],
              },
            },
            deletionDate: DELETION_DATE,
            ...(offer === undefined ? {} : { agentOffer: offer }),
          },
        });
      }
      if (pathname === "/keep/request" || pathname === "/keep/confirm") {
        return send(keepAnswer ?? { status: 404, body: { error: "not found" } });
      }
      if (pathname === "/api/status") return send(statusAnswer ?? { status: 503 });
      return send({});
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  serviceUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  calls = [];
  offer = undefined;
  direct = DIRECT;
  pooled = POOLED;
  keepAnswer = undefined;
  statusAnswer = undefined;
  onCreate = undefined;
  projectId = PROJECT_ID;
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), "create-db-keep-"));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(workDir, { recursive: true, force: true });
});

/** With a clean environment, so the agent that runs the tests isn't found. */
const runOptions = (env: Record<string, string> = {}, input?: string) => ({
  cwd: workDir,
  extendEnv: false,
  env: {
    PATH: process.env.PATH ?? "",
    HOME: workDir,
    CREATE_DB_WORKER_URL: serviceUrl,
    CLAIM_DB_WORKER_URL: serviceUrl,
    CREATE_DB_WAIT_MS: "0",
    ...env,
  },
  input,
  reject: false as const,
  timeout: 15000,
});
const CLI = path.join(DIST, "cli.mjs");
const runNode = (args: string[]) => execa("node", args, runOptions());
const runCli = (args: string[], env?: Record<string, string>, input?: string) =>
  execa("node", [CLI, ...args], runOptions(env, input));
/** Runs a command that the output tells an agent to run, the way an agent does it. */
const runPrinted = (command: string) =>
  execa("sh", ["-c", command.replace("npx create-db@latest", `node "${CLI}"`)], runOptions());

const AGENT = { CLAUDECODE: "1" };

/** A person at a terminal. The browser opens nothing, and says so in a file. */
function terminalEnv({ stdin = true } = {}) {
  const shim = path.join(workDir, "terminal.cjs");
  fs.writeFileSync(
    shim,
    `
    process.stdin.isTTY = ${stdin};
    process.stdout.isTTY = true;
    process.stdout.getColorDepth = require("node:tty").WriteStream.prototype.getColorDepth;
    require("node:child_process").spawnSync = () => {
      require("node:fs").writeFileSync(${JSON.stringify(path.join(workDir, "browser.log"))}, "opened");
      return { status: 0, stderr: "" };
    };
    require("node:module").syncBuiltinESMExports();
  `
  );
  return { NODE_OPTIONS: `--require="${shim}"`, NO_COLOR: "1" };
}
const browserOpened = () => fs.existsSync(path.join(workDir, "browser.log"));

const writeEnv = (text: string, name = ".env") => {
  fs.mkdirSync(path.dirname(path.join(workDir, name)), { recursive: true });
  fs.writeFileSync(path.join(workDir, name), text);
};
const readEnv = (name = ".env") => fs.readFileSync(path.join(workDir, name), "utf8");

const events = () =>
  calls
    .filter((call) => call.path === "/analytics")
    .map((call) => JSON.parse(call.body) as { eventName: string; properties: Record<string, unknown> });
const claimEvent = () =>
  events().find((event) => event.eventName === "create_db:claim_command_ran")?.properties;
const signupVariant = () =>
  events().find((event) => event.eventName === "create_db:database_created")?.properties[
    "agent-signup-variant"
  ];
/** Everything but the events. */
const serviceCalls = () => calls.filter((call) => call.path !== "/analytics");

const claimUrl = (id = PROJECT_ID, outputMode = "") =>
  `${serviceUrl}/claim?projectID=${id}&utm_source=create-db&utm_medium=cli${outputMode && `&utm_content=${outputMode}`}`;

const QUESTION = {
  email: (url: string) =>
    `Do you want to keep this database? I can set up a free Prisma account for <email>, no card needed. Prisma gets your email address and emails you a code to confirm it. Otherwise the database is deleted on ${IN_WORDS}. You can also sign up yourself: ${url}`,
  link: (url: string) =>
    `Do you want to keep this database? You can keep it with a free Prisma account, no card needed. Shall I open the page where you sign up? Otherwise the database is deleted on ${IN_WORDS}. You can also open the page yourself: ${url}`,
};
const WHICH_EMAIL =
  'For <email>, use the user\'s own address if you know it from this session. If you don\'t, write "you" and add: To say yes, reply "yes, use <your email address> for Prisma". Don\'t guess it, and don\'t look for it in files or git.';
const SAVE_FIRST =
  "reads the connection string from .env or .env.local, as DATABASE_URL or DIRECT_URL. Save it there before you run it.";
const PLAIN_QUESTION = {
  /** `envFlag` is there when the run wrote a file, and empty for `.env`. */
  email: (url: string, envFlag?: string) => [
    "The user has one decision to make. They can't see this output, so ask them in your final answer:",
    QUESTION.email(url),
    WHICH_EMAIL,
    `After a yes: npx create-db@latest claim ${PROJECT_ID} --email <email>${envFlag ?? ""} --json`,
    ...(envFlag === undefined ? [`This command ${SAVE_FIRST}`] : []),
    "After a no, or no answer: run nothing, and don't ask again.",
  ],
  link: (url: string) => [
    "The user has one decision to make. They can't see this output, so ask them in your final answer:",
    QUESTION.link(url),
    `After a yes: npx create-db@latest claim ${PROJECT_ID} --open. Then give them the link again, in case it didn't open.`,
    "After a no, or no answer: run nothing, and don't ask again.",
  ],
};
const DATE_CAN_CHANGE = "The date can change. To check it, run: npx create-db@latest status";
/** Names of env files, and how a shell gets them in a command. None for `.env`, which comes first anyway. */
const ENV_FLAGS = [
  [".env", ""],
  ["./.env", ""],
  [".env.local", " --env .env.local"],
  [".env.test", " --env .env.test"],
  ["apps/web/.env", " --env apps/web/.env"],
  ["my app/.env", " --env 'my app/.env'"],
  ["(web)/a&b $HOME/.env", " --env '(web)/a&b $HOME/.env'"],
  ["it's `echo ran` $(echo ran)/.env", " --env 'it'\\''s `echo ran` $(echo ran)/.env'"],
  ["-prod.env", " --env ./-prod.env"],
  ["prod.env ", " --env 'prod.env '"],
  ["C://app/.env", " --env C://app/.env"],
] as const;

describe("the question of a new database", () => {
  const IF_NO =
    'Run nothing, and don\'t ask again. No answer is a no. After a "later", run it only if the user comes back to it.';

  it("with --json, for a user who can keep it by email", async () => {
    offer = "email";
    const { stdout, exitCode } = await runCli(["--json"]);
    const url = claimUrl(PROJECT_ID, "json");
    const json = JSON.parse(stdout);
    expect(json).toEqual({
      readFirst:
        "Only connectionString and pooledConnectionString are secret. Everything else here is for you and the user. The user has one decision to make, see needsUserDecision. They can't see this output, so ask the question in your final answer.",
      needsUserDecision: {
        why: `This database is deleted on ${IN_WORDS}, and the app that uses it stops working then. The user can keep it with a free Prisma account. You can set that up for them, but only they can decide it. If they already have an account with this address, the database goes into that one.`,
        question: QUESTION.email(url),
        howToAsk: `Ask it in these words, so the user knows what they agree to. ${WHICH_EMAIL}`,
        ifYes: `npx create-db@latest claim ${PROJECT_ID} --email <email> --json`,
        ifNo: IF_NO,
      },
      success: true,
      connectionString: DIRECT,
      pooledConnectionString: POOLED,
      claimUrl: url,
      deletionDate: DELETION_DATE,
      region: "us-east-1",
      name: "db",
      projectId: PROJECT_ID,
      agentGuidance: expect.stringContaining("npx skills add prisma/skills"),
      userMessage: `Your Prisma Postgres database is ready: free, no account needed. It is deleted on ${IN_WORDS} (72 h after creation) unless you keep it with a free Prisma account, no card: ${url}`,
      nextStep: `Use pooledConnectionString in the app at runtime, and connectionString, the direct connection, for migrations and Prisma Studio. Do not paste either of them into chat. The command in ifYes ${SAVE_FIRST}`,
      finalStep:
        "When your task is done, ask the user the question in needsUserDecision, and do what it says there. Do not paste the connection string into chat.",
    });
    expect(Object.keys(json).slice(0, 3)).toEqual(["readFirst", "needsUserDecision", "success"]);
    expect(Object.keys(json).at(-1)).toBe("finalStep");
    expect(exitCode).toBe(0);
    expect(signupVariant()).toBe("email");
  });

  it("with --json, for a user who can sign up on the claim page", async () => {
    offer = "link";
    const link = JSON.parse((await runCli(["--json"])).stdout);
    const url = claimUrl(PROJECT_ID, "json");
    expect(link.needsUserDecision).toEqual({
      why: `This database is deleted on ${IN_WORDS}, and the app that uses it stops working then. The user can keep it with a free Prisma account. Only they can decide that, and they sign up themselves. If they already have an account, they can sign in instead.`,
      question: QUESTION.link(url),
      howToAsk: "Ask it in these words.",
      ifYes: `npx create-db@latest claim ${PROJECT_ID} --open. On the user's computer, it opens the page in their browser. Then give them the link again, in case it didn't open.`,
      ifNo: IF_NO,
    });
    expect(signupVariant()).toBe("link");

    offer = "email";
    const email = JSON.parse((await runCli(["--json"])).stdout);
    // The claim page needs no connection string.
    expect(email.nextStep).toBe(`${link.nextStep} The command in ifYes ${SAVE_FIRST}`);
    const same = { needsUserDecision: 0, nextStep: 0 };
    expect({ ...link, ...same }).toEqual({ ...email, ...same });
  });

  it("names only the connection string there is, and keeps the lifetime that was asked for", async () => {
    offer = "email";
    pooled = undefined;
    const json = JSON.parse((await runCli(["--json", "--ttl", "2h"])).stdout);
    expect(json.readFirst).toMatch(/^Only connectionString is secret\. Everything else/);
    expect(json.nextStep).toBe(
      `Use connectionString in the app. Do not paste it into chat. The command in ifYes ${SAVE_FIRST}`
    );
    expect(json.userMessage).toContain(`on ${IN_WORDS} (2 h after creation) unless`);
  });

  it.each(["email", "link"] as const)(
    "in plain text below today's output, when an agent reads it (%s)",
    async (kind) => {
      const today = await runCli([], AGENT);
      expect(signupVariant()).toBe("off");
      calls = [];
      offer = kind;
      const asked = await runCli([], AGENT);
      expect(asked.stdout).toBe(
        [today.stdout, ...PLAIN_QUESTION[kind](claimUrl(PROJECT_ID, "default"))].join("\n")
      );
      expect(asked.stderr).toBe(today.stderr);
      expect(signupVariant()).toBe(kind);
    }
  );

  it("also after --env, and the file says that the date can change", async () => {
    offer = "email";
    const asked = await runCli(["--env", ".env"], AGENT);
    expect(asked.stdout.split("\n").slice(2)).toEqual(
      PLAIN_QUESTION.email(claimUrl(PROJECT_ID, "env"), "")
    );
    expect(readEnv()).toContain(DATE_CAN_CHANGE);
    expect(signupVariant()).toBe("email");
  });

  it.each(ENV_FLAGS)("has a command that finds the file of --env %s", async (name, envFlag) => {
    offer = "email";
    keepAnswer = { status: 202, body: CODE_SENT };
    fs.mkdirSync(path.dirname(path.join(workDir, name)), { recursive: true });

    const plain = await runCli([`--env=${name}`], AGENT);
    expect(plain.stdout.split("\n").slice(-5)).toEqual(
      PLAIN_QUESTION.email(claimUrl(PROJECT_ID, "env"), envFlag)
    );
    const json = JSON.parse((await runCli(["--json", `--env=${name}`])).stdout);
    const { ifYes } = json.needsUserDecision;
    expect(ifYes).toBe(`npx create-db@latest claim ${PROJECT_ID} --email <email>${envFlag} --json`);
    expect(json.nextStep).toMatch(/Do not paste either of them into chat\.$/);

    calls = [];
    const request = JSON.parse((await runPrinted(ifYes.replace("<email>", EMAIL))).stdout);
    expect(request.state).toBe("code_sent");
    keepAnswer = { body: KEPT };
    const finish = /run: (npx .*? --json)\./.exec(request.nextStep)![1]!;
    expect(finish).toBe(`npx create-db@latest claim ${PROJECT_ID} --code <code>${envFlag} --json`);
    expect(JSON.parse((await runPrinted(finish.replace("<code>", CODE))).stdout).state).toBe("kept");
    expect(serviceCalls().map((call) => JSON.parse(call.body).proofs)).toEqual([[PROOF], [PROOF]]);
  });

  it.each([
    [".env", "DATABASE_URL"],
    [".env.local", "DIRECT_URL"],
  ])("without --env, has a command that works once the connection string is in %s as %s", async (name, key) => {
    offer = "email";
    keepAnswer = { status: 202, body: CODE_SENT };
    const { needsUserDecision, connectionString } = JSON.parse((await runCli(["--json"])).stdout);
    const command = needsUserDecision.ifYes.replace("<email>", EMAIL);
    expect(JSON.parse((await runPrinted(command)).stdout).error).toBe("no_connection_string_found");
    writeEnv(`${key}="${connectionString}"\n`, name);
    expect(JSON.parse((await runPrinted(command)).stdout).state).toBe("code_sent");
  });

  it("names a file behind a linked folder, whose path only looks like .env", async () => {
    offer = "email";
    keepAnswer = { status: 202, body: CODE_SENT };
    fs.mkdirSync(path.join(workDir, "shared/config"), { recursive: true });
    fs.symlinkSync("shared/config", path.join(workDir, "link"));
    const { stdout } = await runCli(["--json", "--env", "link/../.env"]);
    expect(readEnv("shared/.env")).toContain(DIRECT);
    const { ifYes } = JSON.parse(stdout).needsUserDecision;
    expect(ifYes).toContain(" --env link/../.env --json");
    const request = await runPrinted(ifYes.replace("<email>", EMAIL));
    expect(JSON.parse(request.stdout).state).toBe("code_sent");
  });

  it.each([
    [".env", ""],
    ["./.env", ""],
    [".env.local", " --env .env.local"],
    ["my app/.env", " --env 'my app/.env'"],
    ["a$&b.env", " --env 'a$&b.env'"],
    ["prod.env ", " --env 'prod.env '"],
    [" prod.env", " --env ' prod.env'"],
  ])("the comment in %s has a command that finds this file", async (name, envFlag) => {
    offer = "email";
    // Files with another database, which the command must not take.
    for (const other of [".env", "prod.env"]) writeEnv(`CLAIM_URL="${claimUrl("proj_older")}"\n`, other);
    fs.mkdirSync(path.dirname(path.join(workDir, name)), { recursive: true });
    await runCli(["--json", "--env", name]);
    const written = readEnv(name);
    const command = /^# Prisma .* To check it, run: (.*)$/m.exec(written)?.[1];
    expect(command).toBe(`npx create-db@latest status${envFlag}`);

    statusAnswer = { body: { state: "unclaimed", deletionDate: DELETION_DATE } };
    const { stdout } = await runPrinted(`${command} --json`);
    expect(JSON.parse(stdout)).toMatchObject({ projectId: PROJECT_ID, deletionDate: DELETION_DATE });

    // The next create puts its own comment over this one.
    await runCli(["--json", "--env", name]);
    expect(readEnv(name)).toBe(written);
  });

  it.each(["email", "link"] as const)("also when the file could not be written (%s)", async (kind) => {
    offer = kind;
    const folder = path.join(workDir, "gone");
    onCreate = () => fs.rmSync(folder, { recursive: true });
    for (const args of [[], ["--json"]]) {
      fs.mkdirSync(folder);
      const asked = await runCli(["--env", "gone/.env", ...args], AGENT);
      expect(asked.exitCode).toBe(1);
      // No file to name: the agent saves the connection string from the output.
      expect(asked.stdout).not.toContain("--env");
      if (args.length > 0) {
        const { needsUserDecision, nextStep } = JSON.parse(asked.stdout);
        expect(needsUserDecision).toBeDefined();
        expect(nextStep.includes(`The command in ifYes ${SAVE_FIRST}`)).toBe(kind === "email");
      } else {
        expect(asked.stdout).toContain(PLAIN_QUESTION[kind](claimUrl(PROJECT_ID, "env")).join("\n"));
      }
    }
  });

  it.each<[string, number[], () => void]>([
    ["for a project ID that could be anything, as it goes into a command", [0, 0], () => (projectId = "proj_x$(echo ran)")],
    ["without a connection string, which the command needs", [1, 0], () => (direct = pooled = undefined)],
  ])("is not there %s", async (_, codes, change) => {
    offer = "email";
    change();
    const exitCodes: unknown[] = [];
    for (const args of [["--json"], ["--env", ".env"]]) {
      calls = [];
      const { stdout, exitCode } = await runCli(args, AGENT);
      expect(stdout).not.toMatch(/needsUserDecision|one decision to make|--email/);
      expect(signupVariant()).toBe("off");
      exitCodes.push(exitCode);
    }
    expect(exitCodes).toEqual(codes);
    expect(readEnv()).not.toContain(DATE_CAN_CHANGE);
  });

  it("with --json --env, the file says that the date can change too", async () => {
    offer = "link";
    await runCli(["--json", "--env", ".env"]);
    expect(readEnv()).toContain(DATE_CAN_CHANGE);
  });

  // [arguments, environment, offer]
  const TERMINAL = "a person at a terminal";
  it.each<[string[], Record<string, string> | typeof TERMINAL, unknown]>([
    [[], {}, "email"],
    [["--env", ".env"], {}, "email"],
    [["--quiet"], AGENT, "email"],
    [["--env", ".env", "--quiet"], AGENT, "link"],
    [["--json"], { CI: "true" }, "email"],
    [["--json", "--env", ".env"], { CI: "true" }, "email"],
    [[], { ...AGENT, CI: "1" }, "link"],
    [[], TERMINAL, "email"],
    [["--env", ".env"], TERMINAL, "link"],
    [["--json"], {}, "sms"],
    [["--json"], {}, "EMAIL"],
    [["--json"], {}, true],
    [[], AGENT, { email: true }],
    [["--json"], {}, null],
  ])("is not there with %j, %j and the offer %j: every byte is as without one", async (args, env, made) => {
    const run = async (value: unknown) => {
      calls = [];
      offer = value;
      fs.rmSync(path.join(workDir, ".env"), { force: true });
      const { stdout, stderr, exitCode } = await runCli(
        args,
        env === TERMINAL ? terminalEnv() : (env as Record<string, string>)
      );
      const file = args.includes(".env") ? readEnv() : "";
      return { stdout, stderr, exitCode, file, variant: signupVariant() };
    };
    const without = await run(undefined);
    expect(without).toMatchObject({ exitCode: 0, variant: "off" });
    expect(without.stdout + without.file).toContain(DIRECT.slice(0, 20));
    expect(without.stdout + without.file).not.toMatch(
      /needsUserDecision|one decision to make|date can change/
    );
    expect(await run(made)).toEqual(without);
  });

  it("is not part of what create() returns", async () => {
    const create = async () => {
      const { stdout } = await runNode([
        "--input-type=module",
        "-e",
        `import { create } from ${JSON.stringify(path.join(DIST, "index.mjs"))};
         console.log(JSON.stringify(await create()));`,
      ]);
      return JSON.parse(stdout);
    };
    const without = await create();
    offer = "email";
    expect(await create()).toEqual(without);
    expect(without.success).toBe(true);
    expect(signupVariant()).toBe("off");
  });
});

describe("the proof", () => {
  it("is the one of the create worker, for the direct and the pooled string", async () => {
    expect(keepProof(PASSWORD, PROJECT_ID)).toBe(PROOF);
    expect(keepProof(PASSWORD, "cmexample0001")).toBe(PROOF);
    for (const endpoints of [
      { direct: { connectionString: DIRECT } },
      { pooled: { connectionString: POOLED } },
    ]) {
      expect(await proofHashes(PROJECT_ID, [{ endpoints }])).toEqual([await hashProof(PROOF)]);
    }
    expect(keepProof(PASSWORD, "proj_cmexample0002")).not.toBe(PROOF);
    expect(keepProof("another password", PROJECT_ID)).not.toBe(PROOF);
  });

  const NAMES = ["DATABASE_URL", "DATABASE_URL_POOLED", "DIRECT_URL", "POSTGRES_URL"];
  const proofs = (...passwords: string[]) =>
    passwords.map((password) => keepProof(password, PROJECT_ID));
  const file = (text: string, name = ".env") => {
    writeEnv(text, name);
    return path.join(workDir, name);
  };

  beforeEach(() => {
    for (const name of NAMES) vi.stubEnv(name, undefined);
  });

  it.each(NAMES)("uses %s of a file and of the environment", (name) => {
    expect(findProofs(PROJECT_ID, [file(`${name}=${DIRECT}`)]).proofs).toEqual([PROOF]);
    vi.stubEnv(name, POOLED);
    expect(findProofs(PROJECT_ID, []).proofs).toEqual([PROOF]);
  });

  it.each([
    `DATABASE_URL="${DIRECT}"`,
    `DATABASE_URL='${DIRECT}'`,
    `export DATABASE_URL="${DIRECT}" # the app`,
    `OTHER=1\r\nDATABASE_URL="${DIRECT}"\r\n`,
  ])("reads the file like the app does: %s", (text) => {
    expect(findProofs(PROJECT_ID, [file(text)])).toEqual({ proofs: [PROOF], unread: [] });
  });

  it.each([
    databaseUrl(PASSWORD, "localhost"),
    databaseUrl(PASSWORD, "db.prisma.io.example.test"),
    databaseUrl(PASSWORD, "xdb.prisma.io"),
    databaseUrl(PASSWORD, "accelerate.prisma-data.net"),
    `postgresql://db.prisma.io:${encodeURIComponent(PASSWORD)}@example.test/postgres`,
    "postgresql://user@db.prisma.io:5432/postgres",
    "postgresql://user:%zz@db.prisma.io:5432/postgres",
    "not a connection string",
    "",
  ])("never uses the password of another database, or a value without one: %s", (value) => {
    expect(findProofs(PROJECT_ID, [file(`DATABASE_URL="${value}"`)]).proofs).toEqual([]);
    vi.stubEnv("POSTGRES_URL", value);
    expect(findProofs(PROJECT_ID, []).proofs).toEqual([]);
  });

  it("makes one for each different password, files first", () => {
    const first = file(`DATABASE_URL="${databaseUrl("a")}"\nDATABASE_URL_POOLED="${databaseUrl("a", "pooled.db.prisma.io")}"`);
    const second = file(`DATABASE_URL="${databaseUrl("b")}"`, ".env.local");
    vi.stubEnv("DATABASE_URL", databaseUrl("c"));
    vi.stubEnv("DIRECT_URL", databaseUrl("a"));
    expect(findProofs(PROJECT_ID, [first, second]).proofs).toEqual(proofs("a", "b", "c"));

    const four = NAMES.map((name, i) => `${name}="${databaseUrl(`more${i}`)}"`).join("\n");
    expect(findProofs(PROJECT_ID, [first, second, file(four, "more.env")]).proofs).toEqual(
      proofs("a", "b", "more0", "more1", "more2", "more3", "c")
    );
  });

  it("goes on without a file that is missing or can't be read, and names it", () => {
    vi.stubEnv("DATABASE_URL", DIRECT);
    const missing = path.join(workDir, "missing", ".env");
    expect(findProofs(PROJECT_ID, [missing, file("OTHER=1"), workDir])).toEqual({
      proofs: [PROOF],
      unread: [missing, workDir],
    });
  });
});

describe("create-db claim --email", () => {
  const MESSAGE = `The database now stays until ${IN_WORDS}. Prisma sent an email to ${EMAIL}. Is this address right? Whoever gets the email can take the database. Paste the 6-digit code from it here, and I'll finish your account. The code works for 15 minutes, and nobody can sign in with it. If you're later than that, press the button in the same email, and then "Keep it" on the page.`;
  const nextStep = (envFlag = "") =>
    `When the user gives you the code, run: npx create-db@latest claim ${PROJECT_ID} --code <code>${envFlag} --json. Write the code without the space. Don't look for the code yourself, for example in the user's inbox. If the address was wrong, run your command with --email again, with the right address. If no email came after a minute, check the spam folder with the user, then run that command once more. If the user pressed the button instead, check with: npx create-db@latest status ${PROJECT_ID} --json. "state": "unclaimed" means they still have to press "Keep it" on the page. "outcome": "claimed" means it's done. If it says so but the user didn't use the code, the button or the claim link, someone else has the database: tell the user to write to support@prisma.io.`;

  beforeEach(() => {
    writeEnv(`DATABASE_URL="${DIRECT}"\nDATABASE_URL_POOLED="${POOLED}"\n`);
    keepAnswer = { status: 202, body: CODE_SENT };
  });

  it("sends the address with a proof, and tells the agent what comes next", async () => {
    const before = readEnv();
    const result = await runCli(["claim", PROJECT_ID, "--email", ` ${EMAIL} `, "--json"], AGENT);
    expect(serviceCalls().map(({ method, path }) => `${method} ${path}`)).toEqual([
      "POST /keep/request",
    ]);
    expect(JSON.parse(serviceCalls()[0]!.body)).toEqual({
      projectId: PROJECT_ID,
      proofs: [PROOF],
      email: EMAIL,
      agent: "claude",
      cliVersion: PACKAGE_VERSION,
      telemetry: true,
    });
    expect(JSON.parse(result.stdout)).toEqual({
      ...CODE_SENT,
      readFirst:
        "Nothing here is secret. To finish, you need the 6-digit code from Prisma's email. Only the user can give it to you. Ask for it in your final answer, because the user can't see this output.",
      userMessage: `${MESSAGE} If no email comes, you can sign up yourself until ${LINK_WORKS_IN_WORDS}: ${claimUrl()}`,
      nextStep: nextStep(),
    });
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(claimEvent()).toEqual({
      distinct_id: expect.any(String),
      command: "create-db",
      "project-id": PROJECT_ID,
      "agent-question-variant": expect.stringMatching(/^(link|question)$/),
      agent: "claude",
      "claim-state": "unknown",
      "has-open-flag": false,
      opened: false,
      "has-json-flag": true,
      "has-email-flag": true,
      "has-code-flag": false,
      result: "code_sent",
      "cli-version": PACKAGE_VERSION,
      platform: process.platform,
    });
    expect(readEnv()).toBe(before);
  });

  it.each([undefined, LINK_ENDED, "soon"])(
    "leaves the claim link out when it has ended or its end is unknown (%s)",
    async (claimLinkEndsAt) => {
      keepAnswer = { status: 202, body: { ...CODE_SENT, claimLinkEndsAt } };
      const { stdout } = await runCli(["claim", PROJECT_ID, "--email", EMAIL, "--json"]);
      expect(JSON.parse(stdout).userMessage).toBe(MESSAGE);
    }
  );

  it("takes a blank --env as not given", async () => {
    const { stdout } = await runCli(["claim", PROJECT_ID, "--email", EMAIL, "--json", "--env", " "]);
    expect(JSON.parse(stdout).nextStep).toBe(nextStep());
  });

  it("doesn't need the time when the code expires, which it only passes on", async () => {
    keepAnswer = { status: 202, body: { ...CODE_SENT, codeExpiresAt: undefined } };
    const { stdout } = await runCli(["claim", PROJECT_ID, "--email", EMAIL, "--json"]);
    expect(JSON.parse(stdout)).toMatchObject({ state: "code_sent", nextStep: nextStep() });
  });

  it.each([{ projectId: "proj_x$(echo ran)" }, { deletionDate: "soon" }])(
    "takes no answer with a value that can't be right: %j",
    async (more) => {
      keepAnswer = { status: 202, body: { ...CODE_SENT, ...more } };
      const { stdout, exitCode } = await runCli(["claim", PROJECT_ID, "--email", EMAIL, "--json"]);
      expect(JSON.parse(stdout).error).toBe("not_available");
      expect(exitCode).toBe(1);
    }
  );

  it("prints the two messages for an agent or a script without --json", async () => {
    const { stdout, stderr } = await runCli(["claim", PROJECT_ID, "--email", EMAIL]);
    expect(stdout).toBe(
      `${MESSAGE} If no email comes, you can sign up yourself until ${LINK_WORKS_IN_WORDS}: ${claimUrl()}\n\n${nextStep()}`
    );
    expect(stderr).toBe("");
    expect(JSON.parse(serviceCalls()[0]!.body).agent).toBe("other");
  });

  it("prints less for a person at a terminal", async () => {
    const { stdout } = await runCli(["claim", PROJECT_ID, "--email", EMAIL], terminalEnv());
    expect(stdout.split("\n")).toEqual([
      `Prisma sent an email to ${EMAIL}. The database now stays until ${IN_WORDS}.`,
      `Finish with the 6-digit code from the email, without the space: npx create-db@latest claim ${PROJECT_ID} --code <code>`,
      'Or press the button in the email, and then "Keep it" on the page.',
    ]);
  });

  it.each(["apps/web/.env", ".env", "./.env"])(
    "reads the file from --env %s, and names it for the next command",
    async (name) => {
      writeEnv(`DATABASE_URL=${databaseUrl("from the named file")}`, name);
      writeEnv(`DATABASE_URL=${databaseUrl("from .env.local")}`, ".env.local");
      const environment = { DATABASE_URL: databaseUrl("from the environment") };
      const { stdout } = await runCli(
        ["claim", PROJECT_ID, "--email", EMAIL, "--json", "--env", name],
        environment
      );
      expect(JSON.parse(stdout).nextStep).toBe(nextStep(` --env ${name}`));

      keepAnswer = { body: KEPT };
      await runCli(["claim", PROJECT_ID, "--code", CODE, "--json", "--env", name], environment);
      // Not the ones in .env and .env.local when nobody named them.
      const proofs = ["from the named file", "from the environment"].map((password) =>
        keepProof(password, PROJECT_ID)
      );
      expect(serviceCalls().map((call) => JSON.parse(call.body).proofs)).toEqual([proofs, proofs]);
    }
  );

  it("looks in .env.local too", async () => {
    fs.rmSync(path.join(workDir, ".env"));
    writeEnv(`POSTGRES_URL=${DIRECT}`, ".env.local");
    await runCli(["claim", PROJECT_ID, "--email", EMAIL]);
    expect(JSON.parse(serviceCalls()[0]!.body).proofs).toEqual([PROOF]);
  });

  it.each([
    [["--no-telemetry"], {}],
    [[], { DO_NOT_TRACK: "1" }],
  ])("tells the service when telemetry is off, and sends no event (%j, %j)", async (args, env) => {
    await runCli(["claim", PROJECT_ID, "--email", EMAIL, ...args], env as Record<string, string>);
    expect(calls).toHaveLength(1);
    expect(JSON.parse(calls[0]!.body).telemetry).toBe(false);
  });

  it.each(["<email>", "<anna@mail.example.dev>", "you@example.com", "ANNA@EXAMPLE.ORG", " a@example.net ", DIRECT])(
    "sends nothing for a placeholder or a connection string: %j",
    async (email) => {
      const result = await runCli(["claim", PROJECT_ID, "--email", email, "--json"]);
      expect(JSON.parse(result.stdout)).toEqual(contract.keepError("invalid_email"));
      expect(result.exitCode).toBe(1);
      expect(serviceCalls()).toEqual([]);
      expect(claimEvent()).toMatchObject({ result: "invalid_email", "has-email-flag": true });
      for (const text of [JSON.stringify(events()), result.stdout, result.stderr]) {
        expect(text).not.toContain(email.trim());
      }
    }
  );

  it.each(["", " "])("takes no blank address, also when no file has a connection string (%j)", async (email) => {
    fs.rmSync(path.join(workDir, ".env"));
    const result = await runCli(["claim", PROJECT_ID, "--email", email, "--json"]);
    expect(JSON.parse(result.stdout)).toEqual(contract.keepError("invalid_email"));
    expect(result.exitCode).toBe(1);
    expect(serviceCalls()).toEqual([]);
    expect(claimEvent()?.result).toBe("invalid_email");
  });

  it("takes an address that only looks like one", async () => {
    await runCli(["claim", PROJECT_ID, "--email", "anna@example.community"]);
    expect(serviceCalls()).toHaveLength(1);
  });

  it.each([
    [[], ".env, .env.local and"],
    // A variable of the shell that isn't set.
    [["--env", ""], ".env, .env.local and"],
    [["--env", " "], ".env, .env.local and"],
    [["--env", "web.env"], "web.env and"],
  ])("sends nothing without a connection string (%j)", async (args, files) => {
    for (const name of [".env", "web.env"]) {
      writeEnv(`DATABASE_URL=${databaseUrl(PASSWORD, "localhost")}`, name);
    }
    const result = await runCli(["claim", PROJECT_ID, "--email", EMAIL, "--json", ...args]);
    expect(JSON.parse(result.stdout)).toEqual({
      success: false,
      error: "no_connection_string_found",
      message: `No connection string of a Prisma Postgres database was found. The command looks for DATABASE_URL, DATABASE_URL_POOLED, DIRECT_URL and POSTGRES_URL in ${files} the environment.`,
      retryable: false,
      hint: "Run this in the project's folder, or name the file with --env. Never pass the connection string itself. If you can't, give the user the claim link. If it has ended, the button in the newest email from Prisma still works.",
      claimUrl: claimUrl(),
    });
    expect(result.exitCode).toBe(1);
    expect(serviceCalls()).toEqual([]);
    expect(claimEvent()?.result).toBe("no_connection_string_found");
  });

  it.each([
    ["web/.env", {}],
    // Another database, which would only get "doesn't belong to this project".
    ["web/.env", { DATABASE_URL: databaseUrl("another database") }],
    ["folder", { DATABASE_URL: databaseUrl("another database") }],
  ])("sends nothing when the named file can't be read (%s, %j)", async (name, env) => {
    fs.mkdirSync(path.join(workDir, "folder"));
    const result = await runCli(["claim", PROJECT_ID, "--email", EMAIL, "--json", "--env", name], env);
    expect(JSON.parse(result.stdout)).toMatchObject({
      error: "no_connection_string_found",
      message: `The file ${name} was not found, or it can't be read.`,
      claimUrl: claimUrl(),
    });
    expect(result.exitCode).toBe(1);
    expect(serviceCalls()).toEqual([]);
    expect(claimEvent()?.result).toBe("no_connection_string_found");
  });
});

describe("create-db claim --code", () => {
  const CONSOLE = "https://console.prisma.io/cmworkspace1/cmexample0001/cmdatabase1";

  beforeEach(() => {
    writeEnv(`DATABASE_URL="${DIRECT}"\n`);
    keepAnswer = { body: KEPT };
  });

  it.each([CODE, "012 345", "012-345", " 0 1 2 3 4 5 "])(
    "sends the six digits of %j, with a leading zero",
    async (code) => {
      const result = await runCli(["claim", PROJECT_ID, "--code", code, "--json"]);
      expect(serviceCalls().map(({ method, path }) => `${method} ${path}`)).toEqual([
        "POST /keep/confirm",
      ]);
      expect(JSON.parse(serviceCalls()[0]!.body)).toEqual({
        projectId: PROJECT_ID,
        proofs: [PROOF],
        code: CODE,
        agent: "other",
        cliVersion: PACKAGE_VERSION,
        telemetry: true,
      });
      expect(result.exitCode).toBe(0);
    }
  );

  it.each(["12345", "1234567", "abcdef", "<code>", "१२३४५६", ""])(
    "sends nothing for %j",
    async (code) => {
      const result = await runCli(["claim", PROJECT_ID, `--code=${code}`, "--json"]);
      expect(JSON.parse(result.stdout)).toEqual(contract.keepError("invalid_code"));
      expect(result.exitCode).toBe(1);
      expect(serviceCalls()).toEqual([]);
      expect(claimEvent()).toMatchObject({ result: "invalid_code", "has-code-flag": true });
    }
  );

  it("says where the database is now", async () => {
    const userMessage = `The database is in your Prisma account now, and it no longer has a deletion date. Open it here: ${CONSOLE} . Sign in with the same email address. If you use GitHub, it must be your main address there. No password yet? Choose "Forgot password".`;
    const nextStep = "Show the user the message with the link. The connection string stays the same.";

    const json = await runCli(["claim", PROJECT_ID, "--code", CODE, "--json"]);
    expect(JSON.parse(json.stdout)).toEqual({ ...KEPT, userMessage, nextStep });
    expect(json.stderr).toBe("");
    expect(claimEvent()).toMatchObject({
      "claim-state": "unknown",
      "has-email-flag": false,
      "has-code-flag": true,
      result: "kept",
    });

    const plain = await runCli(["claim", PROJECT_ID, "--code", CODE]);
    expect(plain.stdout).toBe(`${userMessage}\n\n${nextStep}`);

    const person = await runCli(["claim", PROJECT_ID, "--code", CODE], terminalEnv());
    expect(person.stdout.split("\n")).toEqual([
      `The database is in your Prisma account now: ${CONSOLE}`,
      'Sign in with the same email address. No password yet? Choose "Forgot password".',
    ]);
  });

  it.each([
    { workspaceId: undefined },
    { databaseId: "../../evil" },
    { workspaceId: "wksp_a/b" },
    { databaseId: 7 },
  ])("links to the Console's start page without good IDs (%j)", async (ids) => {
    keepAnswer = { body: { ...KEPT, ...ids } };
    const { stdout } = await runCli(["claim", PROJECT_ID, "--code", CODE, "--json"]);
    const { userMessage, ...answer } = JSON.parse(stdout);
    expect(userMessage).toContain("Open it here: https://console.prisma.io/ . Sign in");
    expect(answer.state).toBe("kept");
    expect(JSON.stringify(answer)).not.toMatch(/evil|a\/b|7/);
  });
});

describe("when the service says no", () => {
  const ask = (args: string[] = [], env?: Record<string, string>) =>
    runCli(["claim", PROJECT_ID, "--code", CODE, ...args], env);

  beforeEach(() => writeEnv(`DATABASE_URL="${DIRECT}"\n`));

  const CODES: contract.KeepErrorCode[] = [
    "invalid_request",
    "invalid_email",
    "invalid_code",
    "proof_failed",
    "not_available",
    "wrong_code",
    "code_expired",
    "database_gone",
    "account_unavailable",
    "workspace_limit",
    "rate_limited",
    "service_unreachable",
  ];

  it.each(CODES)("prints %s as it is, with the claim link when its hint names it", async (code) => {
    const error = contract.keepError(code, {
      projectId: PROJECT_ID,
      ...(code === "wrong_code" ? { attemptsLeft: 4 } : {}),
      ...(code === "workspace_limit" ? { retryAfterSeconds: 3600 } : {}),
    });
    keepAnswer = { status: contract.errorStatus(error), body: error };
    const namesLink = error.hint.includes("claim link");

    const json = await ask(["--json"]);
    expect(JSON.parse(json.stdout)).toEqual({
      ...error,
      ...(namesLink ? { claimUrl: claimUrl() } : {}),
    });
    const lines = [
      error.message,
      error.hint,
      ...(namesLink ? [`Claim URL: ${claimUrl()}`] : []),
    ];
    expect(json.stderr.split("\n")).toEqual(lines);
    expect(json.exitCode).toBe(1);
    expect(claimEvent()?.result).toBe(code);
    // Never repeated by itself.
    expect(serviceCalls()).toHaveLength(1);

    const plain = await ask();
    expect(plain.stdout).toBe("");
    expect(plain.stderr.split("\n")).toEqual(lines);
    expect(plain.exitCode).toBe(1);
  });

  /** Other databases in .env and .env.local, and then the one of the project. */
  const writeOthers = (count: number) => {
    const others = Array.from({ length: count }, (_, i) => databaseUrl(`other ${i}`));
    const lines = (urls: string[]) =>
      urls.map((url, i) => `${["DATABASE_URL", "DATABASE_URL_POOLED", "DIRECT_URL", "POSTGRES_URL"][i]}="${url}"`);
    writeEnv(lines(others.slice(0, 4)).join("\n"));
    writeEnv(lines([...others.slice(4), DIRECT]).join("\n"), ".env.local");
  };

  it.each([
    ["--email", EMAIL],
    ["--code", CODE],
  ])("says so when it didn't try every database in the files (%s)", async (flag, value) => {
    writeOthers(5);
    keepAnswer = { status: 403, body: contract.keepError("proof_failed") };
    const args = ["claim", PROJECT_ID, flag, value, "--json"];
    const { stdout, stderr, exitCode } = await runCli(args);
    const message =
      "The command looked in .env, .env.local and the environment, and found more than 5 different database passwords. It tried the first 5, and none of them belongs to this project.";
    const hint =
      "Check the project ID, and name the file with this database's connection string with --env. If you can't, give the user the claim link. If it has ended, the button in the newest email from Prisma still works.";
    expect(JSON.parse(stdout)).toEqual({
      success: false,
      error: "proof_failed",
      message,
      retryable: false,
      hint,
      claimUrl: claimUrl(),
    });
    expect(stderr).toBe(`${message}\n${hint}\nClaim URL: ${claimUrl()}`);
    expect(exitCode).toBe(1);
    expect(claimEvent()?.result).toBe("proof_failed");

    // What the hint says to do, sends the right one.
    await runCli([...args, "--env", ".env.local"]);
    const sent = serviceCalls().map(({ body }) => JSON.parse(body).proofs as string[]);
    expect(sent.map((proofs) => [proofs.length, proofs.includes(PROOF)])).toEqual([
      [5, false],
      [2, true],
    ]);
  });

  it.each<[contract.KeepErrorCode, number]>([
    ["proof_failed", 4],
    ["code_expired", 5],
  ])("prints %s as it is with %i more databases in the files", async (code, others) => {
    writeOthers(others);
    const error = contract.keepError(code);
    keepAnswer = { status: contract.errorStatus(error), body: error };
    const { message, hint } = JSON.parse((await ask(["--json"])).stdout);
    expect({ message, hint }).toEqual({ message: error.message, hint: error.hint });
    expect(JSON.parse(serviceCalls()[0]!.body).proofs).toHaveLength(5);
  });

  it("passes on an error it doesn't know, and only the fields it does", async () => {
    keepAnswer = {
      status: 418,
      body: {
        success: false,
        error: "something_new",
        message: "Something new.",
        retryable: "yes",
        hint: 7,
        retryAfterSeconds: "60",
        attemptsLeft: 2,
        email: EMAIL,
        details: {},
      },
    };
    const { stdout, stderr, exitCode } = await ask(["--json"]);
    expect(JSON.parse(stdout)).toEqual({
      success: false,
      error: "something_new",
      message: "Something new.",
      retryable: false,
      attemptsLeft: 2,
    });
    expect(stderr).toBe("Something new.");
    expect(exitCode).toBe(1);
    expect(claimEvent()?.result).toBe("something_new");
  });

  const html = { "Content-Type": "text/html" };
  it.each<[string, Answer, "not_available" | "service_unreachable"]>([
    ["an older service", { status: 404, body: { error: "not found" } }, "not_available"],
    ["an even older one", { status: 405, body: "Method Not Allowed" }, "not_available"],
    ["a page instead of JSON", { status: 200, body: "<html></html>", headers: html }, "not_available"],
    ["a success of another kind", { status: 200, body: { success: true } }, "not_available"],
    ["the answer of the other call", { status: 200, body: CODE_SENT }, "not_available"],
    ["an error with a name that could be anything", { status: 400, body: { success: false, error: EMAIL, message: "No." } }, "not_available"],
    ["a page from a broken gateway", { status: 502, body: "<html></html>", headers: html }, "service_unreachable"],
    ["a limit in front of the service", { status: 429, body: "error code: 1015" }, "service_unreachable"],
    ["a broken service", { status: 500, body: { error: "Internal error" } }, "service_unreachable"],
    // The database may have moved already.
    ["an answer that breaks off", { status: 200, body: KEPT, cut: true }, "service_unreachable"],
  ])("makes %s an error it knows", async (_, answer, error) => {
    keepAnswer = answer;
    const { stdout, exitCode } = await ask(["--json"]);
    expect(JSON.parse(stdout)).toEqual({ ...contract.keepError(error), claimUrl: claimUrl() });
    expect(exitCode).toBe(1);
    expect(claimEvent()?.result).toBe(error);
  });

  it("follows no redirect", async () => {
    keepAnswer = { status: 307, headers: { Location: `${serviceUrl}/elsewhere` } };
    const { stdout } = await ask(["--json"]);
    expect(JSON.parse(stdout).error).toBe("not_available");
    expect(serviceCalls().map((call) => call.path)).toEqual(["/keep/confirm"]);
  });

  it("says that nobody answered when there is no connection", async () => {
    const { stdout, exitCode } = await ask(["--json"], {
      CREATE_DB_WORKER_URL: "http://127.0.0.1:9",
    });
    expect(JSON.parse(stdout)).toEqual({
      ...contract.keepError("service_unreachable"),
      claimUrl: claimUrl(),
    });
    expect(exitCode).toBe(1);
  });

  it("waits 20 seconds for the email and 40 for the move, and then says that nobody answered", async () => {
    const waits: number[] = [];
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      waits.push(ms);
      return timeout(10);
    });
    vi.spyOn(globalThis, "fetch").mockImplementation(
      (_, init) =>
        new Promise((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        })
    );
    const call = { projectId: PROJECT_ID, proofs: [PROOF] };
    const unreachable = keepError("service_unreachable");
    expect(await requestCode(serviceUrl, { ...call, email: EMAIL })).toEqual(unreachable);
    expect(await confirmCode(serviceUrl, { ...call, code: CODE })).toEqual(unreachable);
    expect(waits).toEqual([20_000, 40_000]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("has the service's own words for what it finds itself", () => {
    for (const code of ["invalid_email", "invalid_code", "not_available", "service_unreachable"] as const) {
      expect(keepError(code)).toEqual(contract.keepError(code));
    }
  });
});

describe("flags that don't go together", () => {
  const BOTH = "Use --email first, and then --code with the code from the email, not both at once.";
  const OPEN = "--open does not work with --email or --code.";
  const ENV = "--env only works with --email or --code.";
  const FILE = "--env takes the name of a file, not a URL.";

  it.each([
    [["--email", EMAIL, "--code", CODE], BOTH],
    [["--email", EMAIL, "--open"], OPEN],
    [["--code", CODE, "--open"], OPEN],
    [["--env", ".env"], ENV],
    [["--env", ".env", "--open"], ENV],
    [["--email", EMAIL, "--env", DIRECT], FILE],
    [["--code", CODE, `--env=${POOLED}`], FILE],
    [["--email", EMAIL, "--env", "mysql://user:secret@example.test/db"], FILE],
  ])("%j", async (args, message) => {
    writeEnv(`DATABASE_URL="${DIRECT}"\n`);
    const hint =
      message === ENV
        ? "To get the claim link, leave out --env."
        : "Run create-db claim --help to see the flags.";
    const json = await runCli(["claim", PROJECT_ID, ...args, "--json"]);
    expect(JSON.parse(json.stdout)).toEqual({
      success: false,
      error: "invalid_flag",
      message,
      retryable: false,
      hint,
    });
    expect(json.exitCode).toBe(1);

    const terminal = await runCli(["claim", PROJECT_ID, ...args], terminalEnv());
    expect(terminal.stdout).toBe("");
    expect(terminal.stderr).toBe(`${message}\n${hint}`);
    expect(terminal.exitCode).toBe(1);
    expect(calls).toEqual([]);
    expect(browserOpened()).toBe(false);
  });

  it.each(["", " "])("a blank --env of a plain claim counts as not given (%j)", async (env) => {
    const { stdout, exitCode } = await runCli(["claim", PROJECT_ID, "--json", "--env", env]);
    expect(JSON.parse(stdout)).toMatchObject({ success: true, claimUrl: claimUrl() });
    expect(exitCode).toBe(0);
    expect(serviceCalls().map(({ path }) => path)).toEqual(["/api/status"]);
  });

  it("nobody is asked for them at a terminal, where a missing project ID is", async () => {
    writeEnv(`DATABASE_URL="${DIRECT}"\n`);
    const { stdout, exitCode } = await runCli(["claim"], terminalEnv(), `${PROJECT_ID}\n\n\n\n`);
    expect(stdout.match(/\[projectId\]|--[\w-]+/g)).toEqual([
      "[projectId]",
      "--open",
      "--json",
      "--telemetry",
    ]);
    expect(stdout).toContain(`Claim URL: ${claimUrl()}`);
    expect(exitCode).toBe(0);
    expect(serviceCalls().map((call) => call.path)).toEqual(["/api/status"]);
  });

  it.each([
    ["an agent", () => ({ ...terminalEnv(), OPENCODE_RUN_ID: "1", OPENCODE_PROCESS_ROLE: "worker" })],
    ["input from a file", () => terminalEnv({ stdin: false })],
  ])("nobody is asked for anything with %s", async (_, env) => {
    const { stdout, stderr, exitCode } = await runCli(["claim"], env(), `${PROJECT_ID}\n\n\n\n`);
    expect(stdout).toBe("");
    expect(stderr).toContain("missing required argument 'projectId'");
    expect(exitCode).toBe(1);
  });

  it.each([
    [["--email"], "--email needs a value"],
    [["--code"], "--code needs a value"],
    // The way the email shows it.
    [["--code", "012", "345"], "too many arguments for 'claim'"],
    [["--mail", EMAIL], "unknown option '--mail'"],
  ])("%j: the hint names the help of claim", async (args, message) => {
    const { stdout, exitCode } = await runCli(["claim", PROJECT_ID, ...args, "--json"]);
    expect(JSON.parse(stdout)).toEqual({
      success: false,
      error: "invalid_flag",
      message: expect.stringContaining(message),
      retryable: false,
      hint: "Run create-db claim --help to see the flags.",
    });
    expect(exitCode).toBe(1);
    expect(calls).toEqual([]);
  });

  it("no help and no suggestion names them, as long as the service has them switched off", async () => {
    const claimHelp = (await runCli(["claim", "--help"])).stdout;
    expect(claimHelp).toContain("--open");
    expect(claimHelp).not.toContain("--env");
    const texts = [claimHelp];
    for (const args of [["--help"], ["create", "--help"]]) texts.push((await runCli(args)).stdout);
    const mistyped = await runCli(["claim", PROJECT_ID, "--mail", EMAIL]);
    expect(mistyped.stderr).toContain("unknown option '--mail'");
    texts.push(mistyped.stderr);
    for (const text of texts) expect(text).not.toMatch(/--email|--code|needsUserDecision/);
  });

  it("an invalid project ID comes before the address", async () => {
    const { stdout, exitCode } = await runCli(["claim", "no/id", "--email", "<email>", "--json"]);
    expect(JSON.parse(stdout).error).toBe("invalid_project_id");
    expect(exitCode).toBe(1);
    expect(calls).toEqual([]);
  });
});

describe("a whole run", () => {
  it("sends the address, the code and the connection string nowhere else", async () => {
    offer = "email";
    const create = await runCli(["--env", ".env", "--json"], AGENT);
    const file = readEnv();
    keepAnswer = { status: 202, body: CODE_SENT };
    const request = await runCli(["claim", PROJECT_ID, "--email", EMAIL, "--json"], AGENT);
    keepAnswer = { status: 422, body: contract.keepError("wrong_code", { attemptsLeft: 4 }) };
    const wrong = await runCli(["claim", PROJECT_ID, "--code", "999999", "--json"], AGENT);
    keepAnswer = { body: KEPT };
    const confirm = await runCli(["claim", PROJECT_ID, "--code", CODE], AGENT);
    statusAnswer = { body: { state: "claimed_or_deleted", outcome: "claimed" } };
    const status = await runCli(["status"], AGENT);

    const places = {
      ...Object.fromEntries(calls.map((call, i) => [`${i} ${call.path}`, call.body])),
      "create stdout": create.stdout,
      "create stderr": create.stderr,
      ".env": file,
      "request stdout": request.stdout,
      "request stderr": request.stderr,
      "wrong stdout": wrong.stdout,
      "wrong stderr": wrong.stderr,
      "confirm stdout": confirm.stdout,
      "confirm stderr": confirm.stderr,
      "status stdout": status.stdout,
      "status stderr": status.stderr,
    };
    const where = (...texts: string[]) =>
      Object.entries(places)
        .filter(([, text]) => texts.some((part) => text.includes(part)))
        .map(([place]) => place.replace(/^\d+ /, ""));

    expect(where(EMAIL, EMAIL.toLowerCase(), "Anna.Lee")).toEqual([
      "/keep/request",
      "request stdout",
    ]);
    expect(where(CODE, "999999")).toEqual(["/keep/confirm", "/keep/confirm"]);
    expect(where(PASSWORD, encodeURIComponent(PASSWORD), "db.prisma.io:5432")).toEqual([
      "create stdout",
      ".env",
    ]);
    expect(where(PROOF)).toEqual(["/keep/request", "/keep/confirm", "/keep/confirm"]);
    expect(events().map(({ properties }) => properties.result).filter(Boolean)).toEqual([
      "code_sent",
      "wrong_code",
      "kept",
    ]);
  });
});

describe("status and claim of a database that lives longer than its claim link", () => {
  const NOW = "Wed, 30 Dec 2026 08:00:00 GMT";
  const kept = (more: object = {}): Answer => ({
    body: {
      state: "unclaimed",
      deletionDate: "2027-01-28T12:00:00Z",
      claimLinkEndsAt: "2027-01-01T12:00:00Z",
      ...more,
    },
    headers: { Date: NOW },
  });
  const DELETED = "Deleted at: 2027-01-28T12:00:00Z (in 29 days) unless claimed";
  const WORKS =
    "This link works until 2027-01-01T12:00:00Z. After that, use the button in Prisma's email, or run claim with --email again.";
  const ENDED =
    "The claim link has ended. Use the button in Prisma's newest email, or run claim with --email again for a new one.";
  const COMMANDS = [["status", PROJECT_ID], ["claim", PROJECT_ID], ["status"]];

  beforeEach(() => writeEnv(`CLAIM_URL="${claimUrl()}"\nDATABASE_EXPIRES_AT="${LINK_ENDED}"\n`));

  it.each(COMMANDS)("say until when the link works (%s %s)", async (...args) => {
    statusAnswer = kept();
    const plain = await runCli(args.filter(Boolean));
    expect(plain.stdout.split("\n").slice(-2)).toEqual([DELETED, WORKS]);
    expect(plain.stdout).toContain(`${args[0] === "claim" ? "Claim URL" : "Claim it for free, no card"}: http`);

    const json = JSON.parse((await runCli([...args.filter(Boolean), "--json"])).stdout);
    expect(json).toMatchObject({
      state: "unclaimed",
      deletionDate: "2027-01-28T12:00:00Z",
      claimLinkEndsAt: "2027-01-01T12:00:00Z",
    });
    expect(json).not.toHaveProperty("claimLinkEnded");
    expect(json).not.toHaveProperty("nextStep");
    if (args.length === 1) expect(json.remainingSeconds).toBe((29 * 24 + 4) * 3600);
  });

  it.each(COMMANDS)("say that the link has ended (%s %s)", async (...args) => {
    statusAnswer = kept({ claimLinkEndsAt: LINK_ENDED, claimLinkEnded: true });
    const plain = await runCli(args.filter(Boolean));
    expect(plain.stdout.split("\n").slice(-2)).toEqual([DELETED, ENDED]);
    expect(plain.stdout).not.toContain("http");
    const json = JSON.parse((await runCli([...args.filter(Boolean), "--json"])).stdout);
    expect(json).toMatchObject({
      claimUrl: expect.stringContaining(`/claim?projectID=${PROJECT_ID}`),
      claimLinkEndsAt: LINK_ENDED,
      claimLinkEnded: true,
      nextStep: ENDED,
    });
  });

  it("count as a reminder only while the link works", async () => {
    const reminders = () =>
      events().filter((event) => event.eventName === "create_db:claim_reminder_shown");
    statusAnswer = kept();
    await runCli(["status"]);
    expect(reminders()).toHaveLength(1);

    statusAnswer = kept({ claimLinkEndsAt: LINK_ENDED, claimLinkEnded: true });
    expect((await runCli(["status"])).exitCode).toBe(0);
    expect((await runCli(["status", "--json"])).exitCode).toBe(0);
    expect(reminders()).toHaveLength(1);
  });

  it("open the page only while the link works", async () => {
    const env = terminalEnv();
    statusAnswer = kept({ claimLinkEndsAt: LINK_ENDED, claimLinkEnded: true });
    const ended = await runCli(["claim", PROJECT_ID, "--open"], env);
    expect(ended.stdout).toContain(ENDED);
    expect(ended.stdout).not.toContain("Opened");
    expect(browserOpened()).toBe(false);
    const json = JSON.parse((await runCli(["claim", PROJECT_ID, "--open", "--json"], env)).stdout);
    expect(json).toMatchObject({ opened: false, claimLinkEnded: true });
    expect(claimEvent()).toMatchObject({ "has-open-flag": true, opened: false });
    expect(claimEvent()).not.toHaveProperty("result");

    statusAnswer = kept();
    expect((await runCli(["claim", PROJECT_ID, "--open"], env)).stdout).toContain("Opened");
    expect(browserOpened()).toBe(true);
  });

  it.each([undefined, "soon", 1798804800])("leave out an end that is no time (%j)", async (claimLinkEndsAt) => {
    // A date this far away then looks like a wrong clock, as before.
    const deleted = "Deleted at: 2027-01-28T12:00:00Z unless claimed";
    const keys = ["success", "projectId", "state", "claimUrl", "deletionDate"];
    statusAnswer = kept({ claimLinkEndsAt });
    const plain = await runCli(["status", PROJECT_ID]);
    expect(plain.stdout.split("\n").at(-1)).toBe(deleted);
    const json = JSON.parse((await runCli(["status", PROJECT_ID, "--json"])).stdout);
    expect(Object.keys(json)).toEqual(keys);

    // That the link has ended is still good to know, and why the date is far away.
    statusAnswer = kept({ claimLinkEndsAt, claimLinkEnded: true });
    const ended = await runCli(["status", PROJECT_ID]);
    expect(ended.stdout.split("\n").slice(-2)).toEqual([DELETED, ENDED]);
    const endedJson = JSON.parse((await runCli(["status", PROJECT_ID, "--json"])).stdout);
    expect(Object.keys(endedJson)).toEqual([...keys, "claimLinkEnded", "nextStep"]);
  });

  it.each([false, "true", 1])("take only true for a link that has ended (%j)", async (claimLinkEnded) => {
    statusAnswer = kept({ claimLinkEnded });
    const plain = await runCli(["status", PROJECT_ID]);
    expect(plain.stdout.split("\n").at(-1)).toBe(WORKS);
    const json = JSON.parse((await runCli(["status", PROJECT_ID, "--json"])).stdout);
    expect(json).not.toHaveProperty("claimLinkEnded");
  });

  it("say nothing about it once the database is claimed", async () => {
    const link = { claimLinkEndsAt: LINK_ENDED, claimLinkEnded: true };
    statusAnswer = kept({ state: "claimed_or_deleted", outcome: "claimed", ...link });
    const json = JSON.parse((await runCli(["status", PROJECT_ID, "--json"])).stdout);
    expect(json).toEqual({
      success: true,
      projectId: PROJECT_ID,
      state: "claimed_or_deleted",
      outcome: "claimed",
    });
  });
});

describe("status without an ID, when the service has no date", () => {
  const note = (date: string) =>
    `The deletion time could not be checked. In .env it is ${date}, but it is later if somebody asked to keep the database by email. Run this again in a minute.`;
  const status = async () => ({
    lines: (await runCli(["status"])).stdout.split("\n"),
    json: JSON.parse((await runCli(["status", "--json"])).stdout),
    stderr: (await runCli(["status", "--json"])).stderr,
  });

  beforeEach(() => {
    statusAnswer = { body: { state: "unclaimed" } };
  });

  it.each([LINK_WORKS, LINK_ENDED])("doesn't give a date that may have moved: %s", async (date) => {
    offer = "email";
    await runCli(["--env", ".env"], AGENT);
    writeEnv(readEnv().replace(DELETION_DATE, date));

    const { lines, json, stderr } = await status();
    expect(lines).toEqual([
      `${PROJECT_ID} is unclaimed.`,
      expect.stringMatching(/^Claim it for free, no card: http/),
      note(date),
    ]);
    expect(json).toEqual({
      success: true,
      projectId: PROJECT_ID,
      state: "unclaimed",
      claimUrl: expect.stringContaining("utm_content=reminder"),
      warnings: [{ code: "deletion_date_unknown", message: note(date) }],
    });
    expect(stderr).toBe(`Warning: ${note(date)}`);
  });

  it.each([
    { claimLinkEndsAt: LINK_WORKS },
    { claimLinkEndsAt: LINK_ENDED, claimLinkEnded: true },
    { claimLinkEnded: true },
  ])("doesn't give one that has moved: the claim link has an end of its own (%j)", async (link) => {
    writeEnv(`CLAIM_URL="${claimUrl()}"\nDATABASE_EXPIRES_AT="${LINK_ENDED}"\n`);
    statusAnswer = { body: { state: "unclaimed", ...link } };
    const { lines, json } = await status();
    expect(lines).toEqual([
      `${PROJECT_ID} is unclaimed.`,
      ...(link.claimLinkEnded ? [] : [expect.stringMatching(/^Claim it for free, no card: http/)]),
      note(LINK_ENDED),
      expect.stringMatching(link.claimLinkEnded ? /^The claim link has ended\./ : /^This link works until /),
    ]);
    expect(json).toMatchObject(link);
    expect(json).not.toHaveProperty("deletionDate");
    expect(json).not.toHaveProperty("remainingSeconds");
    expect(json.warnings).toEqual([{ code: "deletion_date_unknown", message: note(LINK_ENDED) }]);
  });

  it("reads the file only once, as a pipe has its text only once", async () => {
    writeEnv(
      `# ${DATE_CAN_CHANGE}\nCLAIM_URL="${claimUrl()}"\nDATABASE_EXPIRES_AT="${LINK_WORKS}"\n`,
      "file"
    );
    const command = `cat file | node "${CLI}" status --env /dev/stdin`;
    const { stdout } = await execa("sh", ["-c", command], runOptions());
    expect(stdout.split("\n").at(-1)).toBe(note(LINK_WORKS).replace(".env", "/dev/stdin"));
  });

  it("says both when the state is unknown too", async () => {
    writeEnv(`# ${DATE_CAN_CHANGE}\nCLAIM_URL="${claimUrl()}"\nDATABASE_EXPIRES_AT="${LINK_WORKS}"\n`);
    statusAnswer = undefined;
    const { lines, json, stderr } = await status();
    expect(lines).toEqual([
      expect.stringMatching(/^The live state of .+ could not be checked/),
      expect.stringMatching(/^Claim it for free/),
      note(LINK_WORKS),
    ]);
    expect(json.warnings.map(({ code }: { code: string }) => code)).toEqual([
      "status_check_failed",
      "deletion_date_unknown",
    ]);
    expect(json).not.toHaveProperty("deletionDate");
    expect(stderr.split("\n")).toHaveLength(2);
  });

  it("gives the one of the file when the database could never be kept by email", async () => {
    await runCli(["--env", ".env"], AGENT);
    const { lines, json, stderr } = await status();
    expect(lines.at(-1)).toMatch(new RegExp(`^Deleted at: ${DELETION_DATE}.* unless claimed$`));
    expect(json.deletionDate).toBe(DELETION_DATE);
    expect(json).not.toHaveProperty("warnings");
    expect(stderr).toBe("");
  });

  it.each([
    ["with a date from the service", { state: "unclaimed", deletionDate: DELETION_DATE }, LINK_WORKS],
    ["once it is claimed", { state: "claimed_or_deleted", outcome: "claimed" }, LINK_WORKS],
    ["without a date in the file", { state: "unclaimed" }, ""],
  ])("has nothing to add %s", async (_, body, date) => {
    writeEnv(`# ${DATE_CAN_CHANGE}\nCLAIM_URL="${claimUrl()}"\nDATABASE_EXPIRES_AT="${date}"\n`);
    statusAnswer = { body };
    const { lines, json, stderr } = await status();
    expect(lines.join("\n")).not.toContain("could not be checked");
    expect(json).not.toHaveProperty("warnings");
    expect(json.deletionDate).toBe((body as { deletionDate?: string }).deletionDate);
    expect(stderr).toBe("");
  });
});
