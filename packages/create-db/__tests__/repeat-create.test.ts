import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execa } from "execa";
import fs from "fs";
import http from "http";
import type { AddressInfo, Socket } from "net";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { isKeyUsedUp, sendCreateRequest } from "../src/core/create-request.js";

// Repeating a create request whose answer was lost. The service is a local
// stand-in that keeps one database per Idempotency-Key, as the create worker's
// README describes it, or that knows no keys, as the one in production today.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, "../dist/cli.mjs");
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** What happens to one create request, after the service made or found the database. */
type Step =
  | "ok"
  /** The connection drops before the answer. */
  | "drop"
  /** The answer breaks off halfway. */
  | "cut"
  /** The same on a connection that was to close after the answer. */
  | "cut-and-close"
  | "cut-chunks-and-close"
  /** The connection drops, and the next one is refused. */
  | "drop-and-stop"
  /** Something answers, but not with valid HTTP. */
  | "not-http"
  | { status: number; error: string; retryAfter?: number; isCut?: boolean };

let server: http.Server;
let serviceUrl: string;
let workDir: string;
/** The body of `GET /health`. A string is sent as it is. */
let health: unknown;
let steps: Step[];
let requests: { key?: string; body: string; at: number }[];
let databases: Map<string, string>;
let events: { eventName: string; properties: Record<string, unknown> }[];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const json = (status: number, data: unknown, headers = {}) => {
        res.writeHead(status, { "Content-Type": "application/json", ...headers });
        res.end(JSON.stringify(data));
      };
      if (req.url === "/health") {
        return typeof health === "string" ? void res.end(health) : json(200, health);
      }
      if (req.url === "/regions") return json(200, [{ id: "us-east-1", status: "available" }]);
      if (req.url === "/analytics") {
        events.push(JSON.parse(body));
        return json(202, {});
      }
      if (req.url !== "/create") return json(404, {});

      const key = req.headers["idempotency-key"] as string | undefined;
      requests.push({ key, body, at: Date.now() });
      const step = steps.shift() ?? "ok";
      if (typeof step === "object") {
        if (step.isCut) {
          res.writeHead(step.status, { "Content-Length": 100 });
          return void res.write("{", () => req.socket.destroy());
        }
        return json(
          step.status,
          { error: step.error, message: "Repeat with the same Idempotency-Key." },
          step.retryAfter === undefined ? {} : { "Retry-After": String(step.retryAfter) }
        );
      }
      const owner = key ?? `request-${requests.length}`;
      const reused = databases.has(owner);
      if (!reused) databases.set(owner, `proj_${databases.size + 1}`);
      if (step === "drop") return void req.socket.destroy();
      if (step === "not-http") return void req.socket.end("garbage\r\n\r\n");
      if (step === "drop-and-stop") {
        server.close();
        server.closeAllConnections();
        return;
      }
      const text = JSON.stringify({
        data: {
          id: databases.get(owner),
          database: {
            name: "db",
            region: { id: "us-east-1" },
            connections: [
              {
                endpoints: {
                  direct: { connectionString: `postgresql://u:p${requests.length}@db.test/db` },
                },
              },
            ],
          },
        },
        ...(reused ? { reused: true } : {}),
      });
      res.writeHead(reused ? 200 : 201, {
        "Content-Type": "application/json",
        ...(step === "cut-chunks-and-close" ? {} : { "Content-Length": Buffer.byteLength(text) }),
        ...(step.endsWith("-and-close") ? { Connection: "close" } : {}),
      });
      if (step.startsWith("cut")) {
        const socket = req.socket as Socket;
        res.write(text.slice(0, 40), () => (step === "cut" ? socket.destroy() : socket.end()));
        return;
      }
      res.end(text);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  serviceUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  health = { status: "ok", idempotencyKeys: true };
  steps = [];
  requests = [];
  databases = new Map();
  events = [];
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), "create-db-repeat-"));
});

afterEach(() => {
  fs.rmSync(workDir, { recursive: true, force: true });
});

const runCli = (...args: string[]) =>
  execa("node", [CLI_PATH, "--region", "us-east-1", ...args], {
    cwd: workDir,
    extendEnv: false,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: workDir,
      CREATE_DB_WORKER_URL: serviceUrl,
      CLAIM_DB_WORKER_URL: "https://claim.example.test",
      CREATE_DB_WAIT_MS: "0",
    },
    reject: false,
    timeout: 20_000,
  });

const createdEvents = () =>
  events.filter((event) => event.eventName === "create_db:database_created");

const failedEvents = () =>
  events.filter((event) => event.eventName === "create_db:database_creation_failed");

describe("a service that knows Idempotency-Key", () => {
  it("gets a random key, and one request when all goes well", async () => {
    const first = await runCli("--json");
    const second = await runCli("--json");

    expect([first.exitCode, second.exitCode]).toEqual([0, 0]);
    expect(requests).toHaveLength(2);
    for (const { key } of requests) expect(key).toMatch(UUID_V4);
    expect(requests[0]!.key).not.toBe(requests[1]!.key);
    // Two commands are two databases.
    expect(databases.size).toBe(2);
    expect(createdEvents()[0]!.properties).not.toHaveProperty("create-request-repeats");
  });

  it.each<[string, Step[]]>([
    ["the connection drops", ["drop"]],
    ["the answer breaks off", ["cut"]],
    ["the answer breaks off before the connection closes", ["cut-and-close"]],
    ["the answer has no length and breaks off", ["cut-chunks-and-close"]],
    ["the connection drops twice", ["drop", "drop"]],
    ["the answer is not valid HTTP", ["not-http"]],
    ["a gateway gives up", [{ status: 504, error: "timeout" }]],
    ["the service has an error", [{ status: 500, error: "other", retryAfter: 1 }]],
    ["the result is not known yet", ["drop", { status: 409, error: "create_in_progress", retryAfter: 1 }]],
    ["a 408 breaks off", [{ status: 408, error: "other", isCut: true }]],
    ["a 409 breaks off", [{ status: 409, error: "create_in_progress", isCut: true }]],
    ["the key can't be looked up", [{ status: 503, error: "idempotency_unavailable", retryAfter: 1 }]],
  ])("still gives one database when %s", async (_, given) => {
    steps = [...given];
    const result = await runCli("--json");

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toMatchObject({ success: true, projectId: "proj_1" });
    expect(requests).toHaveLength(given.length + 1);
    expect(new Set(requests.map(({ key }) => key)).size).toBe(1);
    expect(new Set(requests.map(({ body }) => body)).size).toBe(1);
    expect(databases.size).toBe(1);
    expect(createdEvents()).toHaveLength(1);
    expect(createdEvents()[0]!.properties).toMatchObject({
      "create-request-repeats": given.length,
    });
  });

  it("waits as long as the service asks", async () => {
    steps = [{ status: 409, error: "create_in_progress", retryAfter: 2 }];
    await runCli("--json");
    expect(requests[1]!.at - requests[0]!.at).toBeGreaterThanOrEqual(1950);
  });

  it.each<[string, Step[]]>([
    ["no answer ever comes", ["drop", "drop", "drop"]],
    [
      "the result stays unknown",
      Array(3).fill({ status: 409, error: "create_in_progress", retryAfter: 1 }) as Step[],
    ],
  ])("gives up after two repeats when %s", async (_, given) => {
    steps = [...given];
    const result = await runCli("--json");

    expect(result.exitCode).toBe(1);
    expect(requests).toHaveLength(3);
    expect(JSON.parse(result.stdout)).toMatchObject({
      success: false,
      retryable: true,
      message: expect.stringContaining("A database may have been created"),
    });
    expect(result.stdout + result.stderr).not.toContain("Idempotency-Key");
    expect(failedEvents()).toHaveLength(1);
    expect(failedEvents()[0]!.properties["error-type"]).toBe("result_unknown");
    // No answer has no status.
    if (given[0] === "drop") {
      expect(failedEvents()[0]!.properties).not.toHaveProperty("status-code");
    }
  });

  it("names the status of the last answer when the repeats after it are lost", async () => {
    steps = [{ status: 503, error: "idempotency_unavailable", retryAfter: 1 }, "drop", "drop"];
    const result = await runCli("--json");

    expect(result.exitCode).toBe(1);
    expect(requests).toHaveLength(3);
    expect(JSON.parse(result.stdout)).toMatchObject({
      error: "api_error",
      message: expect.stringContaining("(HTTP 503)"),
    });
    expect(failedEvents()[0]!.properties).toMatchObject({ "status-code": 503 });
  });

  it("does not start a repeat after the window when the timer fires late", async () => {
    let now = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response("{}", { status: 503 }));
    try {
      await expect(
        sendCreateRequest("https://create.example.test/create", "{}", {
          key: "test-key",
          sleep: async () => {
            now += 61_000;
          },
        })
      ).rejects.toMatchObject({ name: "UnknownResultError", status: 503 });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.restoreAllMocks();
    }
  });

  // A repeat after that minute can only make a new database, as another run does.
  it.each<[number, string]>([
    [409, "create_in_progress"],
    [500, "other"],
    [502, "upstream_unavailable"],
  ])("does not wait up to a minute for a repeat (%i)", async (status, error) => {
    steps = [{ status, error, retryAfter: 57 }];
    const started = Date.now();
    const result = await runCli("--json");

    expect(Date.now() - started).toBeLessThan(8000);
    expect(result.exitCode).toBe(1);
    expect(requests).toHaveLength(1);
    expect(JSON.parse(result.stdout)).toEqual({
      success: false,
      error: "api_error",
      message: `The create request was sent, but its result is not known (HTTP ${status}). A database may have been created.`,
      retryable: true,
      hint: expect.stringContaining("Run the command again"),
    });
    expect(
      events.find((event) => event.eventName === "create_db:database_creation_failed")?.properties
    ).toMatchObject({ "error-type": "result_unknown", "status-code": status });
  });

  it.each<[number, string]>([
    [429, "RATE_LIMIT_EXCEEDED"],
    [410, "database_gone"],
  ])("still says that a database may exist when the repeat is refused (%i)", async (status, error) => {
    steps = ["drop", { status, error }];
    const result = await runCli("--json");

    expect(result.exitCode).toBe(1);
    expect(requests).toHaveLength(2);
    expect(JSON.parse(result.stdout)).toMatchObject({
      error: "api_error",
      retryable: true,
      message: expect.stringContaining("A database may have been created"),
    });
  });

  it("still says that a database may exist when the service can't be reached for the repeat", async () => {
    const port = Number(new URL(serviceUrl).port);
    steps = ["drop-and-stop"];
    try {
      const result = await runCli("--json", "--no-telemetry");

      expect(result.exitCode).toBe(1);
      expect(requests).toHaveLength(1);
      expect(databases.size).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({
        error: "service_unreachable",
        retryable: true,
        message: expect.stringContaining("A database may have been created"),
      });
    } finally {
      await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
    }
  });

  it.each([400, 409, 422, 429])("does not repeat a final answer (%i)", async (status) => {
    steps = [{ status, error: "other" }];
    const result = await runCli("--json");
    expect(result.exitCode).toBe(1);
    expect(requests).toHaveLength(1);
  });

  it.each([
    [400, "api_error"],
    [429, "rate_limited"],
  ])("knows a refusal by its status when the text breaks off (%i)", async (status, error) => {
    steps = [{ status, error: "other", isCut: true }];
    const result = await runCli("--json");
    expect(result.exitCode).toBe(1);
    expect(requests).toHaveLength(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ error, status });
    expect(result.stdout).not.toContain("may have been created");
  });

  it("asks again when the reason breaks off for a key that was used before", async () => {
    const broken = new ReadableStream({ start: (body) => body.error(new Error("terminated")) });
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(broken, { status: 410 }))
      .mockResolvedValueOnce(Response.json({ error: "database_gone" }, { status: 410 }));
    try {
      const { response, repeats } = await sendCreateRequest(
        "https://create.example.test/create",
        "{}",
        { key: "test-key", isUsedKey: true, sleep: async () => {} }
      );
      expect(repeats).toBe(1);
      expect(await isKeyUsedUp(response)).toBe(true);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("never shows or reports the key, and keeps no file after a success", async () => {
    steps = ["drop"];
    const result = await runCli("--env", ".env");
    expect(result.exitCode).toBe(0);
    const { key } = requests[0]!;
    const env = fs.readFileSync(path.join(workDir, ".env"), "utf8");
    for (const text of [result.stdout, result.stderr, env, JSON.stringify(events), requests[0]!.body]) {
      expect(text).not.toContain(key);
    }
    const files = fs.readdirSync(workDir, { recursive: true, withFileTypes: true });
    expect(files.filter((file) => file.isFile()).map(({ name }) => name)).toEqual([".env"]);
  });
});

describe("a service that does not say it knows Idempotency-Key", () => {
  it.each([
    ["today's answer", { status: "ok", service: "create-db", timestamp: 1 }],
    ["an empty body", {}],
    ["another type", { idempotencyKeys: "true" }],
    ["null", null],
    ["no JSON", "OK"],
    ["nothing", ""],
    ["today's answer", { status: "ok" }, "not-http"],
  ] as [string, unknown, Step?][])("gets one request without a key, also when the answer is lost (%s)", async (_, body, step = "drop") => {
    health = body;
    steps = [step];
    const result = await runCli("--json");

    expect(result.exitCode).toBe(1);
    expect(requests).toEqual([expect.objectContaining({ key: undefined })]);
    expect(databases.size).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      error: "service_unreachable",
      retryable: true,
      message: expect.stringContaining("A database may have been created"),
      hint: expect.stringContaining("Run the command again"),
    });
  });

  it.each([409, 502, 503, 504])("does not repeat a %i", async (status) => {
    health = {};
    steps = [{ status, error: "create_in_progress" }];
    await runCli("--json");
    expect(requests).toHaveLength(1);
  });
});
