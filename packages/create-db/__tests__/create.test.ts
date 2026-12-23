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
// real database is created. The CLI runs with a clean environment, so
// production URLs from CI can never leak into these tests.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, "../dist/cli.mjs");

const PROJECT_ID = "proj_local_test";
const CONNECTION_STRING =
  "postgresql://user:not-a-real-secret@db.example.test:5432/postgres";
const CLAIM_ORIGIN = "https://claim.example.test";

let server: http.Server;
let serviceUrl: string;
let workDir: string;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };

    if (req.url === "/health") return json(200, { status: "ok" });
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
      return json(202, { status: "queued" });
    }
    if (req.url === "/create" && req.method === "POST") {
      return json(201, {
        data: {
          id: PROJECT_ID,
          database: {
            name: "db",
            region: { id: "us-east-1" },
            connections: [
              {
                endpoints: {
                  direct: { connectionString: CONNECTION_STRING },
                },
              },
            ],
          },
        },
      });
    }
    json(404, { error: "not found" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  serviceUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), "create-db-cli-"));
});

afterEach(() => {
  fs.rmSync(workDir, { recursive: true, force: true });
});

// Mock IP geolocation and hold the first stdout write past the handler's
// return. A premature process.exit() would lose the result on a slow pipe.
const cliSetup = `data:text/javascript,${encodeURIComponent(`
  const request = globalThis.fetch;
  globalThis.fetch = (url, options) => url === "https://ipapi.co/json/"
    ? Promise.resolve(Response.json({ latitude: 38.9, longitude: -77 }))
    : request(url, options);
  const write = process.stdout.write;
  process.stdout.write = function (...args) {
    this.write = write;
    this.cork();
    setTimeout(() => this.uncork(), 30);
    return write.apply(this, args);
  };
`)}`;

/**
 * Run the CLI with a clean environment: no CI variables unless the test
 * passes them, and the create service pointed at the local stand-in.
 */
const runCli = (args: string[], env: Record<string, string> = {}) =>
  execa("node", ["--import", cliSetup, CLI_PATH, ...args], {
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

describe("CLI database creation", () => {
  it("creates database with default command", async () => {
    const result = await runCli([]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout.split("\n")).toEqual([
      `Connection string: ${CONNECTION_STRING}`,
      `Claim URL (give this to the user to keep the database): ${CLAIM_ORIGIN}/claim?projectID=${PROJECT_ID}&utm_source=create-db&utm_medium=cli&utm_content=default`,
      expect.stringMatching(/^Deleted at: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z \(in 72 h\) unless claimed$/),
    ]);
  });

  it("creates database with --json flag", async () => {
    const result = await runCli(["--json"]);
    expect(result.exitCode).toBe(0);
    // JSON should be in stdout
    const trimmed = result.stdout.trim();
    expect(trimmed).toMatch(/^\s*\{/);
    const parsed = JSON.parse(trimmed);
    expect(parsed).toHaveProperty("success");
    expect(parsed).toHaveProperty("connectionString");
    expect(parsed).toHaveProperty("claimUrl");
    expect(parsed.success).toBe(true);
  });

  it("writes the env file and prints JSON with --json --env", async () => {
    const envPath = path.join(workDir, ".env");
    const result = await runCli(["--json", "--env", envPath]);
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout.trim());
    expect(parsed.success).toBe(true);
    expect(parsed.nextStep).toContain(parsed.claimUrl);
    expect(parsed.finalStep.endsWith(parsed.claimUrl)).toBe(true);

    const content = fs.readFileSync(envPath, "utf8");
    expect(content).toContain(`CLAIM_URL="${parsed.claimUrl}"`);
    expect(content).toContain("DATABASE_URL=");
  });

  it("lists regions with regions command", async () => {
    const result = await runCli(["regions"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Available Prisma Postgres regions");
  });

  it("lists regions as JSON with regions --json", async () => {
    const result = await runCli(["regions", "--json"]);
    expect(result.exitCode).toBe(0);
    const trimmed = result.stdout.trim();
    expect(trimmed).toMatch(/^\s*\[/);
    const parsed = JSON.parse(trimmed);
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed.length).toBeGreaterThan(0);
    expect(parsed[0]).toHaveProperty("id");
    expect(parsed[0]).toHaveProperty("status");
  });
});
