import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { execa } from "execa";
import fs from "fs";
import http from "http";
import type { AddressInfo } from "net";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";

// Which requests the built CLI makes, to whom and with what. The services are
// a local stand-in, and the CLI process refuses to connect anywhere else, so
// no test reaches a real service.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, "../dist/cli.mjs");
const PRODUCTION = {
  create: "https://create-db-temp.prisma.io",
  claim: "https://create-db.prisma.io",
};

let server: http.Server;
let serviceUrl: string;
let workDir: string;
/** The answer to `GET /regions/closest`; undefined is a service without it. */
let closest: { status?: number; body: string } | undefined;
let created: Record<string, unknown>[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const send = (status: number, text: string) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(text);
      };
      const url = new URL(req.url ?? "/", "http://stand-in");
      if (url.pathname === "/health") return send(200, "{}");
      if (url.pathname === "/analytics") return send(202, "{}");
      if (url.pathname === "/regions") {
        return send(200, JSON.stringify([{ id: "us-east-1", status: "available" }]));
      }
      if (url.pathname === "/regions/closest" && closest) {
        return send(closest.status ?? 200, closest.body);
      }
      if (url.pathname === "/api/status") return send(200, JSON.stringify({ state: "unclaimed" }));
      if (url.pathname === "/create") {
        const request = JSON.parse(body);
        created.push(request);
        const connectionString = "postgresql://user:secret@db.example.test:5432/postgres";
        return send(
          201,
          JSON.stringify({
            data: {
              id: "proj_1",
              database: {
                name: "db",
                region: { id: request.region },
                connections: [{ endpoints: { direct: { connectionString } } }],
              },
            },
          })
        );
      }
      send(404, "{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  serviceUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  closest = undefined;
  created = [];
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), "create-db-requests-"));
});

afterEach(() => {
  fs.rmSync(workDir, { recursive: true, force: true });
});

/** Run the CLI and return the URL of every request it made or tried to make. */
async function runCli(args: string[], env: Record<string, string> = {}) {
  const log = path.join(workDir, "requests.log");
  const shim = path.join(workDir, "requests.cjs");
  fs.writeFileSync(
    shim,
    `const { appendFileSync } = require("node:fs");
    const { fetch } = globalThis;
    globalThis.fetch = (url, init) => {
      appendFileSync(${JSON.stringify(log)}, String(url) + "\\n");
      return String(url).startsWith(${JSON.stringify(`${serviceUrl}/`)})
        ? fetch(url, init)
        : Promise.reject(new TypeError("fetch failed"));
    };`
  );
  const result = await execa("node", [CLI_PATH, ...args], {
    cwd: workDir,
    extendEnv: false,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: workDir,
      CREATE_DB_WAIT_MS: "0",
      NODE_OPTIONS: `--require="${shim}"`,
      ...env,
    },
    reject: false,
    timeout: 15000,
  });
  const requests = fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : [];
  return { ...result, requests };
}

const services = () => ({ CREATE_DB_WORKER_URL: serviceUrl, CLAIM_DB_WORKER_URL: serviceUrl });
const writeEnvFile = (lines: string[]) =>
  fs.writeFileSync(path.join(workDir, ".env"), `${lines.join("\n")}\n`);

describe("the region without --region", () => {
  it("is the one the create service names, and no other host is asked", async () => {
    closest = { body: JSON.stringify({ region: "ap-northeast-1" }) };

    const result = await runCli(["--json"], services());

    expect(result.exitCode).toBe(0);
    expect(created).toMatchObject([{ region: "ap-northeast-1" }]);
    expect(result.requests).toContain(`${serviceUrl}/regions/closest`);
    expect(result.requests.filter((url) => !url.startsWith(`${serviceUrl}/`))).toEqual([]);
  });

  it.each([
    ["the service has no answer for it", undefined],
    ["the place is unknown", { body: '{"region":null}' }],
    ["the region is not one this version knows", { body: '{"region":"mars-north-1"}' }],
    ["the answer is not JSON", { body: "<html>" }],
    ["the answer is null", { body: "null" }],
    ["the service fails", { status: 500, body: '{"region":"eu-west-3"}' }],
  ])("is us-east-1 when %s", async (_case, answer) => {
    closest = answer;

    const result = await runCli(["--json"], services());

    expect(result.exitCode).toBe(0);
    expect(created).toMatchObject([{ region: "us-east-1" }]);
  });

  it("is not looked up with --region", async () => {
    const result = await runCli(["--region", "us-east-1"], services());

    expect(result.exitCode).toBe(0);
    expect(result.requests).not.toContain(`${serviceUrl}/regions/closest`);
  });
});

describe("telemetry", () => {
  const events = (requests: string[]) => requests.filter((url) => url.endsWith("/analytics"));

  it.each([
    ["by default", [], {}, true],
    ["with DO_NOT_TRACK=0", [], { DO_NOT_TRACK: "0" }, true],
    ["with DO_NOT_TRACK=false", [], { DO_NOT_TRACK: "false" }, true],
    ["with an empty DO_NOT_TRACK", [], { DO_NOT_TRACK: "" }, true],
    ["with --no-telemetry", ["--no-telemetry"], {}, false],
    ["with DO_NOT_TRACK=1", [], { DO_NOT_TRACK: "1" }, false],
    ["with DO_NOT_TRACK=true", [], { DO_NOT_TRACK: "true" }, false],
  ])("%s", async (_case, flags, env, sent) => {
    writeEnvFile(["PRISMA_ACTOR_NAME=someone", "PRISMA_ACTOR_PROJECT=project"]);

    const result = await runCli(["--region", "us-east-1", ...flags], { ...services(), ...env });

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(events(result.requests).length > 0).toBe(sent);
    // The names in .env go nowhere either: not to the service, not into the claim URL.
    expect(created).toHaveLength(1);
    expect(JSON.stringify(created).includes("someone")).toBe(sent);
    expect(result.stdout.includes("someone")).toBe(sent);
  });

  it("reads DO_NOT_TRACK from .env too", async () => {
    writeEnvFile(["DO_NOT_TRACK=1"]);

    const result = await runCli(["--region", "us-east-1"], services());

    expect(result.exitCode).toBe(0);
    expect(events(result.requests)).toEqual([]);
  });

  it("takes DO_NOT_TRACK from the environment before the one in .env", async () => {
    writeEnvFile(["DO_NOT_TRACK=1"]);

    const result = await runCli(["--region", "us-east-1"], { ...services(), DO_NOT_TRACK: "0" });

    expect(result.exitCode).toBe(0);
    expect(events(result.requests)).not.toEqual([]);
  });

  it("keeps a --user-agent that was passed next to --no-telemetry", async () => {
    await runCli(["--region", "us-east-1", "--no-telemetry", "--user-agent", "agent/1.0"], services());

    expect(created).toMatchObject([{ userAgent: "agent/1.0" }]);
  });

  it.each([
    [[], true],
    [["--no-telemetry"], false],
  ])("covers the reminder of status (%j)", async (flags, sent) => {
    writeEnvFile([`CLAIM_URL="${serviceUrl}/claim?projectID=proj_1"`]);

    const result = await runCli(["status", ...flags], services());

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("proj_1 is unclaimed.");
    expect(events(result.requests).length > 0).toBe(sent);
  });

  it.each([
    [[], {}, 1],
    [["--no-telemetry"], {}, 0],
    [["--json", "--no-telemetry"], {}, 0],
    [[], { DO_NOT_TRACK: "1" }, 0],
  ])("covers claim (%j %j)", async (flags, env, sent) => {
    const result = await runCli(["claim", "proj_1", ...flags], { ...services(), ...env });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("/claim?projectID=proj_1");
    expect(events(result.requests)).toHaveLength(sent);
  });

  it("is in the help", async () => {
    for (const args of [["--help"], ["create", "--help"], ["status", "--help"], ["claim", "--help"]]) {
      const { stdout } = await runCli(args);
      expect(stdout).toContain("--no-telemetry");
      expect(stdout).not.toMatch(/^\s+--telemetry/m);
    }
  });
});

describe("what .env sets for the app", () => {
  it.each(["index", "cli"])("stays out of the environment of %s.mjs", async (file) => {
    writeEnvFile(["APP_SECRET=1", "NO_COLOR=1", "CI=1", "DO_NOT_TRACK=1"]);
    const out = path.join(workDir, "names.json");
    const shim = path.join(workDir, "names.cjs");
    fs.writeFileSync(
      shim,
      `process.on("exit", () => require("fs").writeFileSync(${JSON.stringify(out)}, JSON.stringify(Object.keys(process.env))));`
    );

    await execa("node", ["--require", shim, path.join(path.dirname(CLI_PATH), `${file}.mjs`), "--version"], {
      cwd: workDir,
      extendEnv: false,
      env: { PATH: process.env.PATH ?? "" },
    });

    const names = JSON.parse(fs.readFileSync(out, "utf8"));
    expect(names).toContain("PATH");
    expect(names.filter((name: string) => /^(APP_SECRET|NO_COLOR|CI|DO_NOT_TRACK)$/.test(name))).toEqual([]);
  });
});

describe("service URLs in .env", () => {
  const OTHER = "https://other.example.test";
  const note = (name: string) =>
    `${name} in .env is not used. Set it in the environment of the command instead.`;

  it("are not used by create", async () => {
    writeEnvFile([`CREATE_DB_WORKER_URL=${OTHER}`, `CLAIM_DB_WORKER_URL=${OTHER}`]);

    const result = await runCli(["--region", "us-east-1"]);

    // Production, which the test does not let it reach.
    expect(result.exitCode).toBe(1);
    expect(result.requests.length).toBeGreaterThan(0);
    for (const url of result.requests) expect(url.startsWith(`${PRODUCTION.create}/`)).toBe(true);
    expect(result.stderr.split("\n").slice(0, 2)).toEqual([
      note("CREATE_DB_WORKER_URL"),
      note("CLAIM_DB_WORKER_URL"),
    ]);
  });

  it("are not used for the claim link", async () => {
    writeEnvFile([`CLAIM_DB_WORKER_URL=${OTHER}`]);

    const result = await runCli(["claim", "proj_1", "--json"]);

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout).claimUrl).toMatch(`${PRODUCTION.claim}/claim?projectID=proj_1`);
    expect(result.stderr).toContain(note("CLAIM_DB_WORKER_URL"));
  });

  it("are not mentioned when the environment sets them", async () => {
    writeEnvFile([`CREATE_DB_WORKER_URL=${OTHER}`, `CLAIM_DB_WORKER_URL=${OTHER}`]);

    const result = await runCli(["--region", "us-east-1"], services());

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).not.toContain(OTHER);
    expect(created).toHaveLength(1);
  });
});
