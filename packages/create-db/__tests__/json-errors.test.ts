import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { execa } from "execa";
import { fileURLToPath } from "url";
import http from "http";
import type { AddressInfo } from "net";
import path from "path";
import fs from "fs";
import os from "os";

// Every `--json` failure prints exactly one JSON object on stdout and exits 1.
// The CLI runs against a local stand-in for the create service, so no real
// database is created.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, "../dist/cli.mjs");

type CreateMode =
  | "ok"
  | "rate_limited"
  | "rate_limited_worker"
  | "server_error"
  | "client_error"
  | "empty_500"
  | "health_500"
  | "no_connection_string";
let createMode: CreateMode = "ok";
let server: http.Server;
let serviceUrl: string;
let workDir: string;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const json = (status: number, data: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(data));
      };
      if (req.url === "/health") {
        return createMode === "health_500" ? json(500, {}) : json(200, { status: "ok" });
      }
      if (req.url === "/analytics") return json(202, {});
      if (req.url === "/regions") {
        return json(200, [{ id: "us-east-1", name: "US East", status: "available" }]);
      }
      if (req.url === "/create") {
        switch (createMode) {
          case "rate_limited":
            return json(429, {
              error: "RATE_LIMIT_EXCEEDED",
              message: "Rate limit exceeded",
              rateLimitInfo: { retryAfterMs: 30_000, currentCount: 101, maxRequests: 100 },
            });
          case "rate_limited_worker":
            return json(429, {
              error: "rate_limited",
              message: "Rate limit exceeded. Please try again later.",
              path: "/create",
            });
          case "empty_500":
            return json(500, {});
          case "server_error":
            return json(500, { error: { message: "Internal error", status: 500 } });
          case "client_error":
            return json(400, { error: { message: "Bad request", status: 400 } });
          case "no_connection_string":
            return json(201, {
              data: { id: "proj_empty", database: { name: "db", connections: [] } },
            });
          default:
            return json(201, {
              data: {
                id: "proj_ok",
                database: {
                  name: "db",
                  connections: [
                    { endpoints: { direct: { connectionString: "postgresql://u:p@h/db" } } },
                  ],
                },
              },
            });
        }
      }
      json(404, {});
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  serviceUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  createMode = "ok";
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), "create-db-json-errors-"));
});

afterEach(() => {
  fs.rmSync(workDir, { recursive: true, force: true });
});

const runCli = (args: string[], workerUrl = serviceUrl) =>
  execa("node", [CLI_PATH, ...args], {
    cwd: workDir,
    extendEnv: false,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: workDir,
      CREATE_DB_WORKER_URL: workerUrl,
      CLAIM_DB_WORKER_URL: "https://claim.example.test",
    },
    reject: false,
    timeout: 15000,
  });

/** The one JSON object on stdout; fails if stdout holds anything else. */
async function jsonFailure(args: string[], workerUrl?: string) {
  const result = await runCli(args, workerUrl);
  expect(result.exitCode).toBe(1);
  const output = JSON.parse(result.stdout);
  expect(output.success).toBe(false);
  expect(typeof output.message).toBe("string");
  expect(typeof output.retryable).toBe("boolean");
  return { output, stderr: result.stderr };
}

/** A port nothing listens on. */
async function closedPortUrl() {
  const probe = http.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}

describe("create --json errors", () => {
  it("invalid_ttl: --ttl 99h --json", async () => {
    const { output, stderr } = await jsonFailure(["--ttl", "99h", "--json"]);
    expect(output).toMatchObject({ error: "invalid_ttl", retryable: false });
    expect(output.hint).toContain("--ttl 24h");
    expect(output.message).not.toContain("Examples:");
    expect(stderr).not.toContain("ORPCError");
    expect(stderr).not.toContain("Usage:");
  });

  it("invalid_region: --region mars-1 --json", async () => {
    const { output } = await jsonFailure(["--region", "mars-1", "--json"]);
    expect(output).toMatchObject({ error: "invalid_region", retryable: false });
    expect(output.hint).toContain("us-east-1");
  });

  it("invalid_flag: --bogus --json", async () => {
    const { output } = await jsonFailure(["--bogus", "--json"]);
    expect(output).toMatchObject({ error: "invalid_flag", retryable: false });
  });

  it("interactive_needs_tty: --interactive --json without a terminal", async () => {
    const { output } = await jsonFailure(["--interactive", "--json"]);
    expect(output).toMatchObject({ error: "interactive_needs_tty", retryable: false });
  });

  it("service_unreachable: create", async () => {
    const { output } = await jsonFailure(
      ["--json", "--region", "us-east-1"],
      await closedPortUrl()
    );
    expect(output).toMatchObject({ error: "service_unreachable", retryable: true });
  });

  it("service_unreachable: regions", async () => {
    const { output } = await jsonFailure(["regions", "--json"], await closedPortUrl());
    expect(output).toMatchObject({ error: "service_unreachable", retryable: true });
  });

  it("rate_limited as the worker's CLI limiter sends it: no retry time, none invented", async () => {
    createMode = "rate_limited_worker";
    const { output } = await jsonFailure(["--json", "--region", "us-east-1"]);
    expect(output).toMatchObject({ error: "rate_limited", retryable: true, status: 429 });
    expect(output).not.toHaveProperty("retryAfterSeconds");
  });

  it("a 5xx with an empty body is a retryable failure, never success", async () => {
    createMode = "empty_500";
    const { output } = await jsonFailure(["--json", "--region", "us-east-1"]);
    expect(output.success).toBe(false);
    expect(output.retryable).toBe(true);
  });

  it("service_unreachable when the health check fails", async () => {
    createMode = "health_500";
    // --region skips the location lookup; the region check passes, then /health fails.
    const { output } = await jsonFailure(["--json", "--region", "us-east-1"]);
    expect(output).toMatchObject({ error: "service_unreachable", retryable: true });
  });

  it("rate_limited, with retryAfterSeconds and the old rateLimitInfo", async () => {
    createMode = "rate_limited";
    const { output } = await jsonFailure(["--json", "--region", "us-east-1"]);
    expect(output).toMatchObject({
      error: "rate_limited",
      retryable: true,
      retryAfterSeconds: 30,
      status: 429,
      rateLimitInfo: { retryAfterMs: 30_000 },
    });
  });

  it("api_error on a 5xx is retryable", async () => {
    createMode = "server_error";
    const { output } = await jsonFailure(["--json", "--region", "us-east-1"]);
    expect(output).toMatchObject({ error: "api_error", retryable: true, status: 500 });
  });

  it("api_error on a 4xx is not retryable", async () => {
    createMode = "client_error";
    const { output } = await jsonFailure(["--json", "--region", "us-east-1"]);
    expect(output).toMatchObject({ error: "api_error", retryable: false, status: 400 });
  });

  it("no_connection_string replaces success: true with a null string", async () => {
    createMode = "no_connection_string";
    const { output } = await jsonFailure(["--json", "--region", "us-east-1"]);
    expect(output).toMatchObject({
      error: "no_connection_string",
      retryable: true,
      projectId: "proj_empty",
    });
    expect(new URL(output.claimUrl).searchParams.get("projectID")).toBe("proj_empty");
    expect(output.deletionDate).toEqual(expect.any(String));
  });

  it("still succeeds with exit 0 when nothing fails", async () => {
    const result = await runCli(["--json", "--region", "us-east-1"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ success: true });
  });
});
