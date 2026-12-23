import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { execa } from "execa";
import fs from "fs";
import http from "http";
import net, { type AddressInfo } from "net";
import { stripVTControlCharacters } from "node:util";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";

import { startFakePostgres, type FakeBehavior, type FakePostgres } from "./fake-postgres.js";

// Runs the built CLI against a local stand-in for the create service and a
// local stand-in for the new database, so no real database is created and
// nothing leaves 127.0.0.1.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, "../dist/cli.mjs");

const PROJECT_ID = "proj_local_test";
const CLAIM_ORIGIN = "https://claim.example.test";
const DELETION_DATE = "2026-12-24T10:00:00Z";
// The spinner animates the dots at the end of its text itself.
const WAITING = "Waiting for the database to accept connections";

type AnalyticsEvent = { eventName: string; properties: Record<string, unknown> };

let service: http.Server;
let serviceUrl: string;
let analytics: AnalyticsEvent[] = [];
let workDir: string;
let direct: FakePostgres;
let pooled: FakePostgres | undefined;
let directBehavior: (connection: number) => FakeBehavior;
let pooledBehavior: (connection: number) => FakeBehavior;
/** Sent as the direct connection string instead of the stand-in database's. */
let directOverride: string | undefined;
let withPooled = false;

beforeAll(async () => {
  service = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const json = (status: number, data: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(data));
      };
      if (req.url === "/health") return json(200, {});
      if (req.url === "/regions") {
        return json(200, [{ id: "us-east-1", name: "US East (N. Virginia)", status: "available" }]);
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
                  endpoints: {
                    direct: {
                      connectionString: directOverride ?? direct.url({ sslmode: "disable" }),
                    },
                    ...(withPooled
                      ? { pooled: { connectionString: pooled!.url({ sslmode: "disable" }) } }
                      : {}),
                  },
                },
              ],
            },
          },
          deletionDate: DELETION_DATE,
        });
      }
      json(404, { error: "not found" });
    });
  });
  await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
  serviceUrl = `http://127.0.0.1:${(service.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => service.close(() => resolve()));
});

beforeEach(async () => {
  analytics = [];
  directBehavior = () => "ready";
  pooledBehavior = () => "ready";
  directOverride = undefined;
  withPooled = false;
  direct = await startFakePostgres({ behavior: (n) => directBehavior(n) });
  pooled = await startFakePostgres({
    password: "not-a-real-pooled-secret",
    behavior: (n) => pooledBehavior(n),
  });
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), "create-db-wait-"));
});

afterEach(async () => {
  await direct.close();
  await pooled?.close();
  fs.rmSync(workDir, { recursive: true, force: true });
});

/** Run the CLI with a clean environment; the wait is on, as it is for a user. */
const runCli = (args: string[], env: Record<string, string> = {}) =>
  execa("node", [CLI_PATH, ...args, "--region", "us-east-1"], {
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
    timeout: 20000,
  });

/** A terminal, so the CLI prints the spinner and the boxed result. */
function terminalEnv() {
  const shim = path.join(workDir, "terminal.cjs");
  fs.writeFileSync(
    shim,
    `
    process.stdin.isTTY = process.stdout.isTTY = true;
    process.stdout.getColorDepth = require("node:tty").WriteStream.prototype.getColorDepth;
  `
  );
  return { NODE_OPTIONS: `--require="${shim}"` };
}

const event = (name: string) => analytics.find((entry) => entry.eventName === name);
const waitEvent = () => event("create_db:database_wait_finished");

/** A new database, as measured: it turns connections away, then answers. */
const startsAfter = (failed: number) => (connection: number) =>
  connection <= failed ? ("starting" as const) : ("ready" as const);

async function closedPort() {
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

describe("create waits until the database accepts a connection", () => {
  it("returns ready: true once the database answers, after it turned connections away", async () => {
    directBehavior = startsAfter(2);

    const result = await runCli(["--json"]);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    const output = JSON.parse(result.stdout);
    expect(output).toMatchObject({ success: true, ready: true, projectId: PROJECT_ID });
    expect(output).not.toHaveProperty("pooledReady");
    expect(output).not.toHaveProperty("warnings");
    expect(Object.keys(output).slice(0, 4)).toEqual([
      "success",
      "connectionString",
      "ready",
      "claimUrl",
    ]);
    // Two refused attempts, then the one that ran the query and said goodbye.
    expect(direct).toMatchObject({ connections: 3, queries: 1, terminated: 1 });
    expect(waitEvent()?.properties).toMatchObject({
      "project-id": PROJECT_ID,
      "wait-outcome": "ready",
      "wait-cap-ms": 30_000,
      "direct-wait-outcome": "ready",
      "direct-wait-attempts": 3,
      "direct-wait-last-failure": "server_error",
    });
    expect(waitEvent()!.properties["wait-ms"]).toEqual(expect.any(Number));
  });

  it("waits for the pooled connection string too", async () => {
    withPooled = true;
    pooledBehavior = startsAfter(3);

    const result = await runCli(["--json"]);

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ ready: true, pooledReady: true });
    expect(direct).toMatchObject({ connections: 1, queries: 1 });
    expect(pooled).toMatchObject({ connections: 4, queries: 1 });
    expect(waitEvent()?.properties).toMatchObject({
      "wait-outcome": "ready",
      "direct-wait-attempts": 1,
      "pooled-wait-outcome": "ready",
      "pooled-wait-attempts": 4,
    });
  });

  it("never sends a connection string, a password or the database's host in an event", async () => {
    withPooled = true;
    directBehavior = startsAfter(1);

    await runCli(["--json"]);

    const sent = JSON.stringify(analytics);
    expect(sent).toContain("create_db:database_wait_finished");
    expect(sent).not.toContain("postgresql://");
    expect(sent).not.toContain("not-a-real");
    expect(sent).not.toContain(String(direct.port));
    expect(sent).not.toContain(String(pooled!.port));
  });

  it("prints the same plain output as without the wait when the database is ready", async () => {
    withPooled = true;
    directBehavior = startsAfter(1);

    const waited = await runCli([]);
    const skipped = await runCli(["--no-wait"]);

    expect(waited.exitCode).toBe(0);
    expect(waited.stdout).toBe(skipped.stdout);
    expect(waited.stderr).toBe("");
    expect(skipped.stderr).toBe("");
    expect(waited.stdout).toContain(`Connection string: ${direct.url({ sslmode: "disable" })}`);
  });

  it.each([
    ["--quiet", ["--quiet"]],
    ["--env", ["--env", ".env"]],
  ])("prints the same %s output as without the wait when the database is ready", async (_name, flags) => {
    const waited = await runCli(flags);
    const envFile = () => fs.readFileSync(path.join(workDir, ".env"), "utf8");
    const waitedFile = flags.includes("--env") ? envFile() : "";
    if (flags.includes("--env")) fs.rmSync(path.join(workDir, ".env"));
    const skipped = await runCli([...flags, "--no-wait"]);

    expect(waited.exitCode).toBe(0);
    expect(waited.stdout).toBe(skipped.stdout);
    expect(waited.stderr).toBe(skipped.stderr);
    if (flags.includes("--env")) expect(waitedFile).toBe(envFile());
    expect(direct.queries).toBe(1);
  });

  it("shows that it is waiting in a terminal, and the usual result after", async () => {
    directBehavior = startsAfter(3);

    const result = await runCli([], terminalEnv());

    expect(result.exitCode).toBe(0);
    const stdout = stripVTControlCharacters(result.stdout);
    expect(stdout).toContain(WAITING);
    expect(stdout).toContain("Database created successfully!");
    expect(stdout).toContain("Connection String:");
    expect(result.stderr).toBe("");
  });
});

describe("create without the wait", () => {
  it.each([
    ["--no-wait", ["--no-wait"], {}],
    ["--wait=false", ["--wait=false"], {}],
    ["CREATE_DB_WAIT_MS=0", [], { CREATE_DB_WAIT_MS: "0" }],
  ])("%s returns at once: no connection, no ready field, no wait event", async (_name, flags, env) => {
    withPooled = true;
    directBehavior = () => "starting";

    const result = await runCli(["--json", ...flags], env);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    const output = JSON.parse(result.stdout);
    expect(output).not.toHaveProperty("ready");
    expect(output).not.toHaveProperty("pooledReady");
    expect(output).not.toHaveProperty("warnings");
    expect(Object.keys(output)).toEqual([
      "success",
      "connectionString",
      "pooledConnectionString",
      "claimUrl",
      "deletionDate",
      "region",
      "name",
      "projectId",
      "agentGuidance",
      "userMessage",
      "nextStep",
      "finalStep",
    ]);
    expect(direct.connections).toBe(0);
    expect(pooled!.connections).toBe(0);
    expect(waitEvent()).toBeUndefined();
    expect(event("create_db:database_created")).toBeDefined();
  });

  it("records whether --no-wait was passed", async () => {
    await runCli(["--json", "--no-wait"]);
    expect(event("create_db:cli_command_ran")?.properties).toMatchObject({
      "has-no-wait-flag": true,
    });

    analytics = [];
    await runCli(["--json"]);
    expect(event("create_db:cli_command_ran")?.properties).toMatchObject({
      "has-no-wait-flag": false,
    });
  });

  it("adds only ready to the JSON output of a create that waited", async () => {
    const waited = JSON.parse((await runCli(["--json"])).stdout);
    const skipped = JSON.parse((await runCli(["--json", "--no-wait"])).stdout);

    const { ready, ...rest } = waited;
    expect(ready).toBe(true);
    expect(rest).toEqual(skipped);
  });

  it("does not show the waiting text in a terminal", async () => {
    const result = await runCli(["--no-wait"], terminalEnv());

    expect(result.exitCode).toBe(0);
    expect(stripVTControlCharacters(result.stdout)).not.toContain(WAITING);
    expect(direct.connections).toBe(0);
  });
});

describe("create when the database does not answer in time", () => {
  const NOT_READY =
    "Warning: The database was created but did not accept a connection within 600 ms. It may need a few more seconds: retry the connection instead of creating another database.";

  it("still exits with 0 and returns everything, with ready: false and a warning", async () => {
    directBehavior = () => "starting";
    const started = performance.now();

    const result = await runCli(["--json"], { CREATE_DB_WAIT_MS: "600" });

    expect(result.exitCode).toBe(0);
    expect(performance.now() - started).toBeLessThan(6000);
    const output = JSON.parse(result.stdout);
    expect(output).toMatchObject({
      success: true,
      connectionString: direct.url({ sslmode: "disable" }),
      ready: false,
      claimUrl: expect.stringContaining(PROJECT_ID),
      deletionDate: DELETION_DATE,
      warnings: [{ code: "database_not_ready", message: NOT_READY.replace("Warning: ", "") }],
    });
    expect(result.stderr).toBe(NOT_READY);
    expect(direct.queries).toBe(0);
    expect(waitEvent()?.properties).toMatchObject({
      "wait-outcome": "timeout",
      "wait-cap-ms": 600,
    });
    const waitMs = waitEvent()!.properties["wait-ms"] as number;
    expect(waitMs).toBeGreaterThanOrEqual(600);
    expect(waitMs).toBeLessThan(3000);
  });

  it("gives up on a connection that never answers and exits without hanging", async () => {
    directBehavior = () => "hang";
    const started = performance.now();

    const result = await runCli(["--json"], { CREATE_DB_WAIT_MS: "500" });

    expect(result.exitCode).toBe(0);
    expect(performance.now() - started).toBeLessThan(6000);
    expect(JSON.parse(result.stdout)).toMatchObject({ success: true, ready: false });
    expect(waitEvent()?.properties).toMatchObject({
      "wait-outcome": "timeout",
      "direct-wait-last-failure": "timeout",
    });
  });

  it("says which connection string is not ready when only the pooled one is not", async () => {
    withPooled = true;
    pooledBehavior = () => "starting";

    const result = await runCli(["--json"], { CREATE_DB_WAIT_MS: "600" });

    expect(result.exitCode).toBe(0);
    const output = JSON.parse(result.stdout);
    expect(output).toMatchObject({ ready: true, pooledReady: false });
    expect(output.warnings).toEqual([
      {
        code: "database_not_ready",
        message:
          "The pooled connection string did not accept a connection within 600 ms; the direct one did. Retry it in a few seconds, or use the direct connection string until then.",
      },
    ]);
    expect(Object.keys(output).slice(0, 6)).toEqual([
      "success",
      "connectionString",
      "pooledConnectionString",
      "ready",
      "pooledReady",
      "claimUrl",
    ]);
  });

  it("prints the usual plain output on stdout and one warning line on stderr", async () => {
    directBehavior = () => "starting";

    const late = await runCli([], { CREATE_DB_WAIT_MS: "600" });
    const skipped = await runCli(["--no-wait"]);

    expect(late.exitCode).toBe(0);
    expect(late.stdout).toBe(skipped.stdout);
    expect(late.stderr).toBe(NOT_READY);
  });

  it("keeps stdout for the connection string with --quiet", async () => {
    directBehavior = () => "starting";

    const result = await runCli(["--quiet"], { CREATE_DB_WAIT_MS: "600" });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(direct.url({ sslmode: "disable" }));
    expect(result.stderr.split("\n")).toContain(NOT_READY);
  });

  it("still writes the env file with --env", async () => {
    directBehavior = () => "starting";

    const result = await runCli(["--env", ".env"], { CREATE_DB_WAIT_MS: "600" });

    expect(result.exitCode).toBe(0);
    expect(fs.readFileSync(path.join(workDir, ".env"), "utf8")).toContain(
      `DATABASE_URL="${direct.url({ sslmode: "disable" })}"`
    );
    expect(result.stderr).toBe(NOT_READY);
  });

  it("prints the result and the warning in a terminal", async () => {
    directBehavior = () => "starting";

    const result = await runCli([], { ...terminalEnv(), CREATE_DB_WAIT_MS: "600" });

    expect(result.exitCode).toBe(0);
    const stdout = stripVTControlCharacters(result.stdout);
    expect(stdout).toContain("Database created successfully!");
    expect(stdout).toContain("Connection String:");
    expect(stripVTControlCharacters(result.stderr)).toBe(NOT_READY);
  });

  it("says so when this machine cannot reach the database, without waiting out the limit", async () => {
    const port = await closedPort();
    directOverride = `postgresql://user:not-a-real-secret@127.0.0.1:${port}/postgres?sslmode=disable`;
    const started = performance.now();

    const result = await runCli(["--json"]);

    expect(result.exitCode).toBe(0);
    // Two refused connections 250 ms apart, far below the 30 s limit.
    expect(performance.now() - started).toBeLessThan(6000);
    const warning = `Could not reach 127.0.0.1:${port} from this machine (ECONNREFUSED), so the new database was not checked. It was created: if this network blocks that port, connect from one that allows it.`;
    expect(JSON.parse(result.stdout)).toMatchObject({
      success: true,
      ready: false,
      warnings: [{ code: "database_unreachable", message: warning }],
    });
    expect(result.stderr).toBe(`Warning: ${warning}`);
    expect(result.stderr).not.toContain("not-a-real-secret");
    expect(waitEvent()?.properties).toMatchObject({
      "wait-outcome": "unreachable",
      "direct-wait-attempts": 2,
      "direct-wait-last-failure": "ECONNREFUSED",
    });
  });
});

describe("create() from the built package", () => {
  /** Call create() and let the process end on its own: no process.exit. */
  const runCreate = (env: Record<string, string> = {}) => {
    const script = path.join(workDir, "create.mjs");
    fs.writeFileSync(
      script,
      `
      import { create } from ${JSON.stringify(path.resolve(__dirname, "../dist/index.mjs"))};
      const result = await create({ region: "us-east-1" });
      console.log(JSON.stringify({ success: result.success, ready: result.ready }));
    `
    );
    return execa("node", [script], {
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
      timeout: 20000,
    });
  };

  it("resolves once the database answers and leaves nothing that keeps the process alive", async () => {
    directBehavior = startsAfter(2);
    const started = performance.now();

    const result = await runCreate();

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ success: true, ready: true });
    expect(performance.now() - started).toBeLessThan(5000);
    expect(direct).toMatchObject({ connections: 3, queries: 1, terminated: 1 });
    expect(direct.openSockets()).toBe(0);
  });

  it("leaves no socket or timer behind when the database never answers", async () => {
    directBehavior = () => "hang";
    const started = performance.now();

    const result = await runCreate({ CREATE_DB_WAIT_MS: "500" });

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ success: true, ready: false });
    expect(performance.now() - started).toBeLessThan(5000);
    expect(direct.openSockets()).toBe(0);
  });
});

describe("help", () => {
  it.each([["--help"], ["create", "--help"]])("lists --no-wait and explains the wait (%s)", async (...args) => {
    const result = await execa("node", [CLI_PATH, ...args], { reject: false });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(
      /--no-wait\s+Return as soon as the database is created, without\s+waiting\s+until it accepts a connection/
    );
    expect(result.stdout).toContain("Waiting for the database:");
    expect(result.stdout).toContain("--no-wait or CREATE_DB_WAIT_MS=0");
    // The wait is the default, so only the flag that turns it off is listed.
    expect(result.stdout).not.toMatch(/^\s+--wait\b/m);
    expect(result.stdout).not.toContain("Negat");
  });
});
