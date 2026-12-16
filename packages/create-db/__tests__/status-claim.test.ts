import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execa } from "execa";
import { fileURLToPath } from "url";
import http from "http";
import type { AddressInfo } from "net";
import path from "path";
import { buildClaimUrl, lookupProjectStatus } from "../src/core/status.js";

// `create-db status` and `create-db claim` (DR-9408), run as the built CLI
// against a local stand-in for the claim worker's GET /api/status.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, "../dist/cli.mjs");

const STATES: Record<string, { status: number; body: unknown }> = {
  proj_fresh: {
    status: 200,
    body: { projectId: "proj_fresh", state: "unclaimed", createdAt: "2026-12-16T14:39:52.756Z" },
  },
  proj_gone: { status: 200, body: { projectId: "proj_gone", state: "claimed_or_deleted" } },
  proj_broken: { status: 503, body: { projectId: "proj_broken", state: "unknown" } },
  proj_busy: { status: 429, body: { error: "rate_limited" } },
};

let server: http.Server;
let workerUrl: string;
const requests: string[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    requests.push(req.url ?? "");
    const url = new URL(req.url ?? "/", "http://localhost");
    const answer =
      url.pathname === "/api/status"
        ? STATES[url.searchParams.get("projectID") ?? ""]
        : undefined;
    res.writeHead(answer?.status ?? 404, { "Content-Type": "application/json" });
    res.end(JSON.stringify(answer?.body ?? { error: "not_found" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  workerUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

const runCli = (args: string[]) =>
  execa("node", [CLI_PATH, ...args], {
    env: { ...process.env, CLAIM_DB_WORKER_URL: workerUrl },
    reject: false,
    timeout: 20000,
  });

describe("create-db status", () => {
  it("reports an unclaimed database with its claim URL", async () => {
    const result = await runCli(["status", "proj_fresh", "--json"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      success: true,
      projectId: "proj_fresh",
      state: "unclaimed",
      createdAt: "2026-12-16T14:39:52.756Z",
      claimUrl: `${workerUrl}/claim?projectID=proj_fresh&utm_source=create-db&utm_medium=cli`,
    });
  });

  it("reports a claimed or deleted database without a claim URL", async () => {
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
    expect(fresh.stdout).toContain("proj_fresh is unclaimed");
    expect(fresh.stdout).toContain("/claim?projectID=proj_fresh");

    const gone = await runCli(["status", "proj_gone"]);
    expect(gone.stdout).toContain("already claimed or has expired");
    expect(gone.stdout).toContain("npx create-db@latest");
  });

  it("fails with a code when the check is unavailable or rate limited", async () => {
    const broken = await runCli(["status", "proj_broken", "--json"]);
    expect(broken.exitCode).toBe(1);
    expect(JSON.parse(broken.stdout)).toMatchObject({
      success: false,
      error: "status_unavailable",
    });

    const busy = await runCli(["status", "proj_busy", "--json"]);
    expect(busy.exitCode).toBe(1);
    expect(JSON.parse(busy.stdout)).toMatchObject({
      success: false,
      error: "rate_limit_exceeded",
    });
  });

  it("refuses a value that isn't a project id, without a request", async () => {
    const before = requests.length;
    const result = await runCli(["status", "../etc", "--json"]);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      success: false,
      error: "invalid_project_id",
    });
    expect(requests.length).toBe(before);
  });

  it("is listed in --help", async () => {
    const result = await runCli(["--help"]);
    expect(result.stdout).toContain("status [options] <projectId>");
    expect(result.stdout).toContain("claim [options] <projectId>");
  });
});

describe("create-db claim", () => {
  it("prints the claim URL of an unclaimed database", async () => {
    const result = await runCli(["claim", "proj_fresh", "--json"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      success: true,
      projectId: "proj_fresh",
      claimUrl: `${workerUrl}/claim?projectID=proj_fresh&utm_source=create-db&utm_medium=cli`,
      state: "unclaimed",
    });

    const plain = await runCli(["claim", "proj_fresh"]);
    expect(plain.exitCode).toBe(0);
    expect(plain.stdout).toContain(`${workerUrl}/claim?projectID=proj_fresh`);
  });

  it("gives no link for a database that is already claimed or deleted", async () => {
    const result = await runCli(["claim", "proj_gone", "--json"]);
    expect(result.exitCode).toBe(1);
    const body = JSON.parse(result.stdout);
    expect(body).toMatchObject({ success: false, error: "claimed_or_deleted" });
    expect(body.claimUrl).toBeUndefined();
  });

  it("still gives the link when the check fails, since the claim page checks again", async () => {
    const result = await runCli(["claim", "proj_broken", "--json"]);
    expect(result.exitCode).toBe(0);
    const body = JSON.parse(result.stdout);
    expect(body.claimUrl).toContain("projectID=proj_broken");
    expect(body.state).toBeUndefined();
  });
});

describe("lookupProjectStatus", () => {
  it("treats an unexpected answer as unavailable", async () => {
    const fakeFetch = (async () =>
      new Response(JSON.stringify({ state: "something-new" }), { status: 200 })) as typeof fetch;
    await expect(lookupProjectStatus("https://w.example", "proj_a", fakeFetch)).resolves.toMatchObject({
      success: false,
      error: "status_unavailable",
    });
  });

  it("never throws on a network error", async () => {
    const fakeFetch = (async () => {
      throw new Error("offline");
    }) as typeof fetch;
    await expect(lookupProjectStatus("https://w.example", "proj_a", fakeFetch)).resolves.toMatchObject({
      success: false,
      error: "status_unavailable",
    });
  });

  it("encodes the project id into the claim URL", () => {
    expect(buildClaimUrl("https://create-db.prisma.io", "proj_a")).toBe(
      "https://create-db.prisma.io/claim?projectID=proj_a&utm_source=create-db&utm_medium=cli"
    );
  });
});
