import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execa } from "execa";
import { fileURLToPath } from "url";
import http from "http";
import type { AddressInfo } from "net";
import path from "path";
import fs from "fs";
import os from "os";
import { awaitApproval, openApproval, type ApprovalRequest } from "../src/core/claim-approval.js";
import { agentClient, hasLocalBrowser } from "../src/utils/agent-env.js";
import { startFakePostgres, type FakePostgres } from "./fake-postgres.js";

// `create-db claim --wait` (DR-10022), run as the built CLI against a local
// stand-in for the claim service, with a stand-in for the browser. No test
// reaches a real service or opens a browser.

const CLI_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/cli.mjs");
const ID = "0123456789abcdef0123456789abcdef";
const POLL_TOKEN = "a".repeat(64);

let server: http.Server;
let serviceUrl: string;
let cwd: string;
let bin: string;
let opened: string;

/** What the stand-in answers: to the opening, then to each check in turn. */
let opening: { status: number; body?: Record<string, unknown> };
let checks: (string | number)[];
let outcome: string | undefined;
let asked: { client?: string; authorization: (string | undefined)[]; events: any[] };

beforeAll(async () => {
  server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
    const reply = (status: number, value: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(value));
    };
    const url = new URL(req.url ?? "/", serviceUrl);
    if (url.pathname === "/analytics") {
      asked.events.push(body);
      return reply(202, {});
    }
    if (url.pathname === "/api/status") {
      return reply(
        200,
        outcome === undefined
          ? { state: "unclaimed" }
          : { state: "claimed_or_deleted", ...(outcome && { outcome }) }
      );
    }
    if (url.pathname === "/api/claim-requests" && req.method === "POST") {
      asked.client = body.client;
      return reply(opening.status, {
        requestId: ID,
        approvalUrl: `${serviceUrl}/keep/${ID}`,
        code: "BCDF-2345",
        pollToken: POLL_TOKEN,
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        pollIntervalMs: 1,
        ...opening.body,
      });
    }
    if (url.pathname === `/api/claim-requests/${ID}`) {
      asked.authorization.push(req.headers.authorization);
      const answer = checks.length > 1 ? checks.shift()! : checks[0]!;
      if (answer === "claimed-by-link" || answer === "left-without-record") {
        outcome = answer === "claimed-by-link" ? "claimed" : "";
        return reply(200, { status: "expired" });
      }
      return typeof answer === "number" ? reply(answer, {}) : reply(200, { status: answer });
    }
    reply(404, {});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  serviceUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

beforeEach(() => {
  opening = { status: 201 };
  checks = ["waiting", "kept"];
  outcome = undefined;
  asked = { authorization: [], events: [] };
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), "create-db-wait-"));
  bin = path.join(cwd, "bin");
  opened = path.join(cwd, "opened");
  fs.mkdirSync(bin);
  browser(0);
});

afterEach(() => fs.rmSync(cwd, { recursive: true, force: true }));

/** Stands in for `open` and `xdg-open`: writes the address down. */
function browser(exitCode: number) {
  for (const name of ["open", "xdg-open"]) {
    fs.writeFileSync(
      path.join(bin, name),
      `#!/bin/sh\nprintf %s "$1" > "${opened}"\nexit ${exitCode}\n`,
      { mode: 0o755 }
    );
  }
}

const env = (more: Record<string, string> = {}) => ({
  PATH: `${bin}:${process.env.PATH}`,
  HOME: cwd,
  DISPLAY: ":0",
  CLAUDECODE: "1",
  CLAIM_DB_WORKER_URL: serviceUrl,
  CREATE_DB_WORKER_URL: serviceUrl,
  ...more,
});

const run = (more: Record<string, string> = {}, args = ["--json"]) =>
  execa("node", [CLI_PATH, "claim", "proj_1", "--wait", ...args], {
    cwd,
    env: env(more),
    extendEnv: false,
    reject: false,
    timeout: 20_000,
  });

describe.skipIf(process.platform === "win32")("create-db claim --wait", () => {
  it("opens the page, waits, and prints the decision as one JSON object", async () => {
    const result = await run();
    expect(result.exitCode).toBe(0);
    const out = JSON.parse(result.stdout);
    expect(out).toEqual({
      success: true,
      projectId: "proj_1",
      status: "kept",
      nextStep: expect.stringContaining("proj_1 is saved in their Prisma account"),
    });
    expect(fs.readFileSync(opened, "utf8")).toBe(`${serviceUrl}/keep/${ID}`);
    // Without an env file it can't say which database the app uses.
    expect(out.nextStep).toContain("don't assume");
    expect(result.stderr).toContain("BCDF-2345\nand this database: proj_1\n");
    expect(asked.client).toBe("claude-code");
    expect(asked.authorization).toEqual([`Bearer ${POLL_TOKEN}`, `Bearer ${POLL_TOKEN}`]);
  }, 20_000);

  it("never prints the poll token, and no link in the decision", async () => {
    const result = await run();
    expect(result.stdout + result.stderr).not.toContain(POLL_TOKEN);
    expect(result.stdout).not.toMatch(/keep\/|\/claim\?|claimUrl/);
  }, 20_000);

  it.each([
    ["cancelled", "don't ask again"],
    ["expired", "Ask whether to try again"],
    ["already_claimed", "already claimed"],
    ["deleted", "was deleted"],
    ["gone", "claimed or deleted"],
    ["uncertain", "Don't say that it was saved or that nothing changed"],
  ])("reports %s with exit code 0 and what to do next", async (status, text) => {
    checks = [status];
    const result = await run();
    expect(result.exitCode).toBe(0);
    const out = JSON.parse(result.stdout);
    expect(out.status).toBe(status);
    expect(out.nextStep).toContain(text);
    expect(result.stdout).not.toContain("claimUrl");
  }, 20_000);

  it("sees that the person used the ordinary link instead", async () => {
    checks = ["claimed-by-link"];
    expect(JSON.parse((await run()).stdout).status).toBe("already_claimed");
  }, 20_000);

  it("does not call a database temporary when it has left create-db", async () => {
    checks = ["left-without-record"];
    expect(JSON.parse((await run()).stdout).status).toBe("gone");
  }, 20_000);

  it("makes no guess when the service no longer knows the request", async () => {
    checks = [404];
    const out = JSON.parse((await run()).stdout);
    expect(out.status).toBe("interrupted");
    expect(out.nextStep).toContain("may still be deciding");
  }, 20_000);

  it("opens no page for a database that is already claimed", async () => {
    opening = { status: 409, body: { status: "already_claimed" } };
    expect(JSON.parse((await run()).stdout).status).toBe("already_claimed");
    expect(fs.existsSync(opened)).toBe(false);
  });

  it("prints the end of the wait as a time, whatever the service sends", async () => {
    opening = { status: 201, body: { expiresAt: "Wed, 30 Dec 2026 10:00:00 GMT" } };
    expect((await run()).stderr).toContain("until 2026-12-30T10:00:00.000Z at most");
  }, 20_000);

  it("goes on after a failed check", async () => {
    checks = [503, 429, "kept"];
    expect(JSON.parse((await run()).stdout).status).toBe("kept");
  }, 20_000);

  describe("falls back to the claim link", () => {
    const expectLink = async (more?: Record<string, string>) => {
      const result = await run(more);
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({
        success: true,
        status: "use_claim_link",
        claimUrl: `${serviceUrl}/claim?projectID=proj_1&utm_source=create-db&utm_medium=cli`,
        nextStep: expect.stringContaining("Give the user claimUrl"),
      });
    };
    it.each([404, 405, 429, 500, 503])("when the service answers %s", async (status) => {
      opening = { status };
      await expectLink();
      expect(fs.existsSync(opened)).toBe(false);
    });
    it("when the browser can't be opened", async () => {
      browser(3);
      await expectLink();
    });
    it.each([{ CI: "1" }, { SSH_CONNECTION: "1 2 3 4" }])("without a browser at hand: %o", async (more) => {
      await expectLink(more as unknown as Record<string, string>);
      expect(asked.client).toBeUndefined();
    });
    it("when the service names a page that is not its own", async () => {
      opening = { status: 201, body: { approvalUrl: `https://evil.example/keep/${ID}` } };
      await expectLink();
      expect(fs.existsSync(opened)).toBe(false);
    });
  });

  it("says that the person may still decide when it is stopped", async () => {
    checks = ["waiting"];
    const child = run();
    while (asked.authorization.length === 0) await new Promise((r) => setTimeout(r, 20));
    child.kill("SIGTERM");
    const result = await child;
    expect(result.exitCode).toBe(143);
    const out = JSON.parse(result.stdout as string);
    expect(out.status).toBe("interrupted");
    expect(out.nextStep).toContain("status proj_1 --json");
  }, 20_000);

  describe("the connection string after the claim", () => {
    let database: FakePostgres;
    beforeEach(async () => {
      database = await startFakePostgres();
    });
    afterEach(() => database.close());

    const save = (projectId: string, url = database.url({ sslmode: "disable" })) =>
      fs.writeFileSync(
        path.join(cwd, ".env"),
        `DATABASE_URL="${url}"\nCLAIM_URL="${serviceUrl}/claim?projectID=${projectId}"\n`
      );

    it("is checked with one query, and only the result is counted", async () => {
      save("proj_1");
      const result = await run();
      const out = JSON.parse(result.stdout);
      expect(out).toMatchObject({ status: "kept", databaseAnswers: true });
      expect(out.nextStep).toContain("still works");
      expect(result.stdout + result.stderr).not.toContain("postgres");
      expect(asked.events).toHaveLength(1);
      expect(asked.events[0]).toMatchObject({
        eventName: "create_db:claim_connection_checked",
        properties: { "project-id": "proj_1", "database-answers": true, "approval-client": "claude-code" },
      });
      expect(JSON.stringify(asked.events)).not.toMatch(/postgres|https?:|BCDF/);
    }, 20_000);

    it("is left alone when the file belongs to another database", async () => {
      save("proj_other");
      const out = JSON.parse((await run()).stdout);
      expect(out).toMatchObject({ status: "kept", envFileIsForThisDatabase: false });
      expect(out).not.toHaveProperty("databaseAnswers");
      expect(out.nextStep).toContain("belongs to another database");
      expect(out.nextStep).not.toMatch(/still works|proj_other/);
      expect(asked.events).toEqual([]);
    }, 20_000);

    it("is reported when it no longer answers", async () => {
      save("proj_1", "postgresql://u:hunter2@127.0.0.1:1/db?sslmode=disable");
      const result = await run();
      const out = JSON.parse(result.stdout);
      expect(out).toMatchObject({ status: "kept", databaseAnswers: false });
      expect(out.nextStep).toContain("console.prisma.io");
      expect(result.stdout + result.stderr).not.toContain("hunter2");
    }, 20_000);
  });

  it("prints plain text without --json", async () => {
    const result = await run({}, []);
    expect(result.stdout).toMatch(/^Status: kept\nTell the user/);
  }, 20_000);
});

it("is not in the help while the service has it switched off", async () => {
  const { stdout } = await execa("node", [CLI_PATH, "claim", "--help"]);
  expect(stdout).not.toContain("--wait");
});

describe("agent-env", () => {
  it.each([
    [{ CLAUDECODE: "1" }, "claude-code"],
    [{ CODEX_CI: "1" }, "codex"],
    [{ CURSOR_AGENT: "1" }, "cursor"],
    [{}, "other"],
  ])("names the agent for %o", (env, expected) => {
    expect(agentClient(env as unknown as NodeJS.ProcessEnv)).toBe(expected);
  });

  it("knows when a browser would not be in front of the person", () => {
    expect(hasLocalBrowser({}, "darwin")).toBe(true);
    expect(hasLocalBrowser({}, "win32")).toBe(true);
    expect(hasLocalBrowser({}, "linux")).toBe(false);
    expect(hasLocalBrowser({ WAYLAND_DISPLAY: "wayland-0" }, "linux")).toBe(true);
    expect(hasLocalBrowser({ SSH_TTY: "/dev/pts/0" }, "darwin")).toBe(false);
  });
});

describe("awaitApproval", () => {
  const request: ApprovalRequest = {
    opened: true,
    requestId: ID,
    approvalUrl: `https://claim.example/keep/${ID}`,
    code: "BCDF-2345",
    pollToken: POLL_TOKEN,
    expiresAt: "2099-01-01T00:00:00Z",
    pollIntervalMs: 1,
  };

  it("gives up some time after the request has ended", async () => {
    let time = 0;
    const fetchImpl = vi.fn(async () => {
      time += 60_000;
      return Response.json({ status: "waiting" });
    });
    const result = await awaitApproval("https://claim.example", request, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      now: () => time,
    });
    expect(result).toBeUndefined();
    expect(fetchImpl.mock.calls.length).toBeLessThan(15);
  });

  it("never throws when the service is down", async () => {
    const down = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    expect(await openApproval("https://claim.example", "proj_1", "other", down)).toEqual({ opened: false });
    expect(await openApproval("not a url", "proj_1", "other", down)).toEqual({ opened: false });
  });
});
