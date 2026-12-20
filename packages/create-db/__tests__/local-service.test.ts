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
let createRequests = 0;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const json = (status: number, data: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(data));
      };

      if (req.url === "/health") return json(healthStatus, {});
      if (req.url === "/regions") {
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
        return json(201, {
          data: {
            id: PROJECT_ID,
            database: {
              name: "db",
              region: { id: "us-east-1" },
              connections: [
                {
                  endpoints: returnConnectionString
                    ? { direct: { connectionString: CONNECTION_STRING } }
                    : {},
                },
              ],
            },
          },
        });
      }
      json(404, { error: "not found" });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  serviceUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  analytics = [];
  returnConnectionString = true;
  healthStatus = 200;
  createRequests = 0;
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
      ...env,
    },
    reject: false,
    timeout: 15000,
  });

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

describe("service errors", () => {
  it.each([false, true])(
    "flushes the offline message to a slow stderr pipe (terminal: %s)",
    async (terminal) => {
      healthStatus = 503;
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
      const options = terminal ? terminalEnv().NODE_OPTIONS : "";
      const result = await runCli(["--region", "us-east-1"], {
        NODE_OPTIONS: `${options} --require="${shim}"`,
      });
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("Cannot reach");
      expect(result.stderr).toContain("https://www.prisma-status.com/");
      expect(createRequests).toBe(0);
    }
  );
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
      "Wrote DATABASE_URL and CLAIM_URL to .env.local"
    );
    expect(result.stdout + result.stderr).not.toContain(PROMPT_TEXT);
  });

  it("--env says when it replaced an existing DATABASE_URL", async () => {
    fs.writeFileSync(path.join(workDir, ".env"), 'DATABASE_URL="postgresql://old"\n');

    const result = await runCli(["--env", ".env", "--region", "us-east-1"]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(
      "Wrote DATABASE_URL and CLAIM_URL to .env (replaced the existing DATABASE_URL)"
    );
    const content = fs.readFileSync(path.join(workDir, ".env"), "utf8");
    expect(content.match(/^DATABASE_URL=/gm)).toHaveLength(1);
    expect(content).toContain(`DATABASE_URL="${CONNECTION_STRING}"`);
  });

  it("--env says DATABASE_URL was left unchanged when no connection string came back", async () => {
    returnConnectionString = false;
    fs.writeFileSync(path.join(workDir, ".env"), 'DATABASE_URL="postgresql://good"\n');

    const result = await runCli(["--env", ".env", "--region", "us-east-1"]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Wrote CLAIM_URL to .env");
    expect(result.stdout).not.toContain("Wrote DATABASE_URL");
    expect(result.stderr).toContain("the existing DATABASE_URL in .env was left unchanged");
    expect(fs.readFileSync(path.join(workDir, ".env"), "utf8")).toContain(
      'DATABASE_URL="postgresql://good"'
    );
  });

  it("--env prints the connection string and claim URL when the file cannot be written", async () => {
    const result = await runCli(["--env", "missing-dir/.env", "--region", "us-east-1"]);

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain(CONNECTION_STRING);
    expect(result.stdout).toContain(CLAIM_ORIGIN);
    expect(result.stderr).toContain("Failed to write environment variables to missing-dir/.env");
  });

  it("--env --quiet prints the connection string when the file cannot be written", async () => {
    const result = await runCli(["--quiet", "--env", "missing-dir/.env", "--region", "us-east-1"]);

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe(CONNECTION_STRING);
    expect(result.stderr).toContain(CLAIM_ORIGIN);
    expect(result.stderr).toContain("Failed to write environment variables");
  });

  it("--quiet", async () => {
    const result = await runCli(["--quiet", "--region", "us-east-1"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(CONNECTION_STRING);
    expect(result.stderr).not.toContain("npx skills");
    expect(result.stderr).not.toContain(PROMPT_TEXT);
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
