import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { execa } from "execa";
import { fileURLToPath } from "url";
import http from "http";
import type { AddressInfo } from "net";
import path from "path";
import fs from "fs";
import os from "os";

// A failed `--json` command prints exactly one JSON object on stdout and exits 1.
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
  | "health_500"
  | "no_connection_string";
let createMode: CreateMode = "ok";
let createResponse: { status: number; body: unknown } | undefined;
let events: string[] = [];
let createRequests = 0;
// Runs when the create request arrives, before it is answered.
let onCreate: (() => void) | undefined;
let server: http.Server;
let serviceUrl: string;
let workDir: string;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const json = (status: number, data: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(data));
      };
      if (req.url === "/health") {
        return createMode === "health_500" ? json(500, {}) : json(200, { status: "ok" });
      }
      if (req.url === "/analytics") {
        events.push(JSON.parse(body).eventName);
        return json(202, {});
      }
      if (req.url === "/regions") {
        return json(200, [{ id: "us-east-1", name: "US East", status: "available" }]);
      }
      if (req.url === "/create") {
        createRequests++;
        onCreate?.();
        if (createResponse) return json(createResponse.status, createResponse.body);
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
  createResponse = undefined;
  events = [];
  createRequests = 0;
  onCreate = undefined;
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), "create-db-json-errors-"));
});

afterEach(() => {
  fs.rmSync(workDir, { recursive: true, force: true });
});

const runCli = (
  args: string[],
  workerUrl = serviceUrl,
  nodeArgs: string[] = [],
  claimWorkerUrl = "https://claim.example.test"
) =>
  execa("node", [...nodeArgs, CLI_PATH, ...args], {
    cwd: workDir,
    extendEnv: false,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: workDir,
      CREATE_DB_WORKER_URL: workerUrl,
      CLAIM_DB_WORKER_URL: claimWorkerUrl,
      // The stand-in's connection strings name no real host: skip the wait
      // for the database. wait.test.ts covers the wait.
      CREATE_DB_WAIT_MS: "0",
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
  expect(output.message).toEqual(expect.stringMatching(/\S/));
  expect(output.hint).toEqual(expect.stringMatching(/\S/));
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

describe("create errors without --json", () => {
  const plainFailure = async (args: string[], nodeArgs?: string[]) => {
    const result = await runCli(["--region", "us-east-1", ...args], serviceUrl, nodeArgs);
    expect(result.exitCode).toBe(1);
    return result;
  };

  it.each([[[]], [["--quiet"]]])("have the hint and the retry time of --json (%j)", async (args) => {
    createMode = "rate_limited";
    expect(await plainFailure(args)).toMatchObject({
      stdout: "",
      stderr:
        "Rate limit exceeded\nWait and retry. Reuse a database you already created if you can.\nRetry after 30 s.",
    });
    for (const mode of ["server_error", "client_error"] as const) {
      createMode = mode;
      const { output } = await jsonFailure(["--json", "--region", "us-east-1"]);
      expect((await plainFailure(args)).stderr).toBe(`${output.message}\n${output.hint}`);
    }
  });

  it("have them in a terminal too", async () => {
    createMode = "rate_limited";
    const shim = path.join(workDir, "terminal.cjs");
    fs.writeFileSync(shim, "process.stdin.isTTY = process.stdout.isTTY = true;");
    const result = await plainFailure([], ["--require", shim]);
    expect(result.stdout).toContain("Rate limit exceeded");
    expect(result.stderr).toContain("Wait and retry.");
    expect(result.stderr).toContain("Retry after 30 s.");
  });
});

describe("a flag without its value", () => {
  it.each([[["--env"]], [["status", "--env"]]])("is named, with and without --json (%j)", async (args) => {
    const text = "--env needs a value, for example --env .env";
    expect((await jsonFailure([...args, "--json"])).output.message).toBe(text);
    const plain = await runCli(args);
    expect(plain.exitCode).toBe(1);
    expect(plain.stderr.split("\n")[0]).toBe(`error: ${text}`);
  });

  it("joined short flags have a hint", async () => {
    const hint = "Write short flags separately: -c -j";
    expect((await jsonFailure(["-cj"])).output.hint).toBe(hint);
    expect((await runCli(["-cq"])).stderr.split("\n")[1]).toBe("Write short flags separately: -c -q");
  });
});

describe("create --json errors", () => {
  it("rejects a malformed claim URL before requesting a database", async () => {
    createMode = "no_connection_string";
    const result = await runCli(
      ["--region", "us-east-1", "--json"],
      serviceUrl,
      [],
      "not-a-url"
    );
    expect(result.exitCode).toBe(1);
    const output = JSON.parse(result.stdout);
    expect(output).toMatchObject({
      success: false,
      error: "api_error",
      retryable: false,
      hint: expect.stringContaining("CLAIM_DB_WORKER_URL"),
    });
    expect(output).not.toHaveProperty("claimUrl");
    expect(createRequests).toBe(0);
  });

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

  it.each(["--bogus", "--ttl-foo", "--region-foo", "--ttlx", "--regionx"])(
    "invalid_flag for %s, even when the parser suggests a known option",
    async (flag) => {
      const { output } = await jsonFailure([flag, "--json"]);
      expect(output).toMatchObject({ error: "invalid_flag", retryable: false });
    }
  );

  it.each([["-t", "invalid_ttl"], ["-r", "invalid_region"], ["-e", "invalid_flag"]])(
    "classifies a missing value for %s",
    async (flag, error) => {
      const { output } = await jsonFailure([flag, "--json"]);
      expect(output.error).toBe(error);
    }
  );

  it("does not recommend a region the service rejected", async () => {
    const { output } = await jsonFailure(["--region", "eu-west-3", "--json"]);
    expect(output.error).toBe("invalid_region");
    expect(output.message).toContain("us-east-1");
    expect(output.hint).not.toContain("eu-west-3");
  });

  it("rejects non-terminal stdin before any lookup, including geolocation", async () => {
    const shim = path.join(workDir, "offline.cjs");
    fs.writeFileSync(shim, "global.fetch = () => process.exit(99);");
    const result = await runCli(["--interactive", "--json"], serviceUrl, ["--require", shim]);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      error: "interactive_needs_tty",
      retryable: false,
    });
  });

  it("keeps the interactive prompt on stderr when creation fails", async () => {
    createMode = "server_error";
    const shim = path.join(workDir, "terminal.cjs");
    fs.writeFileSync(shim, `
      process.stdin.isTTY = process.stderr.isTTY = true;
      process.stdin.setRawMode = () => process.stdin;
    `);
    const child = runCli(
      ["--interactive", "--json", "--region", "us-east-1"],
      serviceUrl,
      ["--require", shim]
    );
    // Wait until the prompt has started reading keys before pressing Enter.
    child.stderr.once("data", () => child.stdin.write("\r"));
    const result = await child;
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Choose a region");
    expect(JSON.parse(result.stdout)).toMatchObject({ error: "api_error", status: 500 });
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

  it.each([
    { status: 400, body: {}, retryable: false },
    { status: 500, body: {}, retryable: true },
    { status: 503, body: { error: { status: 400, message: "Oops" } }, retryable: true },
    { status: 400, body: { error: { status: 503, message: {} } }, retryable: false },
    { status: 201, body: { data: { database: {} } }, retryable: false },
    { status: 200, body: null, retryable: false },
    {
      status: 500,
      body: {
        data: {
          id: "proj_invalid",
          database: {
            connections: [{ endpoints: { direct: { connectionString: "postgresql://secret" } } }],
          },
        },
      },
      retryable: true,
    },
  ])("uses HTTP $status for an invalid response ($body)", async ({ status, body, retryable }) => {
    createResponse = { status, body };
    const { output, stderr } = await jsonFailure(["--json", "--region", "us-east-1", "--env", ".env"]);
    expect(output).toMatchObject({ error: "api_error", status, retryable });
    expect(output).not.toHaveProperty("claimUrl");
    expect(output).not.toHaveProperty("deletionDate");
    expect(JSON.stringify(output) + stderr).not.toContain("postgresql://secret");
    expect(fs.existsSync(path.join(workDir, ".env"))).toBe(false);
    expect(events).toContain("create_db:database_creation_failed");
    expect(events).not.toContain("create_db:database_created");
  });

  it("keeps the worker message for a string error code", async () => {
    createResponse = {
      status: 503,
      body: { error: "rate_limiter_error", message: "Limiter unavailable" },
    };
    const { output } = await jsonFailure(["--json", "--region", "us-east-1"]);
    expect(output).toMatchObject({
      error: "api_error", status: 503, retryable: true, message: "Limiter unavailable",
    });
  });

  it.each([
    { error: "RATE_LIMIT_EXCEEDED" },
    { error: "rate_limited", message: {} },
    { error: "rate_limited", message: " " },
  ])("preserves retry time with an unusable message ($error)", async (body) => {
    const rateLimitInfo = { retryAfterMs: 41_001 };
    createResponse = { status: 429, body: { ...body, rateLimitInfo } };
    const { output } = await jsonFailure(["--json", "--region", "us-east-1"]);
    expect(output).toMatchObject({
      error: "rate_limited", retryAfterSeconds: 42, rateLimitInfo, status: 429,
    });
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
      retryable: false,
      projectId: "proj_empty",
    });
    expect(new URL(output.claimUrl).searchParams.get("projectID")).toBe("proj_empty");
    expect(output.deletionDate).toEqual(expect.any(String));
  });

  it.each([
    ["", "pooled"],
    ["  ", "pooled"],
    [42, "pooled"],
    ["postgresql://direct/db", "direct"],
  ])("selects the %j direct URL or a usable fallback (%s)", async (direct, expected) => {
    createResponse = {
      status: 201,
      body: {
        data: {
          id: "proj_fallback",
          database: {
            connections: [
              { endpoints: { direct: { connectionString: "" } } },
              {
                endpoints: {
                  direct: { connectionString: direct },
                  pooled: { connectionString: "postgresql://pooled/db" },
                },
              },
            ],
          },
        },
      },
    };

    const result = await runCli(["--json", "--region", "us-east-1", "--env", ".env"]);
    expect(result.exitCode).toBe(0);
    const connectionString = `postgresql://${expected}/db`;
    expect(JSON.parse(result.stdout)).toMatchObject({ success: true, connectionString });
    expect(fs.readFileSync(path.join(workDir, ".env"), "utf8"))
      .toContain(`DATABASE_URL="${connectionString}"`);
    expect(createRequests).toBe(1);
  });

  it.each([null, "  "])(
    "updates only CLAIM_URL when the connection string is missing or blank (%j)",
    async (connectionString) => {
      createResponse = {
        status: 201,
        body: {
          data: {
            id: "proj_empty",
            database: { connections: [{ endpoints: { direct: { connectionString } } }] },
          },
        },
      };
      const envPath = path.join(workDir, ".env");
      fs.writeFileSync(envPath, "DATABASE_URL=old\nAPI_KEY=keep\nCLAIM_URL=stale\n");
      const { output } = await jsonFailure(["--json", "--region", "us-east-1", "--env", ".env"]);
      expect(output.error).toBe("no_connection_string");
      expect(output.hint).toContain("claimUrl");
      expect(new URL(output.claimUrl).searchParams.get("utm_content")).toBe("json");
      const assignments = fs.readFileSync(envPath, "utf8").split("\n")
        .filter((line) => /^\w+=/.test(line));
      expect(assignments).toEqual([
        "DATABASE_URL=old",
        "API_KEY=keep",
        `CLAIM_URL="${output.claimUrl}"`,
        `DATABASE_EXPIRES_AT="${output.deletionDate}"`,
      ]);
    }
  );

  it.each(["ok", "no_connection_string"] as const)(
    "retains the JSON result when the --env file can no longer be written after the create (%s)",
    async (mode) => {
      createMode = mode;
      const folder = path.join(workDir, "gone");
      fs.mkdirSync(folder);
      onCreate = () => fs.rmSync(folder, { recursive: true, force: true });
      const result = await runCli(["--json", "--region", "us-east-1", "--env", "gone/.env"]);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("Failed to write environment variables");
      const output = JSON.parse(result.stdout);
      expect(output.claimUrl).toContain(`projectID=${output.projectId}`);
      if (mode === "ok") {
        expect(output).toMatchObject({ success: true, connectionString: "postgresql://u:p@h/db" });
      } else {
        expect(output).toMatchObject({ success: false, error: "no_connection_string" });
      }
    }
  );

  it("still succeeds with exit 0 when nothing fails", async () => {
    const result = await runCli(["--json", "--region", "us-east-1"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ success: true });
  });
});
