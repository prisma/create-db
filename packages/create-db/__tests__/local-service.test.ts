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

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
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
        analytics.push(JSON.parse(body));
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

describe("claim link handoff", () => {
  it.each([{ flags: [] }, { flags: ["--env", ".env.local"] }])(
    "returns the claim URL without prompting in a terminal (%j)",
    async ({ flags }) => {
      const ttyShim = path.join(workDir, "terminal.cjs");
      fs.writeFileSync(ttyShim, "process.stdin.isTTY = process.stdout.isTTY = true;");
      const result = await runCli([...flags, "--region", "us-east-1"], {
        NODE_OPTIONS: `--require="${ttyShim}"`,
      });
      expect(result.exitCode).toBe(0);
      const output = result.stdout + result.stderr;
      expect(output).toContain(`${CLAIM_ORIGIN}/claim?projectID=${PROJECT_ID}`);
      expect(output).not.toContain(PROMPT_TEXT);
    }
  );

  it.each([
    ["no CI", {}],
    ["CI=true", { CI: "true" }],
    ["GITHUB_ACTIONS=true", { GITHUB_ACTIONS: "true" }],
  ])("default output (%s)", async (_label, env) => {
    const result = await runCli(["--region", "us-east-1"], env);
    expect(result.exitCode).toBe(0);
    expect(result.stdout + result.stderr).toContain(
      "Database created successfully!"
    );
    expect(result.stdout + result.stderr).toContain(
      `${CLAIM_ORIGIN}/claim?projectID=${PROJECT_ID}`
    );
    expect(result.stdout + result.stderr).not.toContain(PROMPT_TEXT);
  });

  it("--json", async () => {
    const result = await runCli(["--json", "--region", "us-east-1"]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).not.toContain(PROMPT_TEXT);
    const json = JSON.parse(result.stdout);
    expect(json.success).toBe(true);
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
