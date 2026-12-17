import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { execa } from "execa";
import { fileURLToPath } from "url";
import http from "http";
import type { AddressInfo } from "net";
import path from "path";
import fs from "fs";
import os from "os";
import { projectClaimUrl, lookupProjectStatus } from "../src/core/status.js";

// `create-db status` and `create-db claim` (DR-9408), run as the built CLI
// against a local stand-in for the claim worker's GET /api/status. No test
// reaches a real service: both worker URLs point at the stand-in.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, "../dist/cli.mjs");

const ANSWERS: Record<string, { status: number; body: string }> = {
  proj_fresh: { status: 200, body: JSON.stringify({ state: "unclaimed" }) },
  proj_gone: { status: 200, body: JSON.stringify({ state: "claimed_or_deleted" }) },
  proj_broken: { status: 503, body: JSON.stringify({ state: "unknown" }) },
  proj_busy: { status: 429, body: JSON.stringify({ error: "rate_limited" }) },
  // What production answers before the worker route is deployed.
  proj_old_worker: { status: 405, body: "Method Not Allowed" },
  proj_weird: { status: 200, body: JSON.stringify({ state: "weird" }) },
};

let server: http.Server;
let workerUrl: string;
let requests: string[] = [];
let cwd: string;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url ?? ""}`);
    const url = new URL(req.url ?? "/", "http://localhost");
    const answer =
      url.pathname === "/api/status"
        ? ANSWERS[url.searchParams.get("projectID") ?? ""]
        : undefined;
    res.writeHead(answer?.status ?? 404, { "Content-Type": "application/json" });
    res.end(answer?.body ?? JSON.stringify({ error: "not_found" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  workerUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), "create-db-status-"));
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(cwd, { recursive: true, force: true });
});

beforeEach(() => {
  requests = [];
});

const runCli = (args: string[], claimUrl = workerUrl) =>
  execa("node", [CLI_PATH, ...args], {
    cwd,
    env: {
      ...process.env,
      CLAIM_DB_WORKER_URL: claimUrl,
      CREATE_DB_WORKER_URL: workerUrl,
    },
    reject: false,
    timeout: 20000,
  });

// Hold the first stdout write past the handler's return, like a slow pipe.
const slowPipe = `data:text/javascript,${encodeURIComponent(`
  const write = process.stdout.write;
  process.stdout.write = function (...args) {
    this.write = write;
    this.cork();
    setTimeout(() => this.uncork(), 30);
    return write.apply(this, args);
  };
`)}`;

it.each([
  ["status", "proj_fresh", "--json", '"state": "unclaimed"'],
  ["status", "proj_fresh", "", "Claim it for free"],
  ["status", "proj_gone", "", "npx create-db@latest"],
  ["claim", "proj_gone", "", "Claim URL:"],
  ["claim", "proj_broken", "--json", '"claimUrl"'],
])("flushes piped %s %s %s output before exiting", async (cmd, id, flag, expected) => {
  const result = await execa("node", [
    "--import", slowPipe, CLI_PATH, cmd, id, ...(flag ? [flag] : []),
  ], {
    cwd,
    env: { CLAIM_DB_WORKER_URL: workerUrl, CREATE_DB_WORKER_URL: workerUrl },
  });
  expect(result.stdout).toContain(expected);
  if (flag) expect(JSON.parse(result.stdout).success).toBe(true);
});

const ERROR_KEYS = ["success", "error", "message", "retryable"];

it.each([
  ["claim", "localhost"],
  ["status", "localhost"],
  ["claim", "?invalid=1"],
  ["status", "?invalid=1"],
])("rejects malformed claim configuration for %s (%s)", async (command, value) => {
  const url = value.startsWith("?") ? workerUrl + value : value;
  const result = await runCli([command, "proj_fresh", "--json"], url);
  expect(result.exitCode).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({
    success: false,
    error: "api_error",
    retryable: false,
    hint: expect.stringContaining("CLAIM_DB_WORKER_URL"),
  });
  expect(requests).toEqual([]);
});

describe("create-db status", () => {
  it("unclaimed: exit 0, the state and the claim URL", async () => {
    const result = await runCli(["status", "proj_fresh", "--json"]);
    expect(result.exitCode).toBe(0);
    const out = JSON.parse(result.stdout);
    expect(out).toEqual({
      success: true,
      projectId: "proj_fresh",
      state: "unclaimed",
      claimUrl: `${workerUrl}/claim?projectID=proj_fresh&utm_source=create-db&utm_medium=cli`,
    });
  });

  it("claimed or deleted: exit 0, one state, no claim URL", async () => {
    const result = await runCli(["status", "proj_gone", "--json"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      success: true,
      projectId: "proj_gone",
      state: "claimed_or_deleted",
    });
  });

  it("says it in words without --json", async () => {
    const fresh = await runCli(["status", "proj_fresh"]);
    expect(fresh.exitCode).toBe(0);
    expect(fresh.stdout).toContain("proj_fresh is unclaimed");

    const gone = await runCli(["status", "proj_gone"]);
    expect(gone.exitCode).toBe(0);
    expect(gone.stdout).toContain("may already be claimed or expired");
  });

  it.each([
    ["proj_broken", "api_error", true],
    ["proj_busy", "rate_limited", true],
    ["proj_missing_route", "api_error", false],
    ["proj_old_worker", "api_error", false],
    ["proj_weird", "api_error", false],
  ])(
    "%s: exit 1 with the DR-9404 error shape (%s), never a state",
    async (id, error, retryable) => {
      const result = await runCli(["status", id, "--json"]);
      expect(result.exitCode).toBe(1);
      const out = JSON.parse(result.stdout);
      expect(Object.keys(out)).toEqual(expect.arrayContaining(ERROR_KEYS));
      expect(out).toMatchObject({ success: false, error, retryable });
      expect(out.hint).toEqual(expect.stringMatching(/\S/));
      expect(out).not.toHaveProperty("state");
      if (["proj_missing_route", "proj_old_worker", "proj_weird"].includes(id)) {
        expect(out.hint).toMatch(/service|version/i);
        expect(out.hint).not.toMatch(/project id/i);
      }
    }
  );

  it("unreachable service: exit 1, service_unreachable", async () => {
    const result = await execa("node", [CLI_PATH, "status", "proj_fresh", "--json"], {
      cwd,
      env: { ...process.env, CLAIM_DB_WORKER_URL: "http://127.0.0.1:9", CREATE_DB_WORKER_URL: "http://127.0.0.1:9" },
      reject: false,
      timeout: 20000,
    });
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      success: false,
      error: "service_unreachable",
      retryable: true,
    });
  });

  it.each(["x&y", "a b", "../x"])(
    "refuses %j as a project id: exit 1, no request",
    async (id) => {
      const result = await runCli(["status", id, "--json"]);
      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({
        success: false,
        error: "invalid_project_id",
        retryable: false,
      });
      expect(requests).toEqual([]);
    }
  );

  it("without a project id: a usage error, never a new database", async () => {
    const result = await runCli(["status", "--json"]);
    expect(result.exitCode).not.toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ success: false });
    expect(requests.filter((r) => r.startsWith("POST"))).toEqual([]);
  });

  it("is listed in --help", async () => {
    const result = await runCli(["--help"]);
    expect(result.stdout).toMatch(/status/);
    expect(result.stdout).toMatch(/claim/);
  });
});

describe("create-db claim", () => {
  it("prints the claim URL with the state", async () => {
    const result = await runCli(["claim", "proj_fresh", "--json"]);
    expect(result.exitCode).toBe(0);
    const out = JSON.parse(result.stdout);
    expect(out).toEqual({
      success: true,
      projectId: "proj_fresh",
      claimUrl: `${workerUrl}/claim?projectID=proj_fresh&utm_source=create-db&utm_medium=cli`,
      state: "unclaimed",
    });
    expect(new URL(out.claimUrl).searchParams.get("projectID")).toBe("proj_fresh");
    // No utm_content: the claim worker's allow-list has no value for it.
    expect(new URL(out.claimUrl).searchParams.has("utm_content")).toBe(false);
  });

  it("gives the link for a claimed or deleted database too: the claim page sorts it out", async () => {
    const result = await runCli(["claim", "proj_gone", "--json"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      success: true,
      state: "claimed_or_deleted",
    });
  });

  it("gives the link without a state when the check fails", async () => {
    const result = await runCli(["claim", "proj_broken", "--json"]);
    expect(result.exitCode).toBe(0);
    const out = JSON.parse(result.stdout);
    expect(out.success).toBe(true);
    expect(out.claimUrl).toContain("projectID=proj_broken");
    expect(out).not.toHaveProperty("error");
    expect(out).not.toHaveProperty("state");
  });

  it.each(["x&y", "a b", "../x"])(
    "refuses %j with --open: exit 1, opens nothing, no request",
    async (id) => {
      const result = await runCli(["claim", id, "--open", "--json"]);
      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({
        success: false,
        error: "invalid_project_id",
      });
      expect(result.stdout).not.toContain("opened");
      expect(requests).toEqual([]);
    }
  );
});

describe("lookupProjectStatus and projectClaimUrl", () => {
  it.each(["TimeoutError", "AbortError", "TypeError"])(
    "treats a %s while reading the 200 body as a retryable transport failure",
    async (name) => {
      const body = new ReadableStream({
        pull(controller) {
          controller.error(Object.assign(new Error("interrupted"), { name }));
        },
      });
      const result = await lookupProjectStatus(workerUrl, "proj_a", async () => new Response(body));
      expect(result).toMatchObject({
        success: false,
        error: "service_unreachable",
        retryable: true,
      });
    }
  );

  it("keeps a complete malformed response distinct from a transport failure", async () => {
    const result = await lookupProjectStatus(workerUrl, "proj_a", async () => new Response("not JSON"));
    expect(result).toMatchObject({
      success: false,
      error: "api_error",
      status: 200,
      retryable: false,
      hint: expect.stringMatching(/service|version/i),
    });
  });

  it("never throws on a network error", async () => {
    const failing = (async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    await expect(
      lookupProjectStatus("https://example.invalid", "proj_a", failing)
    ).resolves.toMatchObject({ success: false, error: "service_unreachable" });
  });

  it("keeps a path prefix on the worker URL, as the create command does", () => {
    expect(projectClaimUrl("https://example.com/base/", "proj_a")).toBe(
      "https://example.com/base/claim?projectID=proj_a&utm_source=create-db&utm_medium=cli"
    );
  });
});
