import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
} from "vitest";
import { execa } from "execa";
import { fileURLToPath } from "url";
import http from "http";
import type { AddressInfo } from "net";
import { stripVTControlCharacters } from "node:util";
import path from "path";
import fs from "fs";
import os from "os";

// Runs the built CLI against a local stand-in for the create service, so no
// real database is created. execa pipes stdin and stdout, so the CLI never
// has a terminal here: it must never ask to open the claim page.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, "../dist/cli.mjs");
const { version: PACKAGE_VERSION } = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, "../package.json"), "utf8")
);

const PROJECT_ID = "proj_local_test";
const CONNECTION_STRING =
  "postgresql://user:not-a-real-secret@db.example.test:5432/postgres";
const POOLED_CONNECTION_STRING =
  "postgresql://user:not-a-real-pooled-secret@pooled.db.example.test:5432/postgres";
const CLAIM_ORIGIN = "https://claim.example.test";
const GUIDANCE =
  "Optional Prisma skills: npx skills add prisma/skills | After claiming, deploy your app to Prisma Compute: https://www.prisma.io/docs/compute";
const PROMPT_TEXT = "Open the claim page";

type AnalyticsEvent = {
  eventName: string;
  properties: Record<string, unknown>;
};

let server: http.Server;
let serviceUrl: string;
let analytics: AnalyticsEvent[] = [];
let workDir: string;
let returnConnectionString = true;
let healthStatus = 200;
let createFails = false;
let createRequests = 0;
// What the create service sends as `deletionDate`; undefined is a service
// from before DR-9407, which sends none.
let serviceDeletionDate: unknown;
let regionsStatus = 200;
/** A path the stand-in never answers, or only with the headers. */
let silentPath: "/regions" | "/health" | "/health body" | undefined;
/** A path the stand-in answers by closing the connection without a response, or halfway. */
let droppedPath: "/regions" | "/create" | "/health body" | undefined;
/** How long the create service takes to answer. */
let createDelayMs = 0;
// What the create service sends as the pooled endpoint's connection string;
// undefined is a service that returns no pooled endpoint.
let servicePooledConnectionString: unknown;
// Runs when the create request arrives, before it is answered.
let onCreate: (() => void) | undefined;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const json = (status: number, data: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(data));
      };

      if (req.url === silentPath) return;
      if (silentPath === "/health body" && req.url === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        return void res.write("{");
      }
      if (droppedPath === "/health body" && req.url === "/health") {
        res.writeHead(200, { "Content-Length": 100 });
        return void res.write("{", () => req.socket.destroy());
      }
      if (req.url === "/health") return json(healthStatus, {});
      if (req.url === "/regions") {
        if (droppedPath === "/regions") return void req.socket.destroy();
        if (regionsStatus !== 200) return json(regionsStatus, { error: "unavailable" });
        return json(200, [
          {
            id: "us-east-1",
            name: "US East (N. Virginia)",
            status: "available",
          },
        ]);
      }
      if (req.url === "/analytics" && req.method === "POST") {
        analytics.push(JSON.parse(body));
        return json(202, { status: "queued" });
      }
      if (req.url === "/create" && req.method === "POST") {
        createRequests++;
        onCreate?.();
        if (droppedPath === "/create") return void req.socket.destroy();
        const answer = (status: number, data: unknown) =>
          setTimeout(() => json(status, data), createDelayMs);
        if (createFails) return answer(500, { error: { message: "Internal error", status: 500 } });
        return answer(201, {
          data: {
            id: PROJECT_ID,
            database: {
              name: "db",
              region: { id: "us-east-1" },
              connections: [
                {
                  endpoints: {
                    ...(returnConnectionString
                      ? { direct: { connectionString: CONNECTION_STRING } }
                      : {}),
                    ...(servicePooledConnectionString === undefined
                      ? {}
                      : { pooled: { connectionString: servicePooledConnectionString } }),
                  },
                },
              ],
            },
          },
          ...(serviceDeletionDate === undefined ? {} : { deletionDate: serviceDeletionDate }),
        });
      }
      json(404, { error: "not found" });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  serviceUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  analytics = [];
  returnConnectionString = true;
  healthStatus = 200;
  createFails = false;
  createRequests = 0;
  serviceDeletionDate = undefined;
  regionsStatus = 200;
  silentPath = undefined;
  droppedPath = undefined;
  createDelayMs = 0;
  servicePooledConnectionString = undefined;
  onCreate = undefined;
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), "create-db-local-"));
});

afterEach(() => {
  fs.rmSync(workDir, { recursive: true, force: true });
});

/**
 * Run the CLI with a clean environment: no CI variables unless the test
 * passes them, and the create service pointed at the local stand-in.
 */
const runCli = (args: string[], env: Record<string, string> = {}) =>
  execa("node", [CLI_PATH, ...args], {
    cwd: workDir,
    extendEnv: false,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: workDir,
      CREATE_DB_WORKER_URL: serviceUrl,
      CLAIM_DB_WORKER_URL: CLAIM_ORIGIN,
      // The stand-in's connection strings name no real host: skip the wait
      // for the database. wait.test.ts covers the wait.
      CREATE_DB_WAIT_MS: "0",
      ...env,
    },
    reject: false,
    timeout: 15000,
  });

/** An env path that can be written when the command starts, and not once the database exists. */
function envPathLostDuringCreate() {
  const folder = path.join(workDir, "gone");
  fs.mkdirSync(folder);
  onCreate = () => fs.rmSync(folder, { recursive: true, force: true });
  return "gone/.env";
}

const createdEvent = () =>
  analytics.find((event) => event.eventName === "create_db:database_created");

function terminalEnv() {
  const shim = path.join(workDir, "terminal.cjs");
  fs.writeFileSync(shim, `
    process.stdin.isTTY = process.stdout.isTTY = true;
    process.stdout.getColorDepth = require("node:tty").WriteStream.prototype.getColorDepth;
  `);
  return { NODE_OPTIONS: `--require="${shim}"` };
}

/** A port nothing listens on. */
async function closedPortUrl() {
  const probe = http.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}

const HELPER_OUTPUT = "raw-helper-output";

type Helper = "copy" | "open";
type HelperCall = {
  kind: Helper;
  args: string[];
  input?: string;
  timeout?: number;
  killSignal?: string;
  stdio?: string | string[];
};

/**
 * Replace the clipboard and browser helpers inside the CLI process, so these
 * tests behave the same on every OS and never touch the real clipboard or
 * browser. Every call is recorded; `fail` names the helpers that fail.
 */
function helperEnv(fail: Helper[] = [], terminal = false) {
  const shim = path.join(workDir, "helpers.cjs");
  fs.writeFileSync(shim, `
    const fs = require("node:fs");
    require("node:child_process").spawnSync = (command, args, options = {}) => {
      const kind = options.input === undefined ? "open" : "copy";
      fs.appendFileSync(
        ${JSON.stringify(path.join(workDir, "helpers.log"))},
        JSON.stringify({
          kind, args, input: options.input, timeout: options.timeout,
          killSignal: options.killSignal, stdio: options.stdio,
        }) + "\\n"
      );
      if (!${JSON.stringify(fail)}.includes(kind)) return { status: 0, stderr: "" };
      return kind === "copy"
        ? { status: 1, stderr: ${JSON.stringify(HELPER_OUTPUT)} }
        : { status: null, error: new Error(${JSON.stringify(HELPER_OUTPUT)}) };
    };
    require("node:module").syncBuiltinESMExports();
  `);
  const options = terminal ? `${terminalEnv().NODE_OPTIONS} ` : "";
  return { NODE_OPTIONS: `${options}--require="${shim}"` };
}

function helperCalls(): HelperCall[] {
  const log = path.join(workDir, "helpers.log");
  if (!fs.existsSync(log)) return [];
  return fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
}

/**
 * Put real helper programs first on PATH, under every name the CLI tries on
 * Linux and macOS, to test what the CLI does while a helper is still running.
 * The clipboard helper saves what it was given to `clipboard.txt`.
 * @param copy - Shell lines the clipboard helper runs after reading its input
 * @param open - Shell lines the browser helper runs
 */
function helperPath({ copy = "", open = "" }) {
  const bin = path.join(workDir, "bin");
  fs.mkdirSync(bin);
  const clipboard = path.join(workDir, "clipboard.txt");
  const write = (name: string, body: string) =>
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  for (const name of ["wl-copy", "xclip", "xsel", "pbcopy"]) {
    write(name, `cat > "${clipboard}"\n${copy}`);
  }
  for (const name of ["xdg-open", "open"]) write(name, open);
  return { PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}` };
}

describe("service errors", () => {
  /** Hold the first stderr write past the point where the CLI exits. */
  function slowStderrShim() {
    const shim = path.join(workDir, "slow-stderr.cjs");
    fs.writeFileSync(shim, `
      const write = process.stderr.write;
      process.stderr.write = function (...args) {
        this.write = write;
        this.cork();
        setTimeout(() => this.uncork(), 60);
        return this.write(...args);
      };
    `);
    return shim;
  }

  it.each([false, true])(
    "flushes the offline message to a slow stderr pipe (terminal: %s)",
    async (terminal) => {
      healthStatus = 503;
      const options = terminal ? terminalEnv().NODE_OPTIONS : "";
      const result = await runCli(["--region", "us-east-1"], {
        NODE_OPTIONS: `${options} --require="${slowStderrShim()}"`,
      });
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("Cannot reach");
      expect(result.stderr).toContain("https://www.prisma-status.com/");
      expect(createRequests).toBe(0);
    }
  );

  const UNREACHABLE =
    "Cannot reach the Prisma Postgres API server.\n" +
    "Check the internet connection and https://www.prisma-status.com/, then retry.";
  const NO_ANSWER =
    "The create request was sent, but its result is not known. A database may have been created.\nRun the command again to get a new database. If the first one exists, it is deleted by itself, as nobody can claim it.";
  const REGIONS_FAILED =
    "Failed to fetch regions. Status: 503 Service Unavailable\nRetry in a few seconds.";
  const REGION_NOT_OFFERED =
    "Invalid region: eu-west-3. Available regions: us-east-1\n" +
    "Run create-db regions to list available regions, then pass one with --region.";
  const REGION = ["--region", "us-east-1"];

  type Failure =
    | "unreachable"
    | "regions dropped"
    | "regions 503"
    | "create dropped"
    | "region not offered";
  const failed = (failure: Failure, args: string[], stderr: string, terminal = false) => ({
    failure,
    args,
    stderr,
    terminal,
  });

  // Without --json, a failure is its message and hint on stderr and exit code
  // 1, in every mode: never the error object with its stack trace.
  it.each([
    failed("unreachable", [], UNREACHABLE),
    failed("unreachable", REGION, UNREACHABLE),
    failed("unreachable", ["--quiet", ...REGION], UNREACHABLE),
    failed("unreachable", ["--env", ".env", ...REGION], UNREACHABLE),
    failed("unreachable", ["--ttl", "1h", ...REGION], UNREACHABLE),
    failed("unreachable", ["--quiet", ...REGION], UNREACHABLE, true),
    failed("unreachable", ["--env", ".env", ...REGION], UNREACHABLE, true),
    failed("unreachable", ["regions"], UNREACHABLE),
    failed("unreachable", ["regions"], UNREACHABLE, true),
    failed("regions dropped", REGION, UNREACHABLE),
    failed("regions dropped", REGION, UNREACHABLE, true),
    failed("regions dropped", ["regions"], UNREACHABLE),
    failed("regions 503", REGION, REGIONS_FAILED),
    failed("regions 503", REGION, REGIONS_FAILED, true),
    failed("regions 503", ["regions"], REGIONS_FAILED),
    failed("create dropped", [], NO_ANSWER),
    failed("create dropped", REGION, NO_ANSWER),
    failed("create dropped", ["--quiet", ...REGION], NO_ANSWER),
    failed("create dropped", ["--env", ".env", ...REGION], NO_ANSWER),
    failed("create dropped", ["--ttl", "1h", ...REGION], NO_ANSWER),
    failed("create dropped", REGION, NO_ANSWER, true),
    failed("create dropped", ["--quiet", ...REGION], NO_ANSWER, true),
    failed("region not offered", ["--region", "eu-west-3"], REGION_NOT_OFFERED),
    failed("region not offered", ["--region", "eu-west-3"], REGION_NOT_OFFERED, true),
  ])(
    "prints the message without a stack trace ($failure, $args, terminal: $terminal)",
    async ({ failure, args, stderr, terminal }) => {
      if (failure === "regions dropped") droppedPath = "/regions";
      if (failure === "regions 503") regionsStatus = 503;
      if (failure === "create dropped") droppedPath = "/create";

      const result = await runCli(args, {
        ...(terminal ? terminalEnv() : {}),
        ...(failure === "unreachable" ? { CREATE_DB_WORKER_URL: await closedPortUrl() } : {}),
      });

      expect(stripVTControlCharacters(result.stderr)).toBe(stderr);
      expect(result.stderr).not.toMatch(/^\s+at /m);
      expect(result.exitCode).toBe(1);
      // Only create's terminal layout prints before the request: its heading.
      const heading =
        terminal && !args.some((arg) => ["regions", "--quiet", "--env"].includes(arg));
      if (!heading) expect(result.stdout).toBe("");
      expect(result.stdout).not.toContain(CONNECTION_STRING);
      expect(createRequests).toBe(failure === "create dropped" ? 1 : 0);
      expect(fs.existsSync(path.join(workDir, ".env"))).toBe(false);
    }
  );

  // fetch() refuses a URL with credentials and names it in its message.
  it.each([
    { args: ["regions"], user: "name" },
    { args: REGION, user: "name" },
    { args: ["--json", ...REGION], user: "name" },
    { args: ["regions"], user: "name@team" },
  ])(
    "leaves the credentials of the service URL out of the message ($args, user $user)",
    async ({ args, user }) => {
      const result = await runCli(args, {
        CREATE_DB_WORKER_URL: serviceUrl.replace("//", `//${user}:not-a-real-secret@`),
      });
      const output = result.stderr + result.stdout;
      expect(output).not.toContain("not-a-real-secret");
      expect(output).toContain(`${serviceUrl}/regions`);
      expect(output).not.toMatch(/^\s+at /m);
      expect(result.exitCode).toBe(1);
      expect(createRequests).toBe(0);
    }
  );

  describe("a service that accepts connections and never answers", () => {
    /** Makes the limit of 10 s, and no other one, short. */
    const shortLimit = () => {
      const shim = path.join(workDir, "limit.cjs");
      fs.writeFileSync(shim, `
        const timeout = AbortSignal.timeout;
        AbortSignal.timeout = (ms) => timeout.call(AbortSignal, ms === 10_000 ? 300 : ms);
      `);
      return { NODE_OPTIONS: `--require="${shim}"` };
    };

    it.each([
      ["/health", []],
      ["/health body", []],
      ["/regions", REGION],
      ["/regions", ["regions"]],
    ] as const)("ends as unreachable: %s, %j", async (silent, args) => {
      silentPath = silent;
      const plain = await runCli([...args], shortLimit());
      expect(plain.exitCode).toBe(1);
      expect(plain.stderr).toBe(UNREACHABLE);
      const json = await runCli([...args, "--json"], shortLimit());
      expect(json.exitCode).toBe(1);
      expect(JSON.parse(json.stdout)).toMatchObject({
        error: "service_unreachable",
        retryable: true,
      });
      expect(createRequests).toBe(0);
    });

    it("does not limit the create request", async () => {
      createDelayMs = 1000;
      const result = await runCli(["--json", ...REGION], shortLimit());
      expect(result.exitCode).toBe(0);
      expect(createRequests).toBe(1);
    });
  });

  // Not as a service without support for keys: that hint would say to leave the key out.
  it.each([[[]], [["--idempotency-key", "0b8e2f0c-51d4-4c1e-9d0b-6f1f3a5c7e21"]]])(
    "ends as unreachable when the health answer breaks off (%j)",
    async (key) => {
      droppedPath = "/health body";
      const plain = await runCli([...key, ...REGION]);
      expect(plain.exitCode).toBe(1);
      expect(plain.stderr).toBe(UNREACHABLE);
      const json = await runCli([...key, ...REGION, "--json"]);
      expect(JSON.parse(json.stdout)).toMatchObject({
        error: "service_unreachable",
        retryable: true,
      });
      expect(createRequests).toBe(0);
    }
  );

  it.each([false, true])("names the proxy setting of Node.js (terminal: %s)", async (terminal) => {
    const env = {
      ...(terminal ? terminalEnv() : {}),
      CREATE_DB_WORKER_URL: await closedPortUrl(),
      HTTPS_PROXY: "http://user:not-a-real-secret@127.0.0.1:9",
    };
    const result = await runCli([], env);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("NODE_USE_ENV_PROXY=1");
    expect(result.stderr).not.toContain("not-a-real-secret");
    const status = await runCli(["status", PROJECT_ID], {
      ...env,
      CLAIM_DB_WORKER_URL: env.CREATE_DB_WORKER_URL,
    });
    expect(status.stderr).toContain("NODE_USE_ENV_PROXY=1");
  });

  it("reads the proxy settings that Node.js started with, not the ones in .env", async () => {
    const proxy = "HTTPS_PROXY=http://127.0.0.1:9";
    const CREATE_DB_WORKER_URL = await closedPortUrl();
    fs.writeFileSync(path.join(workDir, ".env"), `${proxy}\n`);
    const inFile = await runCli([], { CREATE_DB_WORKER_URL });
    expect(inFile.exitCode).toBe(1);
    expect(inFile.stderr).toBe(UNREACHABLE);
    fs.writeFileSync(path.join(workDir, ".env"), "NODE_USE_ENV_PROXY=1\n");
    const switchInFile = await runCli([], {
      CREATE_DB_WORKER_URL,
      HTTPS_PROXY: "http://127.0.0.1:9",
    });
    expect(switchInFile.stderr).toContain("NODE_USE_ENV_PROXY=1");
  });

  it("flushes the message of a failed request to a slow stderr pipe", async () => {
    const result = await runCli(REGION, {
      CREATE_DB_WORKER_URL: await closedPortUrl(),
      NODE_OPTIONS: `--require="${slowStderrShim()}"`,
    });
    expect(result.stderr).toBe(UNREACHABLE);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
  });
});

describe("claim link handoff", () => {
  it.each([{ flags: [] }, { flags: ["--env", ".env.local"] }])(
    "returns the claim URL without prompting in a terminal (%j)",
    async ({ flags }) => {
      const result = await runCli([...flags, "--region", "us-east-1"], terminalEnv());
      expect(result.exitCode).toBe(0);
      const output = result.stdout + result.stderr;
      if (!flags.length) expect(output).toContain("Database created successfully!");
      expect(output).toContain(`${CLAIM_ORIGIN}/claim?projectID=${PROJECT_ID}`);
      expect(output).not.toContain(PROMPT_TEXT);
      if (flags.length === 0) {
        expect(output.split(GUIDANCE)).toHaveLength(2);
        expect(output.indexOf(GUIDANCE)).toBeGreaterThan(output.indexOf(CLAIM_ORIGIN));
      } else {
        expect(output).not.toContain("npx skills");
      }
    }
  );

  it.each([
    ["no CI", {}],
    ["CI=true", { CI: "true" }],
    ["GITHUB_ACTIONS=true", { GITHUB_ACTIONS: "true" }],
    ["forced color and links", { FORCE_COLOR: "1", FORCE_HYPERLINK: "1" }],
  ])("default output (%s)", async (_label, env) => {
    const result = await runCli(["--region", "us-east-1"], env);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.split("\n")).toHaveLength(3);
    expect(result.stdout).toContain(`Connection string: ${CONNECTION_STRING}`);
    expect(result.stdout).not.toMatch(/[\x1b┌│└◒◐◓◑]/);
    expect(result.stderr).toBe("");
    expect(result.stdout + result.stderr).toContain(
      `${CLAIM_ORIGIN}/claim?projectID=${PROJECT_ID}`
    );
    expect(result.stdout + result.stderr).not.toContain(PROMPT_TEXT);
  });

  it.each([
    "CI",
    "CLAUDECODE",
    "CURSOR_AGENT",
    "CODEX_CI",
    "CODEX_THREAD_ID",
    "CODEX_SESSION_ID",
    "CODEX_SANDBOX",
    "CODEX_SANDBOX_NETWORK_DISABLED",
  ])(
    "uses plain output even with a terminal when %s is set",
    async (key) => {
      const result = await runCli(["--region", "us-east-1"], {
        ...terminalEnv(),
        [key]: "1",
      });
      expect(result.exitCode).toBe(0);
      expect(result.stdout.split("\n")).toHaveLength(3);
      expect(result.stdout).not.toMatch(/[\x1b┌│└]/);
      expect(result.stdout).toContain("utm_content=default");
    }
  );

  it("keeps the terminal layout without colors or hyperlink escapes under NO_COLOR", async () => {
    const result = await runCli(["--region", "us-east-1"], {
      ...terminalEnv(),
      NO_COLOR: "1",
      FORCE_COLOR: "1",
      FORCE_HYPERLINK: "1",
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Claim Your Database");
    expect(result.stdout).not.toContain("\x1b");
  });

  it.each([["30m", "30 min"], ["1h", "1 h"], ["24h", "24 h"]])(
    "prints the requested %s lifetime with the UTC deadline",
    async (ttl, duration) => {
      const result = await runCli(["--region", "us-east-1", "--ttl", ttl]);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(`Z (in ${duration}) unless claimed`);
    }
  );

  it("keeps the claim link when no connection string was returned", async () => {
    returnConnectionString = false;
    const result = await runCli(["--region", "us-east-1"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Connection string: unavailable");
    expect(result.stdout).toContain(`${CLAIM_ORIGIN}/claim?projectID=${PROJECT_ID}`);
  });

  it.each([
    { flags: ["-i"], stdin: false },
    { flags: ["--interactive", "--env", ".env"], stdin: false },
    { flags: ["create", "-i", "--quiet"], stdin: false },
    { flags: ["-i"], stdin: true },
  ])("rejects %j before any request without a terminal", async ({ flags, stdin }) => {
    const shim = path.join(workDir, "offline.cjs");
    fs.writeFileSync(shim, `
      process.stdin.isTTY = ${stdin};
      global.fetch = () => process.exit(99);
    `);
    const result = await runCli(flags, { NODE_OPTIONS: `--require="${shim}"` });
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      "--interactive needs a terminal. Pass --region <id> instead (see `create-db regions`)"
    );
    expect(fs.existsSync(path.join(workDir, ".env"))).toBe(false);
  });

  it("--json", async () => {
    const result = await runCli(["--json", "--region", "us-east-1"]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).not.toContain(PROMPT_TEXT);
    const json = JSON.parse(result.stdout);
    expect(json.success).toBe(true);
    expect(json.agentGuidance).toBe(GUIDANCE);
    expect(json.nextStep.endsWith(json.claimUrl)).toBe(true);
    expect(json.finalStep.endsWith(json.claimUrl)).toBe(true);
  });

  it("--env", async () => {
    const result = await runCli([
      "--env",
      ".env.local",
      "--region",
      "us-east-1",
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(
      "Wrote DATABASE_URL, CLAIM_URL and DATABASE_EXPIRES_AT to .env.local"
    );
    expect(result.stdout + result.stderr).not.toContain(PROMPT_TEXT);
  });

  it("--env says when it replaced an existing DATABASE_URL", async () => {
    fs.writeFileSync(path.join(workDir, ".env"), 'DATABASE_URL="postgresql://old"\n');

    const result = await runCli(["--env", ".env", "--region", "us-east-1"]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(
      "Wrote DATABASE_URL, CLAIM_URL and DATABASE_EXPIRES_AT to .env (replaced the existing DATABASE_URL)"
    );
    const content = fs.readFileSync(path.join(workDir, ".env"), "utf8");
    expect(content.match(/^DATABASE_URL=/gm)).toHaveLength(1);
    expect(content).toContain(`DATABASE_URL="${CONNECTION_STRING}"`);
  });

  it("--json and --quiet say it on stderr, and --json lists the keys in envFile", async () => {
    const old = 'DATABASE_URL="postgresql://old-value"\nCLAIM_URL="https://old-value.test"\n';
    const note = "Replaced the existing DATABASE_URL and CLAIM_URL in .env.";
    const run = async (flag: string) => {
      fs.writeFileSync(path.join(workDir, ".env"), old);
      const result = await runCli([flag, "--env", ".env", "--region", "us-east-1"]);
      expect(result.exitCode).toBe(0);
      expect(result.stderr.split("\n").filter((line) => line === note)).toHaveLength(1);
      expect(result.stdout + result.stderr).not.toContain("old-value");
      return result;
    };

    expect((await run("--quiet")).stdout).toBe(CONNECTION_STRING);
    const json = await run("--json");
    expect(json.stderr).toBe(note);
    expect(JSON.parse(json.stdout).envFile).toEqual({
      path: ".env",
      written: ["DATABASE_URL", "CLAIM_URL", "DATABASE_EXPIRES_AT"],
      replaced: ["DATABASE_URL", "CLAIM_URL"],
    });
  });

  describe("--env over the claim link of another database", () => {
    const later = "2099-01-01T00:00:00Z";
    const oldFile = (id: string, expires: string) =>
      `DATABASE_URL="postgresql://old-value"\nCLAIM_URL="https://create-db.prisma.io/claim?projectID=${id}"\nDATABASE_EXPIRES_AT="${expires}"\n`;
    const run = async (file: string, ...flags: string[]) => {
      fs.writeFileSync(path.join(workDir, ".env"), file);
      const result = await runCli([...flags, "--env", ".env", "--region", "us-east-1"]);
      expect(result.exitCode).toBe(0);
      expect(result.stdout + result.stderr).not.toContain("old-value");
      return result;
    };

    it.each([[[]], [["--quiet"]], [["--json"]]])("gives the old link once on stderr (%j)", async (flags) => {
      const { stdout, stderr } = await run(oldFile("proj_earlier", later), ...flags);
      expect(stderr.match(/an earlier database, proj_earlier\./g)).toHaveLength(1);
      expect(stderr).toContain(`Unless claimed, it is deleted at ${later}.`);
      expect(stderr).toMatch(/claim it: \S+\/claim\?projectID=proj_earlier&/);
      if (flags[0] === "--json") {
        expect(JSON.parse(stdout).envFile.earlierDatabase).toEqual({
          projectId: "proj_earlier",
          claimUrl: expect.stringContaining("projectID=proj_earlier&"),
          deletionDate: later,
        });
      }
    });

    it("says nothing when its time is over, or the link is no create-db link", async () => {
      for (const file of [
        oldFile("proj_earlier", "2020-01-01T00:00:00Z"),
        'CLAIM_URL="https://old.test"\n',
      ]) {
        const { stdout, stderr } = await run(file, "--json");
        expect(stderr).not.toContain("earlier database");
        expect(JSON.parse(stdout).envFile).not.toHaveProperty("earlierDatabase");
      }
    });

    it("says nothing when the link is of the same database", async () => {
      const { projectId } = JSON.parse((await run("", "--json")).stdout);
      const { stderr } = await run(oldFile(projectId, later), "--json");
      expect(stderr).not.toContain("earlier database");
    });
  });

  it("does not say that an empty or equal value was replaced", async () => {
    serviceDeletionDate = "2099-01-01T00:00:00Z";
    fs.writeFileSync(path.join(workDir, ".env"), 'DATABASE_URL=\nCLAIM_URL=""\n');
    const args = ["--env", ".env", "--region", "us-east-1"];
    // The stand-in returns the same database each time.
    for (let run = 0; run < 2; run++) {
      const result = await runCli(["--json", ...args]);
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout).envFile).toMatchObject({
        written: ["DATABASE_URL", "CLAIM_URL", "DATABASE_EXPIRES_AT"],
        replaced: [],
      });
    }
  });

  it("--json has an envFile only when --env wrote a file", async () => {
    const run = async (...args: string[]) =>
      runCli(["--json", "--region", "us-east-1", ...args]);
    expect(JSON.parse((await run()).stdout)).not.toHaveProperty("envFile");
    const fresh = await run("--env", ".env");
    expect(fresh.stderr).toBe("");
    expect(JSON.parse(fresh.stdout).envFile.replaced).toEqual([]);
    const lost = await run("--env", envPathLostDuringCreate());
    expect(lost.exitCode).toBe(1);
    expect(JSON.parse(lost.stdout)).not.toHaveProperty("envFile");

    returnConnectionString = false;
    onCreate = undefined;
    fs.writeFileSync(
      path.join(workDir, ".env"),
      "DATABASE_URL=postgresql://old\nCLAIM_URL=https://old.test\nDATABASE_EXPIRES_AT=2020-01-01T00:00:00Z\n"
    );
    const kept = JSON.parse((await run("--env", ".env")).stdout);
    expect(kept).toMatchObject({
      error: "no_connection_string",
      envFile: {
        path: ".env",
        written: ["CLAIM_URL", "DATABASE_EXPIRES_AT"],
        replaced: ["CLAIM_URL", "DATABASE_EXPIRES_AT"],
      },
    });
  });

  it("creates the database when .env can't be read", async () => {
    fs.mkdirSync(path.join(workDir, ".env"));
    for (const flags of [["--json"], ["--env", "out.env"]]) {
      const result = await runCli([...flags, "--region", "us-east-1"]);
      expect(result.stderr).toBe("");
      expect(result.exitCode).toBe(0);
    }
    expect(createRequests).toBe(2);
  });

  it("--env says DATABASE_URL was left unchanged when no connection string came back", async () => {
    returnConnectionString = false;
    fs.writeFileSync(path.join(workDir, ".env"), 'DATABASE_URL="postgresql://good"\n');

    const result = await runCli(["--env", ".env", "--region", "us-east-1"]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Wrote CLAIM_URL and DATABASE_EXPIRES_AT to .env");
    expect(result.stdout).not.toContain("Wrote DATABASE_URL");
    expect(result.stderr).toContain("the existing DATABASE_URL in .env was left unchanged");
    expect(fs.readFileSync(path.join(workDir, ".env"), "utf8")).toContain(
      'DATABASE_URL="postgresql://good"'
    );
  });

  it("--env does not count DATABASE_URL as written when no connection string came back", async () => {
    returnConnectionString = false;
    const plain = await runCli(["--env", ".env", "--region", "us-east-1"]);
    expect(plain.stdout).toContain("Wrote CLAIM_URL and DATABASE_EXPIRES_AT to .env");

    fs.rmSync(path.join(workDir, ".env"));
    const json = await runCli(["--json", "--env", ".env", "--region", "us-east-1"]);
    expect(JSON.parse(json.stdout).envFile).toEqual({
      path: ".env",
      written: ["CLAIM_URL", "DATABASE_EXPIRES_AT"],
      replaced: [],
    });
  });

  it("--env prints the connection string and claim URL when the file can no longer be written after the create", async () => {
    const result = await runCli(["--env", envPathLostDuringCreate(), "--region", "us-east-1"]);

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain(CONNECTION_STRING);
    expect(result.stdout).toContain(CLAIM_ORIGIN);
    expect(result.stderr).toContain("Failed to write environment variables to gone/.env");
  });

  it("--env --quiet prints the connection string when the file can no longer be written after the create", async () => {
    const result = await runCli(["--quiet", "--env", envPathLostDuringCreate(), "--region", "us-east-1"]);

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe(CONNECTION_STRING);
    expect(result.stderr).toContain(CLAIM_ORIGIN);
    expect(result.stderr).toContain("Failed to write environment variables");
  });

  describe("a connection string given by mistake is not repeated", () => {
    const FILE = "--env takes the name of a file, not a URL.";
    const ID = "That is not a project id.";

    it.each([
      ["create --env", ["--env", CONNECTION_STRING], "invalid_flag", `${FILE} No database was created.`],
      ["status --env", ["status", "--env", CONNECTION_STRING], "no_claim_url", FILE],
      ["status", ["status", CONNECTION_STRING], "invalid_project_id", ID],
      ["claim", ["claim", CONNECTION_STRING], "invalid_project_id", ID],
      ["no URL", ["status", "host=db.example.test password=not-a-real-secret"], "invalid_project_id", ID],
    ])("%s", async (_, args, error, message) => {
      const plain = await runCli(args);
      const json = await runCli([...args, "--json"]);
      expect(plain.stderr).toContain(message);
      expect(JSON.parse(json.stdout)).toMatchObject({ success: false, error, message });
      for (const { exitCode, stdout, stderr } of [plain, json]) {
        expect(exitCode).toBe(1);
        expect(stdout + stderr).not.toContain("not-a-real-secret");
      }
      expect(createRequests).toBe(0);
      expect(JSON.stringify(analytics)).not.toContain("not-a-real-secret");
    });

    it.each([
      ["--region", ["--region", CONNECTION_STRING], "invalid_region"],
      ["--ttl", ["--ttl", CONNECTION_STRING], "invalid_ttl"],
      ["an unknown flag", [`--${CONNECTION_STRING}`], "invalid_flag"],
      ["a line of .env", ["--region", `DATABASE_URL="${CONNECTION_STRING}"`], "invalid_region"],
      ["no URL", ["--ttl", "host=db.example.test password=not-a-real-secret"], "invalid_ttl"],
      ["the value after --open", ["claim", "--open", `DATABASE_URL="${CONNECTION_STRING}"`], undefined],
      ["the value after --json", ["status", "--json", CONNECTION_STRING], undefined],
    ])("in the parser's message: %s", async (_, args, error) => {
      const runs = [await runCli(args), await runCli([...args, "--json"])];
      for (const { exitCode, stdout, stderr } of runs) {
        expect(exitCode).toBe(1);
        expect(stdout + stderr).not.toContain("not-a-real-secret");
      }
      if (error) {
        const { message } = JSON.parse(runs[1].stdout);
        expect(JSON.parse(runs[1].stdout)).toMatchObject({ success: false, error });
        expect(message).toContain("<hidden>");
      }
      expect(createRequests).toBe(0);
    });
  });

  describe("--env with a path that can't be written creates nothing", () => {
    // [path, reason], prepared below.
    const cases = [
      ["missing-dir/.env", "its folder does not exist"],
      ["a-directory", "it is a folder, not a file"],
      ["missing-dir/", "it is a folder, not a file"],
      ["a-file/.env", "its folder is a file"],
    ] as const;

    beforeEach(() => {
      fs.mkdirSync(path.join(workDir, "a-directory"));
      fs.writeFileSync(path.join(workDir, "a-file"), "");
    });

    it.each(cases)("%s: %s", async (envPath, reason) => {
      const message = `Cannot write to ${envPath} (--env): ${reason}. No database was created.`;
      const files = fs.readdirSync(workDir, { recursive: true });
      for (const flags of [[], ["--quiet"], ["--json"]]) {
        const result = await runCli([...flags, "--env", envPath, "--region", "us-east-1"]);

        expect(result.exitCode).toBe(1);
        expect(result.stderr).toContain(message);
        if (flags.includes("--json")) {
          expect(JSON.parse(result.stdout)).toEqual({
            success: false,
            error: "invalid_flag",
            message,
            retryable: false,
            hint: "Use the path of a file that you can write to, in a folder that exists.",
          });
        } else {
          expect(result.stdout).toBe("");
        }
      }
      expect(createRequests).toBe(0);
      expect(analytics).toEqual([]);
      expect(fs.readdirSync(workDir, { recursive: true })).toEqual(files);
    });

    it.each([[["--env", ""]], [["--env="]], [["--env", " "]]])("an empty path: %j", async (args) => {
      for (const flags of [[], ["--quiet"], ["--json"]]) {
        const result = await runCli([...flags, ...args]);
        expect(result.exitCode).toBe(1);
        expect(result.stderr).toContain('Cannot write to "" (--env): the path is empty.');
        if (flags.includes("--json")) {
          expect(JSON.parse(result.stdout)).toMatchObject({ error: "invalid_flag" });
        } else {
          expect(result.stdout).toBe("");
        }
      }
      expect(createRequests).toBe(0);
    });

    // Root can write everywhere, and Windows has no such file modes.
    it.skipIf(process.getuid?.() === 0 || process.platform === "win32")(
      "a read-only file or folder",
      async () => {
        fs.writeFileSync(path.join(workDir, "read-only.env"), "A=1\n", { mode: 0o444 });
        fs.mkdirSync(path.join(workDir, "read-only-dir"), { mode: 0o555 });
        for (const envPath of ["read-only.env", "read-only-dir/.env"]) {
          const result = await runCli(["--env", envPath, "--region", "us-east-1"]);
          expect(result.exitCode).toBe(1);
          expect(result.stderr).toContain("this user has no permission to write it");
        }
        expect(createRequests).toBe(0);
      }
    );

    it.skipIf(process.platform === "win32")("but follows a link before a .. in the path", async () => {
      // link/../config is real/config, not the missing config next to link.
      fs.mkdirSync(path.join(workDir, "real", "nested"), { recursive: true });
      fs.mkdirSync(path.join(workDir, "real", "config"));
      fs.symlinkSync(path.join("real", "nested"), path.join(workDir, "link"));

      const result = await runCli(["--env", "link/../config/.env", "--region", "us-east-1"]);

      expect(result.exitCode).toBe(0);
      expect(createRequests).toBe(1);
      expect(fs.readFileSync(path.join(workDir, "real", "config", ".env"), "utf8")).toContain(
        CONNECTION_STRING
      );
    });

    it("checks without making the file", async () => {
      createFails = true;
      const result = await runCli(["--env", ".env.new", "--region", "us-east-1"]);
      expect(result.exitCode).toBe(1);
      expect(createRequests).toBe(1);
      expect(fs.existsSync(path.join(workDir, ".env.new"))).toBe(false);
    });
  });

  it("--quiet", async () => {
    const result = await runCli(["--quiet", "--region", "us-east-1"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(CONNECTION_STRING);
    expect(result.stderr).not.toContain("npx skills");
    expect(result.stderr).not.toContain(PROMPT_TEXT);
  });
});

// DR-9407: one clock. Every output carries the create service's own deletion
// time, as ISO 8601 UTC, whatever the locale and time zone of this machine.
describe("deletion time", () => {
  const SERVICE_TIME = "2030-01-02T03:04:05Z";
  const CLAIM_URL = `${CLAIM_ORIGIN}/claim?projectID=${PROJECT_ID}`;
  const ISO_SECONDS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
  // A machine far from UTC with a locale that writes dates another way.
  const ELSEWHERE = { TZ: "Asia/Tokyo", LC_ALL: "de_DE.UTF-8", LANG: "de_DE.UTF-8" };
  const readEnv = (name = ".env") => fs.readFileSync(path.join(workDir, name), "utf8");

  describe("from a service that returns it", () => {
    beforeEach(() => {
      serviceDeletionDate = SERVICE_TIME;
    });

    it("--json returns the service's time in one JSON document", async () => {
      const result = await runCli(["--json", "--region", "us-east-1"], ELSEWHERE);
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe("");
      const json = JSON.parse(result.stdout);
      expect(json.deletionDate).toBe(SERVICE_TIME);
      expect(json.userMessage).toContain(
        `Unclaimed, it is deleted on ${SERVICE_TIME} (72 h after creation). `
      );
      expect(json.nextStep).toContain(`deleted at ${SERVICE_TIME}.`);
      expect(json.finalStep).toContain(`before ${SERVICE_TIME} or it will be deleted.`);
    });

    it.each([
      ["2h", "2 h"],
      ["30m", "30 min"],
    ])("--json --ttl %s gives the lifetime in userMessage, counted from creation", async (ttl, lifetime) => {
      const result = await runCli(["--json", "--region", "us-east-1", "--ttl", ttl], ELSEWHERE);
      expect(result.exitCode).toBe(0);
      const json = JSON.parse(result.stdout);
      expect(json.userMessage).toContain(
        `Unclaimed, it is deleted on ${SERVICE_TIME} (${lifetime} after creation). `
      );
      expect(result.stdout).not.toMatch(/\(in \d/);
    });

    it.each([
      [[], "72 h"],
      [["--ttl", "72h"], "72 h"],
      [["--ttl", "2h"], "2 h"],
      [["--ttl", "30m"], "30 min"],
    ])("plain output %j says UTC and (in %s)", async (flags, duration) => {
      const result = await runCli([...flags, "--region", "us-east-1"], ELSEWHERE);
      expect(result.exitCode).toBe(0);
      expect(result.stdout.split("\n")).toEqual([
        `Connection string: ${CONNECTION_STRING}`,
        expect.stringContaining(CLAIM_URL),
        `Deleted at: ${SERVICE_TIME} (in ${duration}) unless claimed`,
      ]);
    });

    it.each([{}, ELSEWHERE])("the terminal output says UTC in any locale and zone (%j)", async (env) => {
      const result = await runCli(["--region", "us-east-1", "--ttl", "2h"], {
        ...terminalEnv(),
        ...env,
        NO_COLOR: "1",
      });
      expect(result.exitCode).toBe(0);
      expect(result.stdout.replace(/\s+/g, " ")).toContain(
        `Database will be deleted on ${SERVICE_TIME} (in 2 h) if not claimed.`
      );
      // No local rendering of the same instant, such as 2.1.2030 or 12:04:05.
      expect(result.stdout).not.toMatch(/2\.1\.2030|1\/2\/2030|12:04:05|GMT|JST/);
    });

    it("--quiet keeps stdout to the connection string and says UTC on stderr", async () => {
      const result = await runCli(["--quiet", "--region", "us-east-1", "--ttl", "2h"], ELSEWHERE);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(CONNECTION_STRING);
      expect(result.stderr).toBe(
        `Keep your database for free: ${CLAIM_URL}&utm_source=create-db&utm_medium=cli&utm_content=quiet . Deleted on ${SERVICE_TIME} (in 2 h) if not claimed.`
      );
    });

    it("--env writes DATABASE_EXPIRES_AT and prints the same time", async () => {
      const result = await runCli(["--env", ".env", "--region", "us-east-1"], ELSEWHERE);
      expect(result.exitCode).toBe(0);
      expect(result.stdout.split("\n")).toEqual([
        "Wrote DATABASE_URL, CLAIM_URL and DATABASE_EXPIRES_AT to .env",
        expect.stringMatching(
          new RegExp(`^Keep your database for free: \\S+ \\. Deleted on ${SERVICE_TIME} \\(in 72 h\\) if not claimed\\.$`)
        ),
      ]);
      const assignments = readEnv().split("\n").filter((line) => /^\w+=/.test(line));
      expect(assignments).toEqual([
        `DATABASE_URL="${CONNECTION_STRING}"`,
        expect.stringMatching(/^CLAIM_URL="/),
        `DATABASE_EXPIRES_AT="${SERVICE_TIME}"`,
      ]);
    });

    it("--json --env writes the deletionDate of the JSON", async () => {
      const result = await runCli(["--json", "--env", ".env", "--region", "us-east-1"]);
      expect(result.exitCode).toBe(0);
      const json = JSON.parse(result.stdout);
      expect(json.deletionDate).toBe(SERVICE_TIME);
      expect(readEnv()).toContain(`\nDATABASE_EXPIRES_AT="${json.deletionDate}"\n`);
    });

    it("a second --env run replaces DATABASE_EXPIRES_AT in place", async () => {
      fs.writeFileSync(
        path.join(workDir, ".env"),
        'DATABASE_URL="postgresql://old"\nDATABASE_EXPIRES_AT="2029-01-01T00:00:00Z" # deadline\nAPI_KEY=keep\nCLAIM_URL="https://old"\n'
      );

      const result = await runCli(["--env", ".env", "--region", "us-east-1"]);

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(
        "Wrote DATABASE_URL, CLAIM_URL and DATABASE_EXPIRES_AT to .env (replaced the existing DATABASE_URL, DATABASE_EXPIRES_AT and CLAIM_URL)"
      );
      const assignments = readEnv().split("\n").filter((line) => /^\w+=/.test(line));
      expect(assignments).toEqual([
        `DATABASE_URL="${CONNECTION_STRING}"`,
        `DATABASE_EXPIRES_AT="${SERVICE_TIME}" # deadline`,
        "API_KEY=keep",
        expect.stringMatching(/^CLAIM_URL="/),
      ]);
    });

    it("--env writes it with CLAIM_URL when the existing DATABASE_URL is kept", async () => {
      returnConnectionString = false;
      fs.writeFileSync(path.join(workDir, ".env"), 'DATABASE_URL="postgresql://good"\n');

      const result = await runCli(["--env", ".env", "--region", "us-east-1"]);

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("Wrote CLAIM_URL and DATABASE_EXPIRES_AT to .env");
      // The new deadline is not the kept URL's: the CLI says whose it is.
      expect(result.stderr.split("\n")).toEqual([
        "No connection string was returned, so the existing DATABASE_URL in .env was left unchanged. CLAIM_URL and DATABASE_EXPIRES_AT are for the new database, not for that DATABASE_URL.",
        "Warning: The database was created but the service returned no connection string. Use the claim URL to claim this database and get its connection string. Running create-db again creates another database.",
      ]);
      expect(readEnv()).toContain('DATABASE_URL="postgresql://good"');
      expect(readEnv()).toContain(`DATABASE_EXPIRES_AT="${SERVICE_TIME}"`);
    });

    it.each([
      { flags: ["--quiet"], stdout: "", exitCode: 0 },
      { flags: ["--json"], stdout: undefined, exitCode: 1 },
    ])(
      "$flags --env also says on stderr that the kept DATABASE_URL is not the new database's",
      async ({ flags, stdout, exitCode }) => {
        returnConnectionString = false;
        fs.writeFileSync(path.join(workDir, ".env"), 'DATABASE_URL="postgresql://good"\n');

        const result = await runCli([...flags, "--env", ".env", "--region", "us-east-1"]);

        expect(result.exitCode).toBe(exitCode);
        expect(result.stderr.split("\n")).toContain(
          "No connection string was returned, so the existing DATABASE_URL in .env was left unchanged. CLAIM_URL and DATABASE_EXPIRES_AT are for the new database, not for that DATABASE_URL."
        );
        // stdout is unchanged: empty under --quiet, the one JSON object under --json.
        if (stdout === undefined) {
          expect(JSON.parse(result.stdout)).toMatchObject({
            success: false,
            error: "no_connection_string",
          });
        } else {
          expect(result.stdout).toBe(stdout);
        }
        expect(readEnv()).toContain('DATABASE_URL="postgresql://good"');
        expect(readEnv()).toContain(`DATABASE_EXPIRES_AT="${SERVICE_TIME}"`);
      }
    );

    it("--quiet --env keeps stdout to the connection string and writes the file", async () => {
      const result = await runCli(
        ["--quiet", "--env", ".env", "--region", "us-east-1", "--ttl", "2h"],
        ELSEWHERE
      );
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(CONNECTION_STRING);
      expect(result.stderr).toBe(
        `Keep your database for free: ${CLAIM_URL}&utm_source=create-db&utm_medium=cli&utm_content=quiet . Deleted on ${SERVICE_TIME} (in 2 h) if not claimed.`
      );
      const assignments = readEnv().split("\n").filter((line) => /^\w+=/.test(line));
      expect(assignments).toEqual([
        `DATABASE_URL="${CONNECTION_STRING}"`,
        expect.stringMatching(/^CLAIM_URL="/),
        `DATABASE_EXPIRES_AT="${SERVICE_TIME}"`,
      ]);
    });

    it.each([
      [[], "env", "stdout"],
      [["--quiet"], "quiet", "stderr"],
    ] as const)(
      "--env %j to a path that turns into a folder during the create exits 1 and still prints the deadline",
      async (flags, mode, stream) => {
        onCreate = () => fs.mkdirSync(path.join(workDir, "a-directory"));
        const result = await runCli(
          [...flags, "--env", "a-directory", "--region", "us-east-1", "--ttl", "2h"],
          ELSEWHERE
        );
        expect(result.exitCode).toBe(1);
        const reminder = `Keep your database for free: ${CLAIM_URL}&utm_source=create-db&utm_medium=cli&utm_content=${mode} . Deleted on ${SERVICE_TIME} (in 2 h) if not claimed.`;
        const failure = expect.stringMatching(
          /^Failed to write environment variables to a-directory: /
        );
        if (stream === "stdout") {
          expect(result.stdout.split("\n")).toEqual([
            `Connection string: ${CONNECTION_STRING}`,
            reminder,
          ]);
          expect(result.stderr.split("\n")).toEqual([failure]);
        } else {
          expect(result.stdout).toBe(CONNECTION_STRING);
          expect(result.stderr.split("\n")).toEqual([reminder, failure]);
        }
        expect(fs.statSync(path.join(workDir, "a-directory")).isDirectory()).toBe(true);
      }
    );
  });

  describe("from a service that returns none or something else", () => {
    it.each([
      ["none", undefined],
      ["a word", "soon"],
      ["a number", 123],
      ["an empty string", ""],
      ["null", null],
      ["a local time", "2030-01-02T03:04:05+09:00"],
    ])("%s: falls back to this machine's clock, in UTC to the second", async (_label, value) => {
      serviceDeletionDate = value;
      const before = Date.now();
      const result = await runCli(["--json", "--env", ".env", "--region", "us-east-1"], ELSEWHERE);
      const after = Date.now();

      expect(result.exitCode).toBe(0);
      const json = JSON.parse(result.stdout);
      expect(json.deletionDate).toMatch(ISO_SECONDS);
      const lifetime = 72 * 60 * 60 * 1000;
      expect(Date.parse(json.deletionDate)).toBeGreaterThanOrEqual(before + lifetime);
      expect(Date.parse(json.deletionDate)).toBeLessThanOrEqual(after + lifetime + 1000);
      expect(readEnv()).toContain(`DATABASE_EXPIRES_AT="${json.deletionDate}"`);
    });

    it("prints the fallback in the same form", async () => {
      const result = await runCli(["--region", "us-east-1", "--ttl", "2h"], ELSEWHERE);
      expect(result.exitCode).toBe(0);
      expect(result.stdout.split("\n").at(-1)).toMatch(
        /^Deleted at: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z \(in 2 h\) unless claimed$/
      );
    });
  });
});

describe("claim URL encoding", () => {
  const USER_AGENT = "a b&c#d";

  it("--json keeps projectID and the user agent intact", async () => {
    const result = await runCli([
      "--json",
      "--region",
      "us-east-1",
      "--user-agent",
      USER_AGENT,
    ]);
    expect(result.exitCode).toBe(0);
    const json = JSON.parse(result.stdout);
    const url = new URL(json.claimUrl);
    expect(url.origin).toBe(CLAIM_ORIGIN);
    expect(url.searchParams.get("projectID")).toBe(PROJECT_ID);
    expect(url.searchParams.get("utm_source")).toBe(USER_AGENT);
    expect(url.searchParams.get("utm_content")).toBe("json");
    expect(json.finalStep.endsWith(json.claimUrl)).toBe(true);
  });

  it("--env writes the same encoded claim URL", async () => {
    const result = await runCli([
      "--env",
      ".env.local",
      "--region",
      "us-east-1",
      "--user-agent",
      USER_AGENT,
    ]);
    expect(result.exitCode).toBe(0);
    const env = fs.readFileSync(path.join(workDir, ".env.local"), "utf8");
    const claimUrl = /^CLAIM_URL="([^"]*)"$/m.exec(env)?.[1];
    expect(claimUrl).toBeDefined();
    const url = new URL(claimUrl!);
    expect(url.searchParams.get("projectID")).toBe(PROJECT_ID);
    expect(url.searchParams.get("utm_source")).toBe(USER_AGENT);
    expect(url.searchParams.get("utm_content")).toBe("env");
  });
});

describe("the create_db:database_created event", () => {
  it.each([
    [["--json"], true],
    [[], false],
    [["--env", ".env.local"], false],
  ])(
    "records platform, has-json-flag, cli-version and project-id (%j)",
    async (args, hasJson) => {
      const result = await runCli([...args, "--region", "us-east-1"]);
      expect(result.exitCode).toBe(0);

      const event = createdEvent();
      expect(event?.properties).toMatchObject({
        region: "us-east-1",
        platform: process.platform,
        "has-json-flag": hasJson,
        "cli-version": PACKAGE_VERSION,
        "project-id": PROJECT_ID,
      });
    }
  );

  it("records how long the create request and the whole command took", async () => {
    createDelayMs = 400;
    const startedAt = performance.now();
    const result = await runCli(["--json", "--region", "us-east-1"]);
    const elapsed = performance.now() - startedAt;
    expect(result.exitCode).toBe(0);

    const { "create-duration-ms": create, "total-duration-ms": total } =
      createdEvent()!.properties as Record<string, number>;
    expect(Number.isInteger(create)).toBe(true);
    expect(Number.isInteger(total)).toBe(true);
    // A timer can fire up to a millisecond early.
    expect(create).toBeGreaterThanOrEqual(399);
    expect(total).toBeGreaterThan(create!);
    expect(total).toBeLessThanOrEqual(Math.ceil(elapsed));
  });

  it("records the durations when the service refuses the create request", async () => {
    createFails = true;
    createDelayMs = 400;
    const result = await runCli(["--json", "--region", "us-east-1"]);
    expect(result.exitCode).toBe(1);

    const event = analytics.find(
      ({ eventName }) => eventName === "create_db:database_creation_failed"
    );
    const { "create-duration-ms": create, "total-duration-ms": total } =
      event!.properties as Record<string, number>;
    expect(create).toBeGreaterThanOrEqual(399);
    expect(total).toBeGreaterThan(create!);
  });

  it("never sends the connection string or the claim URL", async () => {
    const result = await runCli(["--json", "--region", "us-east-1"]);
    expect(result.exitCode).toBe(0);
    expect(analytics.length).toBeGreaterThan(0);
    for (const event of analytics) {
      const body = JSON.stringify(event);
      expect(body).not.toContain(CONNECTION_STRING);
      expect(body).not.toContain("not-a-real-secret");
      expect(body).not.toContain(CLAIM_ORIGIN);
    }
  });
});

// An agent retries on a non-zero exit, and every retry creates another
// database. Once the database exists, --copy and --open can only warn.
describe("--copy and --open after the database is created", () => {
  const CLAIM_URL = `${CLAIM_ORIGIN}/claim?projectID=${PROJECT_ID}`;
  const COPY_FAILED =
    "Could not copy the connection string to the clipboard. The database was created; use";
  const OPEN_FAILED =
    "Could not open the claim URL in the browser. The database was created; open";
  const COPY_WARNING = `Warning: ${COPY_FAILED} the connection string printed above.`;
  const OPEN_WARNING = `Warning: ${OPEN_FAILED} the claim URL printed above.`;

  it("copies and opens when the helpers work", async () => {
    const result = await runCli(["--copy", "--open", "--region", "us-east-1"], helperEnv());
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain(`Connection string: ${CONNECTION_STRING}`);
    expect(result.stdout).toContain("Copied connection string to clipboard");
    expect(result.stdout).toContain("Opened claim URL in browser");
    const [copy, open] = helperCalls();
    expect(copy).toMatchObject({ kind: "copy", input: CONNECTION_STRING });
    expect(open!.args.at(-1)).toContain(CLAIM_URL);
    expect(createRequests).toBe(1);
  });

  it.each([
    { flag: "--copy", fail: "copy", warning: COPY_WARNING },
    { flag: "--open", fail: "open", warning: OPEN_WARNING },
  ] as const)("exits 0 with one warning line when $flag fails", async ({ flag, fail, warning }) => {
    const result = await runCli([flag, "--region", "us-east-1"], helperEnv([fail]));
    expect(result.exitCode).toBe(0);
    expect(result.stdout.split("\n")).toHaveLength(3);
    expect(result.stdout).toContain(`Connection string: ${CONNECTION_STRING}`);
    expect(result.stdout).toContain(`Claim URL (give this to the user to keep the database): ${CLAIM_URL}`);
    expect(result.stdout).toContain("Deleted at: ");
    expect(result.stderr).toBe(warning);
    expect(helperCalls().length).toBeGreaterThan(0);
    expect(createRequests).toBe(1);
  });

  it("still opens the claim URL when the clipboard fails", async () => {
    const result = await runCli(
      ["--copy", "--open", "--region", "us-east-1"],
      helperEnv(["copy"])
    );
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe(COPY_WARNING);
    expect(result.stdout).toContain("Opened claim URL in browser");
    expect(result.stdout).not.toContain("Copied connection string");
    expect(helperCalls().some((call) => call.kind === "open")).toBe(true);
    expect(createRequests).toBe(1);
  });

  it.each([{}, { NO_COLOR: "1" }])(
    "keeps the terminal result and finishes when both fail (%j)",
    async (env) => {
      const result = await runCli(
        ["--copy", "--open", "--region", "us-east-1"],
        { ...helperEnv(["copy", "open"], true), ...env }
      );
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("Database created successfully!");
      expect(result.stdout).toContain(CONNECTION_STRING);
      expect(result.stdout).toContain(CLAIM_URL);
      expect(result.stdout).toContain("Database will be deleted on");
      expect(result.stdout).toContain("Done!");
      expect(stripVTControlCharacters(result.stderr)).toBe(`${COPY_WARNING}\n${OPEN_WARNING}`);
      expect(createRequests).toBe(1);
    }
  );

  it("--quiet leaves stdout with only the connection string", async () => {
    const result = await runCli(
      ["--quiet", "--copy", "--open", "--region", "us-east-1"],
      helperEnv(["copy", "open"])
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(CONNECTION_STRING);
    expect(result.stderr.split("\n")).toHaveLength(3);
    expect(result.stderr).toContain(`Keep your database for free: ${CLAIM_URL}`);
    expect(result.stderr).toContain(`${COPY_WARNING}\n${OPEN_WARNING}`);
    expect(createRequests).toBe(1);
  });

  it("--env points to the file when the clipboard fails", async () => {
    const result = await runCli(
      ["--env", ".env", "--copy", "--open", "--region", "us-east-1"],
      helperEnv(["copy", "open"])
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Wrote DATABASE_URL, CLAIM_URL and DATABASE_EXPIRES_AT to .env");
    expect(result.stdout).toContain(`Keep your database for free: ${CLAIM_URL}`);
    expect(result.stdout).not.toContain(CONNECTION_STRING);
    expect(result.stderr).toBe(
      `Warning: ${COPY_FAILED} DATABASE_URL in the env file.\n${OPEN_WARNING}`
    );
    expect(fs.readFileSync(path.join(workDir, ".env"), "utf8")).toContain(
      `DATABASE_URL="${CONNECTION_STRING}"`
    );
    expect(createRequests).toBe(1);
  });

  it("--json copies and opens without a warnings key or extra output", async () => {
    const result = await runCli(
      ["--json", "--copy", "--open", "--region", "us-east-1"],
      helperEnv()
    );
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    const json = JSON.parse(result.stdout);
    expect(json).toMatchObject({ success: true, connectionString: CONNECTION_STRING });
    expect(json).not.toHaveProperty("warnings");
    const [copy, open] = helperCalls();
    expect(copy).toMatchObject({ kind: "copy", input: CONNECTION_STRING });
    expect(open!.args.at(-1)).toBe(json.claimUrl);
    expect(createRequests).toBe(1);
  });

  it("--json reports failures as warnings in the one JSON document", async () => {
    const result = await runCli(
      ["--json", "--copy", "--open", "--region", "us-east-1"],
      helperEnv(["copy", "open"])
    );
    expect(result.exitCode).toBe(0);
    const json = JSON.parse(result.stdout);
    expect(json).toMatchObject({ success: true, connectionString: CONNECTION_STRING });
    expect(json.claimUrl).toContain(CLAIM_URL);
    expect(json.warnings).toEqual([
      {
        code: "clipboard_unavailable",
        message: `${COPY_FAILED} connectionString from the JSON output.`,
      },
      {
        code: "browser_open_failed",
        message: `${OPEN_FAILED} claimUrl from the JSON output.`,
      },
    ]);
    expect(Object.keys(json).at(-1)).toBe("finalStep");
    expect(result.stderr).toBe(
      json.warnings.map((warning: { message: string }) => `Warning: ${warning.message}`).join("\n")
    );
    expect(createRequests).toBe(1);
  });

  it.each([
    { flags: [], terminal: false },
    { flags: [], terminal: true },
    { flags: ["--quiet"], terminal: false },
    { flags: ["--env", ".env"], terminal: false },
    { flags: ["--json"], terminal: false },
  ])("never prints the helper output or secrets in a warning (%j)", async ({ flags, terminal }) => {
    const result = await runCli(
      [...flags, "--copy", "--open", "--region", "us-east-1"],
      { ...helperEnv(["copy", "open"], terminal), NO_COLOR: "1" }
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout + result.stderr).not.toContain(HELPER_OUTPUT);
    const warnings = result.stderr.split("\n").filter((line) => line.startsWith("Warning: "));
    expect(warnings).toHaveLength(2);
    const text = warnings.join("\n") + JSON.stringify(
      flags.includes("--json") ? JSON.parse(result.stdout).warnings : []
    );
    expect(text).not.toContain("not-a-real-secret");
    expect(text).not.toContain("postgresql://");
    expect(text).not.toContain(CLAIM_ORIGIN);
    expect(text).not.toContain(PROJECT_ID);
    expect(createRequests).toBe(1);
  });

  it("gives both helpers a time limit and no pipe for their output", async () => {
    const result = await runCli(["--copy", "--open", "--region", "us-east-1"], helperEnv());
    expect(result.exitCode).toBe(0);
    const [copy, open] = helperCalls();
    expect(copy!.timeout).toBe(5000);
    expect(open!.timeout).toBe(5000);
    // SIGTERM can be ignored, and spawnSync would then keep waiting.
    expect(copy!.killSignal).toBe("SIGKILL");
    expect(open!.killSignal).toBe("SIGKILL");
    expect(copy!.stdio).toEqual(["pipe", "ignore", "ignore"]);
    expect(open!.stdio).toBe("ignore");
    expect(createRequests).toBe(1);
  });

  // The helpers below are shell scripts, so these two do not run on Windows.
  describe.skipIf(process.platform === "win32")("a helper that does not return", () => {
    it.each([
      { flags: [] as string[], open: "exec sleep 30" },
      { flags: ["--json"], open: "exec sleep 30" },
      // A helper that ignores SIGTERM still has to stop at the time limit.
      { flags: [] as string[], open: "trap '' TERM\nsleep 30" },
      { flags: ["--json"], open: "trap '' TERM\nsleep 30" },
    ])(
      "stops waiting for the browser helper and warns (%j)",
      async ({ flags, open }) => {
        // Longer than the time runCli gives the whole command.
        const result = await runCli(
          [...flags, "--open", "--region", "us-east-1"],
          helperPath({ open })
        );
        expect(result.exitCode).toBe(0);
        if (flags.includes("--json")) {
          const json = JSON.parse(result.stdout);
          expect(json).toMatchObject({ success: true, connectionString: CONNECTION_STRING });
          expect(json.warnings).toEqual([
            { code: "browser_open_failed", message: `${OPEN_FAILED} claimUrl from the JSON output.` },
          ]);
          expect(result.stderr).toBe(`Warning: ${json.warnings[0].message}`);
        } else {
          expect(result.stdout).toContain(`Connection string: ${CONNECTION_STRING}`);
          expect(result.stderr).toBe(OPEN_WARNING);
        }
        expect(createRequests).toBe(1);
      },
      20000
    );

    it.each([[[]], [["--json"]]])(
      "does not wait for a process the clipboard helper leaves behind (%j)",
      async (flags) => {
        // xclip and wl-copy stay alive to serve the clipboard. The process
        // left behind here outlives the time runCli gives the whole command.
        const result = await runCli(
          [...flags, "--copy", "--region", "us-east-1"],
          helperPath({ copy: "sleep 20 &" })
        );
        expect(result.exitCode).toBe(0);
        expect(result.stderr).toBe("");
        if (flags.includes("--json")) {
          expect(JSON.parse(result.stdout)).not.toHaveProperty("warnings");
        } else {
          expect(result.stdout).toContain("Copied connection string to clipboard");
        }
        expect(fs.readFileSync(path.join(workDir, "clipboard.txt"), "utf8")).toBe(
          CONNECTION_STRING
        );
        expect(createRequests).toBe(1);
      },
      20000
    );
  });

  it.each([{ terminal: false }, { terminal: true }])(
    "--copy still fails when there is no connection string (%j)",
    async ({ terminal }) => {
      returnConnectionString = false;
      const result = await runCli(
        ["--copy", "--open", "--region", "us-east-1"],
        { ...helperEnv([], terminal), NO_COLOR: "1" }
      );
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain(CLAIM_URL);
      expect(result.stderr.split("\n")).toEqual([
        expect.stringMatching(/^Warning: The database was created but the service returned no/),
        "Connection string is unavailable, cannot copy to clipboard.",
      ]);
      expect(helperCalls()).toEqual([]);
      expect(createRequests).toBe(1);
    }
  );

  it("--json --copy keeps the no_connection_string error", async () => {
    returnConnectionString = false;
    const result = await runCli(
      ["--json", "--copy", "--open", "--region", "us-east-1"],
      helperEnv()
    );
    expect(result.exitCode).toBe(1);
    const json = JSON.parse(result.stdout);
    expect(json).toMatchObject({ success: false, error: "no_connection_string" });
    expect(json.claimUrl).toContain(CLAIM_URL);
    expect(json).not.toHaveProperty("warnings");
    expect(helperCalls()).toEqual([]);
    expect(createRequests).toBe(1);
  });

  it.each([[[]], [["--quiet"]], [["--json"]]])(
    "a failed --env write still exits 1 (%j)",
    async (flags) => {
      const result = await runCli(
        [...flags, "--env", envPathLostDuringCreate(), "--copy", "--open", "--region", "us-east-1"],
        helperEnv(["copy", "open"])
      );
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain(CONNECTION_STRING);
      expect(result.stderr).toContain(
        "Failed to write environment variables to gone/.env"
      );
      expect(result.stderr).not.toContain("Warning: ");
      if (flags.includes("--json")) {
        expect(JSON.parse(result.stdout)).not.toHaveProperty("warnings");
      }
      expect(helperCalls()).toEqual([]);
      expect(createRequests).toBe(1);
    }
  );

  it.each([[[]], [["--json"]]])(
    "a failed create still exits 1 without copying or opening (%j)",
    async (flags) => {
      createFails = true;
      const result = await runCli(
        [...flags, "--copy", "--open", "--region", "us-east-1"],
        helperEnv()
      );
      expect(result.exitCode).toBe(1);
      expect(result.stderr).not.toContain("Warning: ");
      if (flags.includes("--json")) {
        expect(JSON.parse(result.stdout)).toMatchObject({
          success: false,
          error: "api_error",
          message: "Internal error",
        });
      } else {
        expect(result.stdout).toBe("");
        expect(result.stderr).toBe("Internal error\nRetry in a few seconds.");
      }
      expect(helperCalls()).toEqual([]);
      expect(createRequests).toBe(1);
    }
  );
});

// The pooled connection string is for the app at runtime, the direct one for
// migrations and Prisma Studio. It is printed next to the direct one only
// when the service returns it, and every output without it is unchanged.
describe("pooled connection string", () => {
  const CLAIM_URL = `${CLAIM_ORIGIN}/claim?projectID=${PROJECT_ID}`;
  const USE =
    "Use pooledConnectionString in the app at runtime, and connectionString, the direct connection, for migrations and Prisma Studio.";
  const STALE_NOTE =
    "No separate pooled connection string was returned, so the existing DATABASE_URL_POOLED in .env was left unchanged. It is not for the new database: use DATABASE_URL, or remove DATABASE_URL_POOLED.";
  const readEnv = (name = ".env") => fs.readFileSync(path.join(workDir, name), "utf8");
  const assignments = (name = ".env") =>
    readEnv(name).split("\n").filter((line) => /^\w+=/.test(line));

  describe("from a service that returns it", () => {
    beforeEach(() => {
      servicePooledConnectionString = POOLED_CONNECTION_STRING;
    });

    it("the default output adds one line under the connection string", async () => {
      const result = await runCli(["--region", "us-east-1"]);
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout.split("\n")).toEqual([
        `Connection string: ${CONNECTION_STRING}`,
        `Pooled (use in your app): ${POOLED_CONNECTION_STRING}`,
        `Claim URL (give this to the user to keep the database): ${CLAIM_URL}&utm_source=create-db&utm_medium=cli&utm_content=default`,
        expect.stringMatching(/^Deleted at: \S+Z \(in 72 h\) unless claimed$/),
      ]);
    });

    it("the terminal output shows it between the connection string and the claim link", async () => {
      const result = await runCli(["--region", "us-east-1"], { ...terminalEnv(), NO_COLOR: "1" });
      expect(result.exitCode).toBe(0);
      // Each message is a bar line, then the text behind a bar.
      const lines = result.stdout
        .split("\n")
        .filter((line) => line.trim() !== "│")
        .map((line) => line.replace(/^│ {2}/, ""));
      const at = lines.indexOf("  Connection String:");
      expect(lines.slice(at, at + 4)).toEqual([
        "  Connection String:",
        `  ${CONNECTION_STRING}`,
        "  Pooled (use in your app):",
        `  ${POOLED_CONNECTION_STRING}`,
      ]);
      expect(lines[at + 4]).toContain("Claim Your Database");
      expect(result.stdout).not.toContain("\x1b");
    });

    it("--json adds pooledConnectionString after connectionString and says which is for what", async () => {
      const result = await runCli(["--json", "--region", "us-east-1"]);
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe("");
      const json = JSON.parse(result.stdout);
      expect(json).toMatchObject({
        success: true,
        connectionString: CONNECTION_STRING,
        pooledConnectionString: POOLED_CONNECTION_STRING,
      });
      expect(Object.keys(json).slice(0, 5)).toEqual([
        "readFirst",
        "success",
        "connectionString",
        "pooledConnectionString",
        "claimUrl",
      ]);
      expect(json.nextStep).toContain(USE);
      expect(json.nextStep.endsWith(json.claimUrl)).toBe(true);
      for (const text of [json.userMessage, json.nextStep, json.finalStep]) {
        expect(text).not.toContain("not-a-real");
      }
    });

    it("--env writes DATABASE_URL_POOLED after DATABASE_URL", async () => {
      const result = await runCli(["--env", ".env", "--region", "us-east-1"]);
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout.split("\n")[0]).toBe(
        "Wrote DATABASE_URL, DATABASE_URL_POOLED, CLAIM_URL and DATABASE_EXPIRES_AT to .env"
      );
      expect(result.stdout).not.toContain("not-a-real");
      expect(assignments()).toEqual([
        `DATABASE_URL="${CONNECTION_STRING}"`,
        `DATABASE_URL_POOLED="${POOLED_CONNECTION_STRING}"`,
        expect.stringMatching(/^CLAIM_URL="/),
        expect.stringMatching(/^DATABASE_EXPIRES_AT="/),
      ]);
    });

    it("--env replaces an existing DATABASE_URL_POOLED in place and says so", async () => {
      fs.writeFileSync(
        path.join(workDir, ".env"),
        'DATABASE_URL_POOLED="postgresql://old-pooled" # app\nAPI_KEY=keep\nDATABASE_URL="postgresql://old"\nDATABASE_URL_UNPOOLED="postgresql://other"\n'
      );

      const result = await runCli(["--env", ".env", "--region", "us-east-1"]);

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout.split("\n")[0]).toBe(
        "Wrote DATABASE_URL, DATABASE_URL_POOLED, CLAIM_URL and DATABASE_EXPIRES_AT to .env (replaced the existing DATABASE_URL_POOLED and DATABASE_URL)"
      );
      expect(assignments()).toEqual([
        `DATABASE_URL_POOLED="${POOLED_CONNECTION_STRING}" # app`,
        "API_KEY=keep",
        `DATABASE_URL="${CONNECTION_STRING}"`,
        'DATABASE_URL_UNPOOLED="postgresql://other"',
        expect.stringMatching(/^CLAIM_URL="/),
        expect.stringMatching(/^DATABASE_EXPIRES_AT="/),
      ]);
    });

    it("--json --env writes the same two strings as the JSON", async () => {
      const result = await runCli(["--json", "--env", ".env", "--region", "us-east-1"]);
      expect(result.exitCode).toBe(0);
      const json = JSON.parse(result.stdout);
      expect(assignments().slice(0, 2)).toEqual([
        `DATABASE_URL="${json.connectionString}"`,
        `DATABASE_URL_POOLED="${json.pooledConnectionString}"`,
      ]);
    });

    it.each([[[]], [["--copy"]]])(
      "--quiet keeps stdout to the direct connection string alone (%j)",
      async (flags) => {
        const result = await runCli(["--quiet", ...flags, "--region", "us-east-1"], helperEnv());
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toBe(CONNECTION_STRING);
        expect(result.stderr).toMatch(
          /^Keep your database for free: \S+ \. Deleted on \S+ \(in 72 h\) if not claimed\.$/
        );
        expect(result.stderr).not.toContain("pooled");
      }
    );

    it("--quiet --env keeps stdout the same and writes DATABASE_URL_POOLED", async () => {
      const result = await runCli(["--quiet", "--env", ".env", "--region", "us-east-1"]);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(CONNECTION_STRING);
      expect(result.stderr).not.toContain("pooled");
      expect(assignments().slice(0, 2)).toEqual([
        `DATABASE_URL="${CONNECTION_STRING}"`,
        `DATABASE_URL_POOLED="${POOLED_CONNECTION_STRING}"`,
      ]);
    });

    it("--copy copies the direct connection string", async () => {
      const result = await runCli(["--copy", "--region", "us-east-1"], helperEnv());
      expect(result.exitCode).toBe(0);
      expect(helperCalls()).toEqual([
        expect.objectContaining({ kind: "copy", input: CONNECTION_STRING }),
      ]);
    });

    it("--env prints both strings when the file can no longer be written after the create", async () => {
      const result = await runCli(["--env", envPathLostDuringCreate(), "--region", "us-east-1"]);
      expect(result.exitCode).toBe(1);
      expect(result.stdout.split("\n").slice(0, 2)).toEqual([
        `Connection string: ${CONNECTION_STRING}`,
        `Pooled (use in your app): ${POOLED_CONNECTION_STRING}`,
      ]);
      expect(result.stderr).toContain("Failed to write environment variables to gone/.env");
    });

    it("--env --quiet prints only the direct string when the file can no longer be written after the create", async () => {
      const result = await runCli(["--quiet", "--env", envPathLostDuringCreate(), "--region", "us-east-1"]);
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toBe(CONNECTION_STRING);
      expect(result.stderr).not.toContain("not-a-real");
    });

    it("never sends it with an analytics event", async () => {
      const result = await runCli(["--json", "--env", ".env", "--region", "us-east-1"]);
      expect(result.exitCode).toBe(0);
      expect(analytics.length).toBeGreaterThan(0);
      for (const event of analytics) {
        const body = JSON.stringify(event);
        expect(body).not.toContain("not-a-real");
        expect(body).not.toContain("pooled.db.example.test");
      }
    });

    it("is the connection string, with no pooled field, when there is no direct one", async () => {
      returnConnectionString = false;
      const result = await runCli(["--json", "--env", ".env", "--region", "us-east-1"]);
      expect(result.exitCode).toBe(0);
      const json = JSON.parse(result.stdout);
      expect(json.connectionString).toBe(POOLED_CONNECTION_STRING);
      expect(json).not.toHaveProperty("pooledConnectionString");
      expect(json.nextStep).not.toContain("pooledConnectionString");
      expect(readEnv()).not.toContain("DATABASE_URL_POOLED");

      const plain = await runCli(["--region", "us-east-1"]);
      expect(plain.stdout.split("\n")).toHaveLength(3);
      expect(plain.stdout).not.toContain("Pooled (use in your app)");
    });
  });

  describe.each([
    ["no pooled endpoint", undefined],
    ["an empty pooled string", ""],
    ["a blank pooled string", "  "],
    ["a pooled value that is not a string", 42],
    ["a null pooled string", null],
  ])("from a service that returns %s", (_label, pooled) => {
    beforeEach(() => {
      servicePooledConnectionString = pooled;
    });

    it("creates the database and leaves the pooled field, key and line out", async () => {
      const result = await runCli(["--json", "--env", ".env", "--region", "us-east-1"]);
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe("");
      const json = JSON.parse(result.stdout);
      expect(json).toMatchObject({ success: true, connectionString: CONNECTION_STRING });
      expect(json).not.toHaveProperty("pooledConnectionString");
      expect(json.nextStep).toBe(
        `Show the user userMessage word for word in a private reply. Do not paste the connection string or password into chat. Ask the user to claim the database for free before deploying or sharing the app. Otherwise it will be deleted at ${json.deletionDate}. Send them the full claim URL ${json.claimUrl}`
      );
      // No pooled URL is made up from the direct one.
      expect(result.stdout).not.toContain("pooled");
      expect(readEnv()).not.toContain("POOLED");
      expect(assignments()).toEqual([
        `DATABASE_URL="${CONNECTION_STRING}"`,
        expect.stringMatching(/^CLAIM_URL="/),
        expect.stringMatching(/^DATABASE_EXPIRES_AT="/),
      ]);

      const plain = await runCli(["--region", "us-east-1"]);
      expect(plain.exitCode).toBe(0);
      expect(plain.stdout.split("\n")).toHaveLength(3);
      expect(plain.stdout.toLowerCase()).not.toContain("pooled");

      const env = await runCli(["--env", ".env.local", "--region", "us-east-1"]);
      expect(env.stdout.split("\n")[0]).toBe(
        "Wrote DATABASE_URL, CLAIM_URL and DATABASE_EXPIRES_AT to .env.local"
      );
    });
  });

  describe("an existing DATABASE_URL_POOLED when the service returns no pooled string", () => {
    const EXISTING = 'DATABASE_URL="postgresql://old"\nDATABASE_URL_POOLED="postgresql://old-pooled"\n';

    beforeEach(() => {
      fs.writeFileSync(path.join(workDir, ".env"), EXISTING);
    });

    it.each([
      { flags: [], stdout: "Wrote DATABASE_URL, CLAIM_URL and DATABASE_EXPIRES_AT to .env (replaced the existing DATABASE_URL)" },
      { flags: ["--quiet"], stdout: CONNECTION_STRING },
      { flags: ["--json"], stdout: undefined },
    ])("$flags --env leaves it unchanged and says on stderr that it is another database's", async ({ flags, stdout }) => {
      const result = await runCli([...flags, "--env", ".env", "--region", "us-east-1"]);

      expect(result.exitCode).toBe(0);
      expect(result.stderr.split("\n")).toContain(STALE_NOTE);
      if (stdout === undefined) {
        expect(JSON.parse(result.stdout)).toMatchObject({
          success: true,
          connectionString: CONNECTION_STRING,
        });
      } else {
        expect(result.stdout.split("\n")[0]).toBe(stdout);
      }
      expect(assignments().slice(0, 2)).toEqual([
        `DATABASE_URL="${CONNECTION_STRING}"`,
        'DATABASE_URL_POOLED="postgresql://old-pooled"',
      ]);
    });

    it("says the same when only a pooled string is returned and DATABASE_URL holds it", async () => {
      returnConnectionString = false;
      servicePooledConnectionString = POOLED_CONNECTION_STRING;
      const result = await runCli(["--env", ".env", "--region", "us-east-1"]);

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe(STALE_NOTE);
      expect(result.stdout.split("\n")[0]).toBe(
        "Wrote DATABASE_URL, CLAIM_URL and DATABASE_EXPIRES_AT to .env (replaced the existing DATABASE_URL)"
      );
      expect(assignments().slice(0, 2)).toEqual([
        `DATABASE_URL="${POOLED_CONNECTION_STRING}"`,
        'DATABASE_URL_POOLED="postgresql://old-pooled"',
      ]);
    });

    it("says only that DATABASE_URL was kept when no connection string came back either", async () => {
      returnConnectionString = false;
      const result = await runCli(["--env", ".env", "--region", "us-east-1"]);

      expect(result.exitCode).toBe(0);
      expect(result.stderr.split("\n")).toEqual([
        "No connection string was returned, so the existing DATABASE_URL in .env was left unchanged. CLAIM_URL and DATABASE_EXPIRES_AT are for the new database, not for that DATABASE_URL.",
        "Warning: The database was created but the service returned no connection string. Use the claim URL to claim this database and get its connection string. Running create-db again creates another database.",
      ]);
      expect(readEnv().startsWith(EXISTING)).toBe(true);
    });
  });
});
