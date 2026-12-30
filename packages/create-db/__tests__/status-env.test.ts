import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { execa } from "execa";
import { fileURLToPath } from "url";
import http from "http";
import type { AddressInfo } from "net";
import path from "path";
import fs from "fs";
import os from "os";
import { readSavedDatabase, reminderClaimUrl } from "../src/core/status.js";
import { agentQuestionVariant } from "../src/utils/agent-question-variant.js";

// `create-db status` without a project id, run as the built CLI against a
// local stand-in for the create service and the claim service. No test
// reaches a real service, and the connection string is a made-up one.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, "../dist/cli.mjs");
const { version: PACKAGE_VERSION } = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, "../package.json"), "utf8")
);

const PROJECT_ID = "proj_local_test";
const SECRET = "not-a-real-secret";
const CONNECTION_STRING = `postgresql://user:${SECRET}@db.example.test:5432/postgres`;
const GONE_LINES = [
  "proj_gone may already be claimed or expired. If you claimed it, it is in your Prisma Console: https://console.prisma.io",
  "To get a new database, run: npx create-db@latest",
];
const HINT =
  "Pass the project id: npx create-db@latest status <projectId>. Or name the env file that has CLAIM_URL: npx create-db@latest status --env <file>. Only if you have no database yet, create one: npx create-db@latest --env .env";
// More than 72 hours away, whenever the tests run: printed without a hint.
const FAR_TIME = "2099-01-02T03:04:05Z";
const PAST_TIME = "2020-01-02T03:04:05Z";

type AnalyticsEvent = { eventName: string; properties: Record<string, unknown> };

const STATUS_ANSWERS: Record<string, { status: number; body: unknown }> = {
  [PROJECT_ID]: { status: 200, body: { state: "unclaimed" } },
  proj_fresh: { status: 200, body: { state: "unclaimed" } },
  proj_far: { status: 200, body: { state: "unclaimed", deletionDate: FAR_TIME } },
  proj_gone: { status: 200, body: { state: "claimed_or_deleted" } },
  proj_claimed: { status: 200, body: { state: "claimed_or_deleted", outcome: "claimed" } },
  proj_broken: { status: 503, body: { state: "unknown" } },
  proj_busy: { status: 429, body: { error: "rate_limited" } },
};

let server: http.Server;
let serviceUrl: string;
let analytics: AnalyticsEvent[] = [];
let statusRequests: string[] = [];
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
      const url = new URL(req.url ?? "/", "http://localhost");

      if (url.pathname === "/health") return json(200, {});
      if (url.pathname === "/regions") {
        return json(200, [{ id: "us-east-1", name: "US East (N. Virginia)", status: "available" }]);
      }
      if (url.pathname === "/analytics" && req.method === "POST") {
        analytics.push(JSON.parse(body));
        return json(202, { status: "queued" });
      }
      if (url.pathname === "/create" && req.method === "POST") {
        return json(201, {
          data: {
            id: PROJECT_ID,
            database: {
              name: "db",
              region: { id: "us-east-1" },
              connections: [{ endpoints: { direct: { connectionString: CONNECTION_STRING } } }],
            },
          },
        });
      }
      if (url.pathname === "/api/status") {
        statusRequests.push(url.search);
        const answer = STATUS_ANSWERS[url.searchParams.get("projectID") ?? ""];
        return json(answer?.status ?? 404, answer?.body ?? { error: "not_found" });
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
  statusRequests = [];
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), "create-db-status-env-"));
});

afterEach(() => {
  fs.rmSync(workDir, { recursive: true, force: true });
});

/** Run the CLI with a clean environment and both services at the stand-in. */
const runCli = (args: string[], env: Record<string, string> = {}) =>
  execa("node", [CLI_PATH, ...args], {
    cwd: workDir,
    extendEnv: false,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: workDir,
      CREATE_DB_WORKER_URL: serviceUrl,
      CLAIM_DB_WORKER_URL: serviceUrl,
      ...env,
    },
    reject: false,
    timeout: 20000,
  });

/** A port nothing listens on. */
async function closedPortUrl() {
  const probe = http.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}

const reminderUrl = (projectId: string, origin = serviceUrl) =>
  `${origin}/claim?projectID=${projectId}&utm_source=create-db&utm_medium=cli&utm_content=reminder`;

/** The env file `create-db --env` leaves, for another project and time. */
function writeEnv(projectId: string, expiresAt?: string, file = ".env") {
  fs.writeFileSync(
    path.join(workDir, file),
    [
      `DATABASE_URL="${CONNECTION_STRING}"`,
      `CLAIM_URL="https://create-db.prisma.io/claim?projectID=${projectId}&utm_source=create-db&utm_medium=cli&utm_content=env"`,
      ...(expiresAt ? [`DATABASE_EXPIRES_AT="${expiresAt}"`] : []),
      "",
    ].join("\n")
  );
}

const inHours = (hours: number) =>
  new Date(Date.now() + hours * 60 * 60 * 1000 + 30_000).toISOString().replace(/\.\d{3}Z$/, "Z");

const reminderEvents = () =>
  analytics.filter((event) => event.eventName === "create_db:claim_reminder_shown");

function expectNoSecret(result: { stdout: string; stderr: string }) {
  const output = result.stdout + result.stderr;
  expect(output).not.toContain(SECRET);
  expect(output).not.toContain("postgresql://");
  expect(output).not.toContain("DATABASE_URL");
}

function expectNoStackTrace(result: { stdout: string; stderr: string }) {
  expect(result.stdout + result.stderr).not.toMatch(/^\s+at .+:\d+:\d+\)?$/m);
  expect(result.stdout + result.stderr).not.toMatch(/Error:/);
}

describe("create-db claim without a project id", () => {
  it("gives the claim link of the database that --env wrote", async () => {
    const created = await runCli(["--env", ".env", "--region", "us-east-1"]);
    expect(created.exitCode).toBe(0);

    const byFile = await runCli(["claim"]);
    expect(byFile.exitCode).toBe(0);
    expect(byFile.stdout).toBe((await runCli(["claim", PROJECT_ID])).stdout);
    expectNoSecret(byFile);
    expect(JSON.parse((await runCli(["claim", "--json"])).stdout)).toMatchObject({
      success: true,
      projectId: PROJECT_ID,
      claimUrl: expect.stringContaining(`projectID=${PROJECT_ID}&`),
    });
  });
});

describe("create-db status without a project id", () => {
  it("finds the database that create-db --env wrote", async () => {
    const created = await runCli(["--env", ".env", "--region", "us-east-1"]);
    expect(created.exitCode).toBe(0);
    const expiresAt = /^DATABASE_EXPIRES_AT="(.+)"$/m.exec(
      fs.readFileSync(path.join(workDir, ".env"), "utf8")
    )![1];
    analytics = [];

    const result = await runCli(["status"]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    const lines = result.stdout.split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe(`${PROJECT_ID} is unclaimed.`);
    expect(lines[1]).toBe(`Claim it for free, no card: ${reminderUrl(PROJECT_ID)}`);
    // The time in the file is rounded up to the second, so right after the
    // create the full 72 hours can still be left.
    expect(lines[2]).toMatch(
      new RegExp(`^Deleted at: ${expiresAt} \\(in (72 h|71 h 5\\d min)\\) unless claimed$`)
    );
    expect(statusRequests).toEqual([`?projectID=${PROJECT_ID}`]);
    expectNoSecret(result);

    const json = await runCli(["status", "--json"]);
    expect(json.exitCode).toBe(0);
    expect(json.stderr).toBe("");
    const out = JSON.parse(json.stdout);
    expect(out).toEqual({
      success: true,
      projectId: PROJECT_ID,
      state: "unclaimed",
      claimUrl: reminderUrl(PROJECT_ID),
      deletionDate: expiresAt,
      remainingSeconds: expect.any(Number),
    });
    expect(out.remainingSeconds).toBeGreaterThan(71 * 3600);
    expect(out.remainingSeconds).toBeLessThanOrEqual(72 * 3600);
    expectNoSecret(json);
  });

  it.each([{}, { TZ: "Asia/Tokyo", LC_ALL: "de_DE.UTF-8" }])(
    "prints the time of DATABASE_EXPIRES_AT in UTC with how long is left (%j)",
    async (env) => {
      const expiresAt = inHours(2);
      writeEnv("proj_fresh", expiresAt);
      const result = await runCli(["status"], env);
      expect(result.exitCode).toBe(0);
      expect(result.stdout.split("\n")).toEqual([
        "proj_fresh is unclaimed.",
        `Claim it for free, no card: ${reminderUrl("proj_fresh")}`,
        `Deleted at: ${expiresAt} (in 2 h) unless claimed`,
      ]);
    }
  );

  it("prefers the claim service's deletion time to the one in the file", async () => {
    writeEnv("proj_far", inHours(2));
    const result = await runCli(["status"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.split("\n").at(-1)).toBe(`Deleted at: ${FAR_TIME} unless claimed`);

    const json = await runCli(["status", "--json"]);
    expect(JSON.parse(json.stdout)).toEqual({
      success: true,
      projectId: "proj_far",
      state: "unclaimed",
      claimUrl: reminderUrl("proj_far"),
      deletionDate: FAR_TIME,
    });
  });

  it.each([undefined, "tomorrow", "2026-02-30T00:00:00Z"])(
    "prints no deletion line when DATABASE_EXPIRES_AT is %j",
    async (expiresAt) => {
      writeEnv("proj_fresh", expiresAt);
      const result = await runCli(["status"]);
      expect(result.exitCode).toBe(0);
      expect(result.stdout.split("\n")).toEqual([
        "proj_fresh is unclaimed.",
        `Claim it for free, no card: ${reminderUrl("proj_fresh")}`,
      ]);

      const json = await runCli(["status", "--json"]);
      expect(JSON.parse(json.stdout)).toEqual({
        success: true,
        projectId: "proj_fresh",
        state: "unclaimed",
        claimUrl: reminderUrl("proj_fresh"),
      });
    }
  );

  it("claimed or deleted: exit 0, the lines and JSON of status <projectId>, no link", async () => {
    writeEnv("proj_gone", PAST_TIME);
    const result = await runCli(["status"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.split("\n")).toEqual(GONE_LINES);
    expect(result.stderr).toBe("");
    expect((await runCli(["status", "proj_gone"])).stdout).toBe(result.stdout);

    const json = await runCli(["status", "--json"]);
    expect(json.exitCode).toBe(0);
    expect(JSON.parse(json.stdout)).toEqual({
      success: true,
      projectId: "proj_gone",
      state: "claimed_or_deleted",
    });
    expectNoSecret(result);
    expectNoSecret(json);
  });

  it("says the database of the file was claimed when the claim service knows it", async () => {
    writeEnv("proj_claimed", PAST_TIME);
    expect((await runCli(["status"])).stdout).toBe(
      "proj_claimed is already claimed. Open it in the Prisma Console: https://console.prisma.io"
    );
    expect(JSON.parse((await runCli(["status", "--json"])).stdout)).toEqual({
      success: true,
      projectId: "proj_claimed",
      state: "claimed_or_deleted",
      outcome: "claimed",
    });
  });

  it.each([
    ["-e", ".env.local"],
    ["--env", "config/.env.development"],
  ])("reads the file given with %s", async (flag, file) => {
    fs.mkdirSync(path.join(workDir, path.dirname(file)), { recursive: true });
    writeEnv("proj_gone");
    writeEnv("proj_fresh", undefined, file);
    const result = await runCli(["status", flag, file, "--json"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ projectId: "proj_fresh", state: "unclaimed" });
  });

  it("reads the file as dotenv does: export, single quotes, a comment, CRLF, the last value", async () => {
    fs.writeFileSync(
      path.join(workDir, ".env"),
      [
        "# my app",
        // Earlier versions of create-db appended a second CLAIM_URL on every run.
        'CLAIM_URL="https://create-db.prisma.io/claim?projectID=proj_gone"',
        "export DATABASE_URL='" + CONNECTION_STRING + "'",
        "export CLAIM_URL='https://create-db.prisma.io/claim?projectID=proj_fresh&utm_source=a+b%26c' # keep",
        `DATABASE_EXPIRES_AT=${FAR_TIME}`,
        "",
      ].join("\r\n")
    );
    const result = await runCli(["status", "--json"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      success: true,
      projectId: "proj_fresh",
      state: "unclaimed",
      claimUrl: reminderUrl("proj_fresh"),
      deletionDate: FAR_TIME,
    });
  });

  it("reads a file that starts with a byte order mark, as some Windows editors save it", async () => {
    fs.writeFileSync(
      path.join(workDir, ".env"),
      '\uFEFFCLAIM_URL="https://create-db.prisma.io/claim?projectID=proj_fresh"\r\n'
    );
    const result = await runCli(["status", "--json"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ projectId: "proj_fresh", state: "unclaimed" });
  });

  it("takes only the project id from CLAIM_URL: the link is the claim service's own", async () => {
    fs.writeFileSync(
      path.join(workDir, ".env"),
      'CLAIM_URL="https://user:pw@elsewhere.example.test/x?projectID=proj_fresh&utm_source=someone#frag"\n'
    );
    const result = await runCli(["status"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.split("\n")).toEqual([
      "proj_fresh is unclaimed.",
      `Claim it for free, no card: ${reminderUrl("proj_fresh")}`,
    ]);
    expect(result.stdout + result.stderr).not.toMatch(/elsewhere|someone|pw@/);
  });

  it.each(["", " "])("reads .env when --env is %j, as an unset variable leaves it", async (file) => {
    writeEnv("proj_fresh");
    const result = await runCli(["status", "--env", file, "--json"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ projectId: "proj_fresh", state: "unclaimed" });
  });

  it("leaves status <projectId> as it was, env file or not", async () => {
    writeEnv("proj_gone", inHours(2));
    const result = await runCli(["status", "proj_fresh", "--env", ".env"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.split("\n")).toEqual([
      "proj_fresh is unclaimed.",
      `Claim it for free, no card: ${serviceUrl}/claim?projectID=proj_fresh&utm_source=create-db&utm_medium=cli`,
    ]);
    expect(analytics).toEqual([]);
  });

  it("is described in the help of status", async () => {
    const result = await runCli(["status", "--help"]);
    expect(result.stdout).toContain("[projectId]");
    expect(result.stdout).toContain("--env");
    expect(result.stdout).toMatch(/Without a\s+projectId/);
  });
});

describe("when the claim service can't be asked", () => {
  it("unreachable: exit 0, the link and time from the file, and a note", async () => {
    const expiresAt = inHours(5);
    writeEnv("proj_fresh", expiresAt);
    const offline = { CLAIM_DB_WORKER_URL: await closedPortUrl() };

    const result = await runCli(["status"], offline);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout.split("\n")).toEqual([
      "The live state of proj_fresh could not be checked: Cannot reach the claim service.",
      `Claim it for free, no card: ${reminderUrl("proj_fresh", offline.CLAIM_DB_WORKER_URL)}`,
      `Deleted at: ${expiresAt} (in 5 h) unless claimed`,
    ]);
    expectNoSecret(result);
    expectNoStackTrace(result);

    const json = await runCli(["status", "--json"], offline);
    expect(json.exitCode).toBe(0);
    const out = JSON.parse(json.stdout);
    expect(out).toEqual({
      success: true,
      projectId: "proj_fresh",
      claimUrl: reminderUrl("proj_fresh", offline.CLAIM_DB_WORKER_URL),
      deletionDate: expiresAt,
      remainingSeconds: expect.any(Number),
      warnings: [
        {
          code: "status_check_failed",
          message:
            "The live state of proj_fresh could not be checked: Cannot reach the claim service.",
        },
      ],
    });
    expect(out).not.toHaveProperty("state");
    expect(json.stderr).toBe(`Warning: ${out.warnings[0].message}`);
    expectNoSecret(json);
    expectNoStackTrace(json);
  });

  it("both services unreachable: still exit 0 with the link", async () => {
    writeEnv("proj_fresh", inHours(5));
    const closed = await closedPortUrl();
    const result = await runCli(["status"], {
      CLAIM_DB_WORKER_URL: closed,
      CREATE_DB_WORKER_URL: closed,
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(reminderUrl("proj_fresh", closed));
    expectNoStackTrace(result);
  });

  it.each([
    ["proj_broken", "The claim service could not check the database (status 503)."],
    ["proj_busy", "Too many status checks from this address."],
    ["proj_unknown_to_stand_in", "The claim service could not check the database (status 404)."],
  ])("%s: exit 0 with the link, without a state", async (id, reason) => {
    writeEnv(id);
    const result = await runCli(["status"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.split("\n")).toEqual([
      `The live state of ${id} could not be checked: ${reason}`,
      `Claim it for free, no card: ${reminderUrl(id)}`,
    ]);

    const json = await runCli(["status", "--json"]);
    expect(json.exitCode).toBe(0);
    const out = JSON.parse(json.stdout);
    expect(out).toMatchObject({ success: true, projectId: id, claimUrl: reminderUrl(id) });
    expect(out).not.toHaveProperty("state");
    expect(out.warnings).toHaveLength(1);
  });

  it("a deletion time that has passed is printed without a hint", async () => {
    writeEnv("proj_fresh", PAST_TIME);
    const offline = { CLAIM_DB_WORKER_URL: await closedPortUrl() };
    const result = await runCli(["status"], offline);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.split("\n").at(-1)).toBe(`Deleted at: ${PAST_TIME} unless claimed`);

    const json = await runCli(["status", "--json"], offline);
    const out = JSON.parse(json.stdout);
    expect(out.deletionDate).toBe(PAST_TIME);
    expect(out).not.toHaveProperty("remainingSeconds");
  });

  it.each(["localhost", "?invalid=1"])(
    "a malformed CLAIM_DB_WORKER_URL (%s) is an error: exit 1, no link, no request",
    async (value) => {
      writeEnv("proj_fresh");
      const url = value.startsWith("?") ? serviceUrl + value : value;
      const result = await runCli(["status", "--json"], { CLAIM_DB_WORKER_URL: url });
      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({
        success: false,
        error: "api_error",
        retryable: false,
        hint: expect.stringContaining("CLAIM_DB_WORKER_URL"),
      });
      expect(statusRequests).toEqual([]);
      expect(analytics).toEqual([]);
    }
  );
});

describe("when no database can be found", () => {
  const cases: [string, (() => void) | undefined, string[], string][] = [
    [
      "no env file",
      undefined,
      [],
      "No project id was given, and no env file was found at .env.",
    ],
    [
      "no file at the --env path",
      undefined,
      ["--env", "missing/.env.local"],
      "No project id was given, and no env file was found at missing/.env.local.",
    ],
    [
      "a directory at the --env path",
      () => fs.mkdirSync(path.join(workDir, "dir")),
      ["--env", "dir"],
      "No project id was given, and dir could not be read.",
    ],
    [
      "an env file without CLAIM_URL",
      () => fs.writeFileSync(path.join(workDir, ".env"), `DATABASE_URL="${CONNECTION_STRING}"\n`),
      [],
      "No project id was given, and .env has no CLAIM_URL.",
    ],
    [
      "an empty CLAIM_URL",
      () =>
        fs.writeFileSync(
          path.join(workDir, ".env"),
          `DATABASE_URL="${CONNECTION_STRING}"\nCLAIM_URL=""\n`
        ),
      [],
      "No project id was given, and .env has no CLAIM_URL.",
    ],
    [
      "a CLAIM_URL that is not a URL",
      () =>
        fs.writeFileSync(
          path.join(workDir, ".env"),
          `DATABASE_URL="${CONNECTION_STRING}"\nCLAIM_URL="${SECRET}"\n`
        ),
      [],
      "CLAIM_URL in .env is not a create-db claim link.",
    ],
    [
      "a CLAIM_URL without a project id",
      () =>
        fs.writeFileSync(
          path.join(workDir, ".env"),
          `CLAIM_URL="https://user:${SECRET}@create-db.prisma.io/claim?utm_source=create-db"\n`
        ),
      [],
      "CLAIM_URL in .env is not a create-db claim link.",
    ],
    [
      "a CLAIM_URL whose project id is not one",
      () =>
        fs.writeFileSync(
          path.join(workDir, ".env"),
          `CLAIM_URL="https://create-db.prisma.io/claim?projectID=../${SECRET}%26x"\n`
        ),
      [],
      "CLAIM_URL in .env is not a create-db claim link.",
    ],
  ];

  it.each(cases)("%s: exit 1, one message and a hint", async (_label, setup, flags, message) => {
    setup?.();

    const result = await runCli(["status", ...flags]);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr.split("\n")).toEqual([message, HINT]);
    expectNoSecret(result);
    expectNoStackTrace(result);

    const json = await runCli(["status", ...flags, "--json"]);
    expect(json.exitCode).toBe(1);
    expect(JSON.parse(json.stdout)).toEqual({
      success: false,
      error: "no_claim_url",
      message,
      retryable: false,
      hint: HINT,
    });
    expect(json.stderr.split("\n")).toEqual([message, HINT]);
    expectNoSecret(json);
    expectNoStackTrace(json);

    // Nothing is asked, created or recorded.
    expect(statusRequests).toEqual([]);
    expect(analytics).toEqual([]);
  });

  // Windows has no such permission, and root can read every file.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "a file that can't be read: exit 1, and the message says so",
    async () => {
      writeEnv("proj_fresh");
      fs.chmodSync(path.join(workDir, ".env"), 0o000);

      const result = await runCli(["status"]);
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr.split("\n")).toEqual([
        "No project id was given, and .env could not be read.",
        HINT,
      ]);
      expectNoStackTrace(result);
      expect(statusRequests).toEqual([]);
      expect(analytics).toEqual([]);
    }
  );
});

describe("the create_db:claim_reminder_shown event", () => {
  it.each([
    [[], false],
    [["--json"], true],
  ])("is sent once per reminder (%j)", async (flags, json) => {
    writeEnv("proj_fresh", inHours(2));
    const result = await runCli(["status", ...flags]);
    expect(result.exitCode).toBe(0);
    expect(analytics).toHaveLength(1);
    expect(analytics[0]).toEqual({
      eventName: "create_db:claim_reminder_shown",
      properties: {
        distinct_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
        command: "create-db",
        "project-id": "proj_fresh",
        "claim-state": "unclaimed",
        "has-json-flag": json,
        "cli-version": PACKAGE_VERSION,
        platform: process.platform,
      },
    });
  });

  it("says when the state could not be checked", async () => {
    writeEnv("proj_broken", inHours(2));
    const result = await runCli(["status"]);
    expect(result.exitCode).toBe(0);
    expect(reminderEvents()).toHaveLength(1);
    expect(reminderEvents()[0]!.properties).toMatchObject({
      "project-id": "proj_broken",
      "claim-state": "unknown",
    });
  });

  it("is not sent when no claim link is printed", async () => {
    writeEnv("proj_gone", inHours(2));
    expect((await runCli(["status"])).exitCode).toBe(0);
    expect((await runCli(["status", "--json"])).exitCode).toBe(0);
    expect((await runCli(["status", "proj_fresh"])).exitCode).toBe(0);
    expect(analytics).toEqual([]);
    expect((await runCli(["claim", "proj_fresh"])).exitCode).toBe(0);
    expect(reminderEvents()).toEqual([]);
  });

  it("never carries the claim URL, the connection string or the file's path", async () => {
    writeEnv("proj_fresh", inHours(2), ".env.private-name");
    const result = await runCli(["status", "--env", ".env.private-name"]);
    expect(result.exitCode).toBe(0);
    expect(analytics).toHaveLength(1);
    const body = JSON.stringify(analytics);
    expect(body).not.toContain(SECRET);
    expect(body).not.toContain("postgresql://");
    expect(body).not.toContain("/claim");
    expect(body).not.toContain("private-name");
    expect(body).not.toContain(workDir);
  });
});

describe("the create_db:claim_command_ran event", () => {
  /** Directory with only a stand-in for the program that opens a URL. */
  function openerDir(exitCode: number) {
    const dir = path.join(workDir, "bin");
    fs.mkdirSync(dir);
    fs.symlinkSync(process.execPath, path.join(dir, "node"));
    for (const name of ["xdg-open", "open"]) {
      fs.writeFileSync(
        path.join(dir, name),
        `#!${process.execPath}\nprocess.exit(${exitCode});\n`,
        { mode: 0o755 }
      );
    }
    return dir;
  }

  it.each([
    [[], false],
    [["--json"], true],
  ])("is sent once per run (%j)", async (flags, json) => {
    const result = await runCli(["claim", "proj_fresh", ...flags]);
    expect(result.exitCode).toBe(0);
    expect(analytics).toEqual([
      {
        eventName: "create_db:claim_command_ran",
        properties: {
          distinct_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
          command: "create-db",
          "project-id": "proj_fresh",
          "agent-question-variant": agentQuestionVariant("proj_fresh"),
          agent: "none",
          "claim-state": "unclaimed",
          "has-open-flag": false,
          opened: false,
          "has-json-flag": json,
          "cli-version": PACKAGE_VERSION,
          platform: process.platform,
        },
      },
    ]);
    // The claim URL stays out of it.
    expect(JSON.stringify(analytics)).not.toContain("/claim");
    expect(JSON.stringify(analytics)).not.toContain(serviceUrl);
  });

  it.runIf(process.platform !== "win32").each([
    ["opened", 0, true],
    ["did not open", 3, false],
  ])("says that the browser %s", async (_case, exitCode, opened) => {
    const result = await runCli(["claim", "proj_fresh", "--open"], { PATH: openerDir(exitCode) });
    expect(result.exitCode).toBe(0);
    // The link is printed either way, for a user on another machine.
    expect(result.stdout).toContain("Claim URL: ");
    expect(analytics).toHaveLength(1);
    expect(analytics[0]!.properties).toMatchObject({ "has-open-flag": true, opened });
  });

  it.each([
    ["proj_gone", "claimed_or_deleted"],
    ["proj_broken", "unknown"],
  ])("carries the state of %s (%s)", async (projectId, state) => {
    expect((await runCli(["claim", projectId])).exitCode).toBe(0);
    expect(analytics).toHaveLength(1);
    expect(analytics[0]!.properties).toMatchObject({
      "project-id": projectId,
      "claim-state": state,
    });
  });

  it("names the agent that ran the command", async () => {
    await runCli(["claim", "proj_fresh"], { CODEX_THREAD_ID: "private-thread-id" });
    expect(analytics).toHaveLength(1);
    expect(analytics[0]!.properties.agent).toBe("codex");
    expect(JSON.stringify(analytics)).not.toContain("private-thread-id");
  });

  it("is not sent for an invalid project id", async () => {
    expect((await runCli(["claim", "../x"])).exitCode).toBe(1);
    expect(analytics).toEqual([]);
  });

  it("does not change the output or the exit code when it can't be sent", async () => {
    const result = await runCli(["claim", "proj_fresh"], {
      CREATE_DB_WORKER_URL: await closedPortUrl(),
    });
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("Claim URL: ");
  });
});

describe("readSavedDatabase and reminderClaimUrl", () => {
  it("tags the reminder link, on a worker URL with a path prefix too", () => {
    expect(reminderClaimUrl("https://example.com/base/", "proj_a")).toBe(
      "https://example.com/base/claim?projectID=proj_a&utm_source=create-db&utm_medium=cli&utm_content=reminder"
    );
  });

  it("returns the project id and the time, and nothing else from the file", () => {
    writeEnv("proj_a", "2030-01-02T03:04:05.250Z");
    expect(readSavedDatabase(path.join(workDir, ".env"))).toEqual({
      success: true,
      projectId: "proj_a",
      // To the second, rounded up, as every other output has it.
      deletionDate: "2030-01-02T03:04:06Z",
    });
  });
});
