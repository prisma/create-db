import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execa } from "execa";
import { spawnSync } from "child_process";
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
/** Leave the create request without an answer, as while the database is being created. */
let holdCreate = false;
let createRequests = 0;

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
        createRequests += 1;
        if (holdCreate) return;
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
  service.closeAllConnections();
  await new Promise<void>((resolve) => service.close(() => resolve()));
});

beforeEach(async () => {
  analytics = [];
  directBehavior = () => "ready";
  pooledBehavior = () => "ready";
  directOverride = undefined;
  withPooled = false;
  holdCreate = false;
  createRequests = 0;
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

const POOLED_NOT_READY =
  "The pooled connection string does not accept connections yet; the direct one does. It usually needs up to 20 more seconds: retry it, or use the direct connection string until then. Do not create another database.";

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
    expect(Object.keys(output).slice(0, 5)).toEqual([
      "readFirst",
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

  it("returns both as ready when the pooled connection string answers soon after the direct one", async () => {
    withPooled = true;
    pooledBehavior = startsAfter(1);

    const result = await runCli(["--json"]);

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ ready: true, pooledReady: true });
    expect(direct).toMatchObject({ connections: 1, queries: 1 });
    expect(pooled).toMatchObject({ connections: 2, queries: 1 });
    expect(waitEvent()?.properties).toMatchObject({
      "wait-outcome": "ready",
      "direct-wait-attempts": 1,
      "pooled-wait-outcome": "ready",
      "pooled-wait-attempts": 2,
    });
  });

  it.each(["starting", "hang"] as const)(
    "returns once the direct connection works and says that the pooled one is not ready yet (%s)",
    async (behavior) => {
      withPooled = true;
      pooledBehavior = () => behavior;

      const result = await runCli(["--json"]);

      expect(result.exitCode).toBe(0);
      const output = JSON.parse(result.stdout);
      expect(output).toMatchObject({
        success: true,
        ready: true,
        pooledReady: false,
        warnings: [{ code: "pooled_not_ready", message: POOLED_NOT_READY }],
      });
      expect(output.nextStep).toContain("pooledConnectionString does not accept connections yet");
      expect(result.stderr).toBe(`Warning: ${POOLED_NOT_READY}`);
      const event = waitEvent()!.properties;
      expect(event).toMatchObject({
        "wait-outcome": "pending",
        "direct-wait-outcome": "ready",
        "pooled-wait-outcome": "pending",
      });
      expect(event["wait-ms"]).toBeGreaterThanOrEqual(1000);
      expect(event["wait-ms"]).toBeLessThan(5000);
    }
  );

  it("says so in the plain output too: the result on stdout, one line on stderr", async () => {
    withPooled = true;
    pooledBehavior = () => "starting";

    const result = await runCli([]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(pooled!.url({ sslmode: "disable" }));
    expect(result.stdout).not.toContain("Warning");
    expect(result.stderr).toBe(`Warning: ${POOLED_NOT_READY}`);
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
      "readFirst",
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
    expect(output.userMessage).toMatch(/^Your Prisma Postgres database was created: free/);
    expect(output.nextStep).toContain("The connection has not been confirmed yet: read warnings");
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
    expect(Object.keys(output).slice(0, 7)).toEqual([
      "readFirst",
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

describe.skipIf(process.platform === "win32")("create stopped by a signal during the wait", () => {
  const STOPPED =
    "The wait was stopped before the database accepted a connection. It was created and may need a few more seconds: retry the connection instead of creating another database.";
  const STOPPED_POOLED =
    "The wait was stopped before the pooled connection string accepted a connection; the direct one did. Retry it in a few seconds, or use the direct connection string until then.";
  const SIGNALS = [
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const;
  type Signal = (typeof SIGNALS)[number][0];

  const until = (condition: () => boolean) =>
    vi.waitFor(() => expect(condition()).toBe(true), { timeout: 10_000, interval: 10 });

  /**
   * Run the CLI against a database that never answers, send the signals once
   * the wait has opened its first connection, and time the exit from there.
   * The limit stays at its 30 s default, so a run that ends sooner was stopped.
   */
  async function stopDuringWait(
    args: string[],
    signals: Signal[],
    env: Record<string, string> = {},
    waiting: () => boolean = () => direct.connections >= 1
  ) {
    const child = runCli(args, env);
    await until(waiting);
    const sentAt = performance.now();
    for (const signal of signals) child.kill(signal);
    const result = await child;
    return { result, ms: performance.now() - sentAt };
  }

  /** Clipboard and browser helpers that leave a file behind when they run. */
  function helperEnv() {
    const bin = path.join(workDir, "bin");
    fs.mkdirSync(bin, { recursive: true });
    const write = (name: string, mark: string) =>
      fs.writeFileSync(
        path.join(bin, name),
        `#!/bin/sh\ncat > /dev/null\ntouch "${path.join(workDir, mark)}"\n`,
        { mode: 0o755 }
      );
    for (const name of ["wl-copy", "xclip", "xsel", "pbcopy"]) write(name, "copied");
    for (const name of ["xdg-open", "open"]) write(name, "opened");
    return { PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}` };
  }
  const helperRan = (mark: "copied" | "opened") => fs.existsSync(path.join(workDir, mark));

  /** Record how many SIGINT and SIGTERM listeners the CLI had, at most and when it exited. */
  function listenerLogEnv() {
    const shim = path.join(workDir, "listeners.cjs");
    const log = path.join(workDir, "listeners.json");
    fs.writeFileSync(
      shim,
      `
      const count = () => process.listenerCount("SIGINT") + process.listenerCount("SIGTERM");
      let most = 0;
      setInterval(() => (most = Math.max(most, count())), 5).unref();
      process.on("exit", () =>
        require("node:fs").writeFileSync(${JSON.stringify(log)}, JSON.stringify({ most, atExit: count() }))
      );
    `
    );
    return {
      env: { NODE_OPTIONS: `--require="${shim}"` },
      read: () => JSON.parse(fs.readFileSync(log, "utf8")) as { most: number; atExit: number },
    };
  }

  beforeEach(() => {
    directBehavior = () => "hang";
  });

  it.each(SIGNALS)(
    "%s: prints the complete --json result, with ready: false and a warning, then exits with %i",
    async (signal, code) => {
      const { result, ms } = await stopDuringWait(["--json"], [signal]);

      expect(result.exitCode).toBe(code);
      expect(result.signal).toBeUndefined();
      expect(ms).toBeLessThan(2000);
      // One JSON object and nothing else on stdout.
      const output = JSON.parse(result.stdout);
      expect(output).toMatchObject({
        success: true,
        connectionString: direct.url({ sslmode: "disable" }),
        ready: false,
        claimUrl: expect.stringContaining(PROJECT_ID),
        deletionDate: DELETION_DATE,
        projectId: PROJECT_ID,
        warnings: [{ code: "database_wait_interrupted", message: STOPPED }],
      });
      expect(Object.keys(output)).toEqual([
        "readFirst",
        "success",
        "connectionString",
        "ready",
        "claimUrl",
        "deletionDate",
        "region",
        "name",
        "projectId",
        "warnings",
        "agentGuidance",
        "userMessage",
        "nextStep",
        "finalStep",
      ]);
      expect(result.stderr).toBe(`Warning: ${STOPPED}`);
      expect(direct.queries).toBe(0);
      expect(waitEvent()?.properties).toMatchObject({
        "project-id": PROJECT_ID,
        "wait-outcome": "interrupted",
        "wait-cap-ms": 30_000,
        "direct-wait-outcome": "interrupted",
        "direct-wait-attempts": 1,
      });
      expect(waitEvent()!.properties["wait-ms"]).toBeLessThan(10_000);
    }
  );

  it.each(SIGNALS)(
    "%s: prints the usual plain output on stdout and one warning line on stderr",
    async (signal, code) => {
      const { result, ms } = await stopDuringWait([], [signal]);
      const skipped = await runCli(["--no-wait"]);

      expect(result.exitCode).toBe(code);
      expect(ms).toBeLessThan(2000);
      expect(result.stdout).toBe(skipped.stdout);
      expect(result.stdout).toContain(`Connection string: ${direct.url({ sslmode: "disable" })}`);
      expect(result.stdout).toContain("Claim URL");
      expect(result.stderr).toBe(`Warning: ${STOPPED}`);
    }
  );

  it.each(SIGNALS)(
    "%s: keeps stdout for the connection string with --quiet",
    async (signal, code) => {
      const { result, ms } = await stopDuringWait(["--quiet"], [signal]);
      const skipped = await runCli(["--quiet", "--no-wait"]);

      expect(result.exitCode).toBe(code);
      expect(ms).toBeLessThan(2000);
      expect(result.stdout).toBe(direct.url({ sslmode: "disable" }));
      expect(result.stderr).toBe(`${skipped.stderr}\nWarning: ${STOPPED}`);
    }
  );

  it.each(SIGNALS)(
    "%s: writes the env file with --env, as without the wait",
    async (signal, code) => {
      const envFile = path.join(workDir, ".env");
      const { result, ms } = await stopDuringWait(["--env", ".env"], [signal]);
      const written = fs.readFileSync(envFile, "utf8");
      fs.rmSync(envFile);
      const skipped = await runCli(["--env", ".env", "--no-wait"]);

      expect(result.exitCode).toBe(code);
      expect(ms).toBeLessThan(2000);
      expect(written).toBe(fs.readFileSync(envFile, "utf8"));
      expect(written).toContain(`DATABASE_URL="${direct.url({ sslmode: "disable" })}"`);
      expect(written).toContain("CLAIM_URL=");
      expect(written).toContain(`DATABASE_EXPIRES_AT="${DELETION_DATE}"`);
      expect(result.stdout).toBe(skipped.stdout);
      expect(result.stderr).toBe(`Warning: ${STOPPED}`);
    }
  );

  it.each(SIGNALS)(
    "%s: writes the env file and prints the JSON with --json --env",
    async (signal, code) => {
      withPooled = true;
      pooledBehavior = () => "hang";

      const { result } = await stopDuringWait(["--json", "--env", ".env"], [signal]);

      expect(result.exitCode).toBe(code);
      const output = JSON.parse(result.stdout);
      expect(output).toMatchObject({
        success: true,
        ready: false,
        pooledReady: false,
        warnings: [{ code: "database_wait_interrupted", message: STOPPED }],
      });
      const written = fs.readFileSync(path.join(workDir, ".env"), "utf8");
      expect(written).toContain(`DATABASE_URL="${output.connectionString}"`);
      expect(written).toContain(`DATABASE_URL_POOLED="${output.pooledConnectionString}"`);
      expect(written).toContain(`CLAIM_URL="${output.claimUrl}"`);
    }
  );

  it.each(SIGNALS)(
    "%s: prints the boxed result in a terminal, without a cancel line",
    async (signal, code) => {
      const { result, ms } = await stopDuringWait([], [signal], terminalEnv());

      expect(result.exitCode).toBe(code);
      expect(ms).toBeLessThan(2000);
      const stdout = stripVTControlCharacters(result.stdout);
      expect(stdout).toContain("Database created successfully!");
      expect(stdout.match(/Database created successfully!/g)).toHaveLength(1);
      expect(stdout).toContain("Connection String:");
      expect(stdout).toContain(direct.url({ sslmode: "disable" }));
      expect(stdout).toContain("Claim Your Database");
      expect(stdout).not.toMatch(/cancel/i);
      expect(stripVTControlCharacters(result.stderr)).toBe(`Warning: ${STOPPED}`);
    }
  );

  it("keeps ready: true for a direct connection string that had answered", async () => {
    withPooled = true;
    directBehavior = () => "ready";
    pooledBehavior = () => "hang";

    const { result } = await stopDuringWait(
      ["--json"],
      ["SIGTERM"],
      {},
      () => direct.queries === 1 && pooled!.connections >= 1
    );

    expect(result.exitCode).toBe(143);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ready: true,
      pooledReady: false,
      warnings: [{ code: "database_wait_interrupted", message: STOPPED_POOLED }],
    });
    expect(waitEvent()?.properties).toMatchObject({
      "wait-outcome": "interrupted",
      "direct-wait-outcome": "ready",
      "pooled-wait-outcome": "interrupted",
    });
  });

  it("stops between two attempts too, while the database turns connections away", async () => {
    directBehavior = () => "starting";

    const { result, ms } = await stopDuringWait(
      ["--json"],
      ["SIGINT"],
      {},
      () => direct.connections >= 2
    );

    expect(result.exitCode).toBe(130);
    expect(ms).toBeLessThan(2000);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ready: false,
      warnings: [{ code: "database_wait_interrupted" }],
    });
    expect(waitEvent()?.properties).toMatchObject({
      "wait-outcome": "interrupted",
      "direct-wait-last-failure": "server_error",
    });
  });

  /** Hold back what the CLI writes to stdout for a moment, so a signal can arrive while it is being written. */
  function slowStdoutEnv() {
    const shim = path.join(workDir, "slow-stdout.cjs");
    fs.writeFileSync(
      shim,
      `
      const write = process.stdout.write;
      process.stdout.write = function (...args) {
        this.write = write;
        this.cork();
        setTimeout(() => this.uncork(), 300);
        return this.write(...args);
      };
    `
    );
    return { NODE_OPTIONS: `--require="${shim}"` };
  }

  it.each([
    ["SIGINT", "SIGINT", 130],
    ["SIGINT", "SIGTERM", 130],
    ["SIGTERM", "SIGINT", 143],
    ["SIGTERM", "SIGTERM", 143],
  ] as const)(
    "%s, then %s while the result is being written: the output is complete and the exit code is %i",
    async (first, second, code) => {
      const child = runCli(["--json", "--env", ".env"], slowStdoutEnv());
      let stderr = "";
      child.stderr!.on("data", (chunk) => (stderr += chunk));
      await until(() => direct.connections >= 1);

      child.kill(first);
      // The warning is on stderr before the JSON, which is still held back.
      await until(() => stderr.includes("Warning:"));
      child.kill(second);
      const result = await child;

      expect(result.signal).toBeUndefined();
      expect(result.exitCode).toBe(code);
      expect(JSON.parse(result.stdout)).toMatchObject({
        success: true,
        ready: false,
        finalStep: expect.stringContaining(PROJECT_ID),
      });
      expect(result.stderr).toBe(`Warning: ${STOPPED}`);
      expect(fs.readFileSync(path.join(workDir, ".env"), "utf8")).toContain("CLAIM_URL=");
    }
  );

  it("writes the result before it gives the events their moment", async () => {
    // What the CLI does, in order: a write to stdout, or the 500 ms it lets pending events take.
    const shim = path.join(workDir, "order.cjs");
    const log = path.join(workDir, "order.json");
    fs.writeFileSync(
      shim,
      `
      const order = [];
      const write = process.stdout.write;
      process.stdout.write = function (...args) {
        order.push("stdout");
        return write.apply(this, args);
      };
      const { setTimeout: schedule } = globalThis;
      globalThis.setTimeout = function (callback, ms, ...rest) {
        if (ms === 500) order.push("events");
        return schedule(callback, ms, ...rest);
      };
      process.on("exit", () => require("node:fs").writeFileSync(${JSON.stringify(log)}, JSON.stringify(order)));
    `
    );

    const { result } = await stopDuringWait(["--json"], ["SIGTERM"], {
      NODE_OPTIONS: `--require="${shim}"`,
    });

    expect(result.exitCode).toBe(143);
    const order = JSON.parse(fs.readFileSync(log, "utf8")) as string[];
    expect(order).toContain("events");
    expect(order[0]).toBe("stdout");
    expect(waitEvent()?.properties).toMatchObject({ "wait-outcome": "interrupted" });
  });

  it("several signals at the same moment still leave one complete result", async () => {
    const { result } = await stopDuringWait(
      ["--json"],
      ["SIGINT", "SIGTERM", "SIGINT", "SIGTERM"]
    );

    expect(result.signal).toBeUndefined();
    // Which of the two the process sees first is up to the system.
    expect([130, 143]).toContain(result.exitCode);
    expect(JSON.parse(result.stdout)).toMatchObject({ success: true, ready: false });
    expect(result.stderr).toBe(`Warning: ${STOPPED}`);
  });

  it.each([
    ["--json", ["--json"]],
    ["plain", []],
    ["a terminal", []],
  ] as const)("does not run --copy or --open after a signal (%s)", async (name, flags) => {
    const env = { ...helperEnv(), ...(name === "a terminal" ? terminalEnv() : {}) };

    const { result } = await stopDuringWait([...flags, "--copy", "--open"], ["SIGINT"], env);

    expect(result.exitCode).toBe(130);
    expect(helperRan("copied")).toBe(false);
    expect(helperRan("opened")).toBe(false);
    expect(stripVTControlCharacters(result.stdout)).not.toMatch(/Copied|Opened/);
    expect(stripVTControlCharacters(result.stderr)).toBe(`Warning: ${STOPPED}`);
    if (name === "--json") expect(JSON.parse(result.stdout).warnings).toHaveLength(1);

    // The same helpers do run after a wait that was not stopped.
    directBehavior = () => "ready";
    const finished = await runCli([...flags, "--copy", "--open"], env);
    expect(finished.exitCode).toBe(0);
    expect(helperRan("copied")).toBe(true);
    expect(helperRan("opened")).toBe(true);
  });

  it("never sends a connection string, a password or the database's host in an event", async () => {
    withPooled = true;
    pooledBehavior = () => "hang";

    await stopDuringWait(["--json"], ["SIGTERM"]);

    const sent = JSON.stringify(analytics);
    expect(sent).toContain('"wait-outcome":"interrupted"');
    expect(sent).not.toContain("postgresql://");
    expect(sent).not.toContain("not-a-real");
    expect(sent).not.toContain(String(direct.port));
    expect(sent).not.toContain(String(pooled!.port));
  });

  describe("outside the wait", () => {
    it.each(SIGNALS)(
      "%s before the create request answers ends the process as before, with no output",
      async (signal) => {
        holdCreate = true;

        const { result } = await stopDuringWait(["--json"], [signal], {}, () => createRequests === 1);

        expect(result.signal).toBe(signal);
        expect(result.exitCode).toBeUndefined();
        expect(result.stdout).toBe("");
        expect(direct.connections).toBe(0);
      }
    );

    it("listens for the signals during the wait only, and for none once it has ended", async () => {
      directBehavior = startsAfter(2);
      const waited = listenerLogEnv();

      const result = await runCli(["--json"], waited.env);

      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ ready: true });
      // One listener for SIGINT and one for SIGTERM, gone when the wait ended.
      expect(waited.read()).toEqual({ most: 2, atExit: 0 });
    });

    it("removes the listeners when the wait ends at its limit", async () => {
      directBehavior = () => "starting";
      const waited = listenerLogEnv();

      const result = await runCli(["--json"], { ...waited.env, CREATE_DB_WAIT_MS: "600" });

      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ ready: false });
      expect(waited.read()).toEqual({ most: 2, atExit: 0 });
    });

    it("removes the listeners in a terminal too, next to the spinner's own", async () => {
      directBehavior = startsAfter(2);
      const waited = listenerLogEnv();

      const result = await runCli([], {
        NODE_OPTIONS: `${terminalEnv().NODE_OPTIONS} ${waited.env.NODE_OPTIONS}`,
      });

      expect(result.exitCode).toBe(0);
      expect(stripVTControlCharacters(result.stdout)).toContain("Database created successfully!");
      // The spinner adds one listener per signal while it runs, the wait another.
      expect(waited.read()).toEqual({ most: 4, atExit: 0 });
    });

    it.each([
      ["--no-wait", ["--no-wait"], {}],
      ["CREATE_DB_WAIT_MS=0", [], { CREATE_DB_WAIT_MS: "0" }],
    ])("never listens for a signal with %s", async (_name, flags, env) => {
      const skipped = listenerLogEnv();

      const result = await runCli(["--json", ...flags], { ...skipped.env, ...env });

      expect(result.exitCode).toBe(0);
      expect(skipped.read()).toEqual({ most: 0, atExit: 0 });
    });

    it("never listens for a signal when the create fails", async () => {
      const failed = listenerLogEnv();

      const result = await runCli(["--json"], {
        ...failed.env,
        CLAIM_DB_WORKER_URL: "not a url",
      });

      expect(result.exitCode).toBe(1);
      expect(failed.read()).toEqual({ most: 0, atExit: 0 });
    });
  });
});

/**
 * `script` from util-linux runs a command in a pseudo-terminal. There the
 * spinner reads the keyboard, so Ctrl+C is a key it handles, not a signal
 * sent by the test.
 */
const hasScript =
  process.platform === "linux" && spawnSync("script", ["--version"]).status === 0;

describe.skipIf(!hasScript)("Ctrl+C in a terminal", () => {
  const CTRL_C = "\x03";

  /** Run the CLI in a pseudo-terminal 160 columns wide; stdout and stderr come back as one text. */
  const runInTerminal = () =>
    execa(
      "script",
      ["-qec", `stty cols 160 rows 40; exec node "${CLI_PATH}" --region us-east-1`, "/dev/null"],
      {
        cwd: workDir,
        extendEnv: false,
        env: {
          PATH: process.env.PATH ?? "",
          HOME: workDir,
          TERM: "xterm-256color",
          CREATE_DB_WORKER_URL: serviceUrl,
          CLAIM_DB_WORKER_URL: CLAIM_ORIGIN,
        },
        stdin: "pipe",
        reject: false,
        timeout: 20000,
      }
    );
  const until = (condition: () => boolean) =>
    vi.waitFor(() => expect(condition()).toBe(true), { timeout: 10_000, interval: 10 });

  it("during the wait prints the database that was created, then exits with 130", async () => {
    directBehavior = () => "hang";

    const child = runInTerminal();
    await until(() => direct.connections >= 1);
    const sentAt = performance.now();
    child.stdin.write(CTRL_C);
    const result = await child;

    expect(result.exitCode).toBe(130);
    expect(performance.now() - sentAt).toBeLessThan(2000);
    const output = stripVTControlCharacters(result.stdout);
    expect(output).toContain("Database created successfully!");
    expect(output).toContain(direct.url({ sslmode: "disable" }));
    expect(output).toContain("Claim Your Database");
    expect(output).toContain(
      "Warning: The wait was stopped before the database accepted a connection."
    );
    expect(output).not.toMatch(/cancel/i);
    expect(waitEvent()?.properties).toMatchObject({ "wait-outcome": "interrupted" });
  });

  it("before the create request answers ends the command as before: exit code 0 and no result", async () => {
    holdCreate = true;

    const child = runInTerminal();
    await until(() => createRequests === 1);
    child.stdin.write(CTRL_C);
    const result = await child;

    expect(result.exitCode).toBe(0);
    const output = stripVTControlCharacters(result.stdout);
    expect(output).toContain("Creating a Prisma Postgres database");
    expect(output).not.toContain("Database created successfully!");
    expect(output).not.toContain("postgresql://");
    expect(direct.connections).toBe(0);
  });
});

describe("CREATE_DB_WAIT_MS above 5 minutes", () => {
  it("is treated as 300000", async () => {
    const result = await runCli(["--json"], { CREATE_DB_WAIT_MS: "999999999" });

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ ready: true });
    expect(waitEvent()?.properties).toMatchObject({ "wait-outcome": "ready", "wait-cap-ms": 300_000 });
  });
});

describe("create() from the built package", () => {
  /** Call create() and let the process end on its own: no process.exit. */
  const runCreate = (env: Record<string, string> = {}, body?: string) => {
    const script = path.join(workDir, "create.mjs");
    fs.writeFileSync(
      script,
      `
      import { create } from ${JSON.stringify(new URL("../dist/index.mjs", import.meta.url).href)};
      ${
        body ??
        `const result = await create({ region: "us-east-1" });
      console.log(JSON.stringify({ success: result.success, ready: result.ready }));`
      }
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

  it("returns the database when its signal stops the wait, and listens for no process signal", async () => {
    directBehavior = () => "hang";
    const started = performance.now();

    // Stopped once the wait has made its first connection, not after a fixed
    // time: on a slow machine the create may take longer than any timer.
    const child = runCreate(
      {},
      `const controller = new AbortController();
      let listeners = 0;
      process.stdin.once("data", () => {
        process.stdin.destroy();
        listeners = process.listenerCount("SIGINT") + process.listenerCount("SIGTERM");
        controller.abort();
      });
      const result = await create({ region: "us-east-1", signal: controller.signal });
      console.log(JSON.stringify({
        success: result.success,
        ready: result.ready,
        hasConnectionString: typeof result.connectionString === "string",
        listeners,
      }));`
    );
    await vi.waitFor(() => expect(direct.connections).toBe(1), { timeout: 10_000, interval: 10 });
    child.stdin.write("stop\n");
    const result = await child;

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      success: true,
      ready: false,
      hasConnectionString: true,
      listeners: 0,
    });
    // The 30 s limit was not waited out, and the process ended by itself.
    expect(performance.now() - started).toBeLessThan(5000);
    expect(direct.connections).toBe(1);
    expect(direct.openSockets()).toBe(0);
    expect(waitEvent()?.properties).toMatchObject({ "wait-outcome": "interrupted" });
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
    expect(result.stdout).toContain(
      "CREATE_DB_WAIT_MS=<milliseconds> sets another limit, 300000 (5 minutes) at most."
    );
    expect(result.stdout).toMatch(
      /Ctrl\+C or SIGTERM during the wait prints the result first, with a warning,\s+then exits with 130 or 143\./
    );
    // The wait is the default, so only the flag that turns it off is listed.
    expect(result.stdout).not.toMatch(/^\s+--wait\b/m);
    expect(result.stdout).not.toContain("Negat");
  });
});
