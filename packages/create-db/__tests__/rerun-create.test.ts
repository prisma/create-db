import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execa } from "execa";
import { randomUUID } from "crypto";
import fs from "fs";
import http from "http";
import net, { type AddressInfo } from "net";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";

// Running the command again after it was killed or failed. The built CLI runs
// as a process of its own against a local stand-in, which treats an
// Idempotency-Key as the create worker's README describes it.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, "../dist/cli.mjs");
const REUSED_NOTE = "This is the database that an earlier run created, not a new one.";
// Most tests start the command several times, which is slow on a busy machine.
vi.setConfig({ testTimeout: 30_000 });

const DEFAULT_TTL_MS = 72 * 60 * 60 * 1000;

interface Database {
  id: string;
  name: string;
  region: string;
  ttlMs: number;
  deletionDate: string;
  credentials: number;
  isGone?: boolean;
}

let server: http.Server;
let serviceUrl: string;
let workDir: string;
let homeDir: string;
let health: unknown;
let requests: { key?: string; region: string; ttlMs?: number }[];
let databases: Map<string, Database>;
let events: { eventName: string; properties: Record<string, unknown> }[];
/** What to do with the next create requests, in order. Without a step, the service answers. */
let steps: (
  | "drop"
  /** The database is made, and the answer does not say which one. */
  | "empty"
  /** The database is made, and the answer is sent when `releaseAll` is called. */
  | "hold"
  | { status: number; error: string }
)[];
let held: (() => void)[];
/** Runs when the database exists, before the answer. */
let onCreated: (() => void) | undefined;
let hasConnectionString: boolean;
let databaseHost: string;
/** What `GET /regions/closest` answers. */
let closestRegion: string;

const releaseAll = () => held.splice(0).forEach((release) => release());

/** With this environment the command takes its pipes for a terminal. */
function terminalEnv() {
  const shim = path.join(homeDir, "terminal.cjs");
  fs.writeFileSync(shim, `
    process.stdin.isTTY = process.stdout.isTTY = process.stderr.isTTY = true;
    process.stdin.setRawMode = () => process.stdin;
  `);
  return { NODE_OPTIONS: `--require="${shim}"` };
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const json = (status: number, data: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(data));
      };
      if (req.url === "/health") return json(200, health);
      if (req.url === "/regions") {
        return json(200, ["us-east-1", "eu-west-3"].map((id) => ({ id, status: "available" })));
      }
      if (req.url === "/regions/closest") return json(200, { region: closestRegion });
      if (req.url === "/analytics") {
        events.push(JSON.parse(body));
        return json(202, {});
      }
      if (req.url !== "/create") return json(404, {});

      const key = req.headers["idempotency-key"] as string | undefined;
      const { region, name, ttlMs } = JSON.parse(body);
      requests.push({ key, region, ttlMs });
      const step = steps.shift();
      if (typeof step === "object") return json(step.status, { error: step.error, message: "No." });

      const lifetime = ttlMs ?? DEFAULT_TTL_MS;
      const known = key === undefined ? undefined : databases.get(key);
      if (known) {
        if (known.region !== region || known.ttlMs !== lifetime) {
          return json(422, { error: "idempotency_key_mismatch", message: "Other values." });
        }
        if (known.isGone) return json(410, { error: "database_gone", message: "Gone." });
        if (known.credentials >= 5) {
          return json(403, { error: "no_more_credentials", message: "No more." });
        }
        known.credentials++;
      }
      const database: Database = known ?? {
        id: `proj_${databases.size + 1}`,
        name,
        region,
        ttlMs: lifetime,
        deletionDate: `${new Date(Date.now() + lifetime).toISOString().slice(0, 19)}Z`,
        credentials: 0,
      };
      databases.set(key ?? `request-${requests.length}`, database);
      onCreated?.();
      if (step === "drop") return void req.socket.destroy();
      if (step === "empty") return json(201, {});

      const connectionString = `postgresql://u:p${requests.length}@${databaseHost}/db`;
      const answer = () =>
        json(known ? 200 : 201, {
          data: {
            id: database.id,
            name: database.name,
            database: {
              name: "db",
              region: { id: region },
              connections: hasConnectionString
                ? [{ endpoints: { direct: { connectionString } } }]
                : [],
            },
          },
          deletionDate: database.deletionDate,
          ...(known ? { reused: true } : {}),
        });
      if (step === "hold") held.push(answer);
      else answer();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  serviceUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  health = { idempotencyKeys: true };
  requests = [];
  databases = new Map();
  events = [];
  steps = [];
  held = [];
  onCreated = undefined;
  hasConnectionString = true;
  databaseHost = "db.test";
  closestRegion = "us-west-1";
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), "create-db-rerun-"));
  homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "create-db-home-"));
});

afterEach(() => {
  releaseAll();
  for (const folder of [workDir, homeDir]) fs.rmSync(folder, { recursive: true, force: true });
});

const start = (args: string[], env: Record<string, string> = {}) =>
  execa("node", [CLI_PATH, ...args], {
    cwd: workDir,
    extendEnv: false,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: homeDir,
      LOCALAPPDATA: homeDir,
      CREATE_DB_WORKER_URL: serviceUrl,
      CLAIM_DB_WORKER_URL: "https://claim.example.test",
      CREATE_DB_WAIT_MS: "0",
      ...env,
    },
    reject: false,
    timeout: 20_000,
  });

/** Run the command until the service has made the database, then kill it. */
async function killDuringCreate(args: string[] = ["--json"], env?: Record<string, string>) {
  steps.unshift("hold");
  const count = requests.length;
  const run = start(args, env);
  await vi.waitFor(() => expect(requests).toHaveLength(count + 1), { timeout: 10_000 });
  run.kill("SIGKILL");
  const result = await run;
  expect(result.signal).toBe("SIGKILL");
  expect(result.stdout).toBe("");
}

/** The next database accepts connections and never answers. */
async function silentDatabase(onConnection: () => void) {
  const silent = net.createServer((socket) => {
    socket.on("error", () => {});
    onConnection();
  });
  await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
  databaseHost = `127.0.0.1:${(silent.address() as AddressInfo).port}`;
  return silent;
}

/** The files with keys that a run left. */
const savedFiles = () =>
  fs
    .readdirSync(homeDir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name));

/** Make it look like the run that left the key was in another container. */
function moveRunElsewhere() {
  const [file] = savedFiles();
  const record = JSON.parse(fs.readFileSync(file!, "utf8"));
  record.run.place = "elsewhere";
  fs.writeFileSync(file!, JSON.stringify(record));
}

const createdEvents = () =>
  events
    .filter(({ eventName }) => eventName === "create_db:database_created")
    .map(({ properties }) => properties["project-id"]);

describe("after a kill during the create", () => {
  it("the next run gets the same database", async () => {
    await killDuringCreate();
    expect(savedFiles()).toHaveLength(1);
    expect(createdEvents()).toEqual([]);

    const second = await start(["--json"]);
    expect(second.exitCode).toBe(0);
    expect(second.stderr).toBe("");
    expect(JSON.parse(second.stdout)).toMatchObject({
      success: true,
      projectId: "proj_1",
      reused: true,
      connectionString: "postgresql://u:p2@db.test/db",
    });
    expect(databases.size).toBe(1);
    expect(requests[1]).toEqual(requests[0]);
    // The killed run did not get to it.
    expect(createdEvents()).toEqual(["proj_1"]);

    // That run succeeded, so the next one is a new request.
    expect(savedFiles()).toEqual([]);
    const third = await start(["--json"]);
    expect(JSON.parse(third.stdout)).toMatchObject({ projectId: "proj_2" });
    expect(JSON.parse(third.stdout)).not.toHaveProperty("reused");
    expect(createdEvents()).toEqual(["proj_1", "proj_2"]);
  });

  it.each<[string, string[]]>([
    ["plain", []],
    ["--quiet", ["--quiet"]],
    ["--env", ["--env", ".env"]],
  ])("%s output says so on stderr, once", async (_, args) => {
    await killDuringCreate();
    const { exitCode, stdout, stderr } = await start(args);
    expect(exitCode).toBe(0);
    expect(stderr.split("\n").filter((line) => line === REUSED_NOTE)).toHaveLength(1);
    expect(stdout).not.toContain(REUSED_NOTE);
  });

  it.each<Record<string, string>>([{ NO_COLOR: "1" }, {}])("the terminal output says so on stderr (%j)", async (env) => {
    await killDuringCreate();
    const second = await start([], { ...terminalEnv(), ...env });
    expect(second.exitCode).toBe(0);
    expect(second.stderr).toBe(REUSED_NOTE);
    // The animated line starts after 80 ms, so a fast answer can come first.
    if (env.NO_COLOR) expect(second.stdout).toContain("Creating database in us-west-1");
    expect(second.stdout).toContain("Found your database.");
    expect(second.stdout).not.toContain("created successfully");
    expect(databases.size).toBe(1);
    expect(savedFiles()).toEqual([path.join(homeDir, "terminal.cjs")]);
  });

  it.runIf(process.platform !== "win32").each<[string, string, number]>([
    ["does not answer in time", "600", 0],
    ["is not waited for after Ctrl+C", "15000", 130],
  ])("a terminal calls it neither new nor ready when it %s", async (_, waitMs, code) => {
    await killDuringCreate();
    let run: ReturnType<typeof start> | undefined;
    const silent = await silentDatabase(() => void (code === 130 && run!.kill("SIGINT")));
    run = start([], { ...terminalEnv(), CREATE_DB_WAIT_MS: waitMs });
    const { exitCode, stdout, stderr } = await run;
    silent.close();
    expect(exitCode).toBe(code);
    expect(stdout).toContain("Found your database.");
    expect(stdout).not.toMatch(/ready|created successfully/);
    expect(stderr).toContain(REUSED_NOTE);
    expect(stderr).toContain(code ? "The wait was stopped" : `within ${waitMs} ms`);
  });

  it("a run in another folder gets its own database", async () => {
    await killDuringCreate();
    const parent = workDir;
    workDir = path.join(parent, "other");
    fs.mkdirSync(workDir);
    const second = await start(["--json"]);
    workDir = parent;
    expect(JSON.parse(second.stdout).projectId).toBe("proj_2");
    expect(savedFiles()).toHaveLength(1);
  });

  it("the region and lifetime of the first run are used when none are given", async () => {
    await killDuringCreate(["--json", "--region", "eu-west-3", "--ttl", "2h"]);
    const second = await start(["--json"]);
    const result = JSON.parse(second.stdout);
    expect(result).toMatchObject({ projectId: "proj_1", region: "eu-west-3" });
    expect(requests[1]).toMatchObject({ region: "eu-west-3", ttlMs: 2 * 60 * 60 * 1000 });
    // It can live longer by now, so only the time is said.
    expect(result.userMessage).toContain(`it is deleted on ${result.deletionDate}. Claim it`);
  });

  it.each([[["--json"]], [[]]])("a region picked from the list is another database (%j)", async (args) => {
    await killDuringCreate(["--json", "--region", "us-east-1"]);
    const run = start(["--interactive", ...args], terminalEnv());
    let hasPicked = false;
    const output = args.length > 0 ? run.stderr : run.stdout;
    output.on("data", (text) => {
      if (hasPicked || !String(text).includes("Choose a region")) return;
      hasPicked = true;
      // Down to the next region, then Enter.
      run.stdin.write("\x1b[B\r");
    });
    expect((await run).exitCode).toBe(0);
    expect(requests[1]!.region).toBe("eu-west-3");
    expect(requests[1]!.key).not.toBe(requests[0]!.key);
    expect(databases.size).toBe(2);
  });

  it("a pooled URL that --env keeps may be for another database", async () => {
    await killDuringCreate();
    fs.writeFileSync(path.join(workDir, ".env"), "DATABASE_URL_POOLED=postgresql://old\n");
    const second = await start(["--env", ".env"]);
    expect(second.exitCode).toBe(0);
    expect(second.stderr).toContain("It may be for another database: use DATABASE_URL");
    expect(second.stderr).not.toContain("the new database");
  });

  it.each([
    ["region", ["--region", "eu-west-3"]],
    ["lifetime", ["--ttl", "1h"]],
  ])("another %s is another database", async (_, args) => {
    await killDuringCreate(["--json", "--region", "us-east-1"]);
    const second = await start(["--json", ...args]);
    expect(JSON.parse(second.stdout)).toMatchObject({ projectId: "proj_2" });
    expect(requests[1]!.key).not.toBe(requests[0]!.key);
    expect(createdEvents()).toEqual(["proj_2"]);
  });

  it("the time left is counted for the first run's database", async () => {
    await killDuringCreate(["--json", "--ttl", "2h"]);
    const [database] = databases.values();
    database!.deletionDate = `${new Date(Date.now() + 90.5 * 60_000).toISOString().slice(0, 19)}Z`;
    expect((await start([])).stdout).toContain("(in 1 h 30 min)");
  });

  it("two runs at once are two databases, and one of them is the first run's", async () => {
    await killDuringCreate();
    steps = ["hold", "hold"];
    const runs = [start(["--json"]), start(["--json"])];
    await vi.waitFor(() => expect(requests).toHaveLength(3), { timeout: 10_000 });
    releaseAll();
    const results = (await Promise.all(runs)).map(({ stdout }) => JSON.parse(stdout));
    expect(results.map(({ projectId }) => projectId).sort()).toEqual(["proj_1", "proj_2"]);
    expect(createdEvents().sort()).toEqual(["proj_1", "proj_2"]);
  });

  it.each<[string, (database: Database) => void]>([
    ["was claimed or deleted", (database) => (database.isGone = true)],
    ["can't get a connection string any more", (database) => (database.credentials = 5)],
    ["was made with other values", (database) => (database.region = "eu-central-1")],
  ])("a new database is made once when the first one %s", async (_, change) => {
    await killDuringCreate();
    change([...databases.values()][0]!);
    const second = await start(["--json"]);
    expect(second.exitCode).toBe(0);
    expect(second.stderr).toBe("");
    expect(JSON.parse(second.stdout)).toMatchObject({ projectId: "proj_2" });
    expect(JSON.parse(second.stdout)).not.toHaveProperty("reused");
    expect(requests).toHaveLength(3);
    expect(requests[2]!.key).not.toBe(requests[0]!.key);
    expect(createdEvents()).toEqual(["proj_2"]);
    expect(events.map(({ eventName }) => eventName)).not.toContain(
      "create_db:database_creation_failed"
    );
    expect(savedFiles()).toEqual([]);
  });

  it("a new database is also made when a lost answer came before that", async () => {
    await killDuringCreate();
    [...databases.values()][0]!.isGone = true;
    steps = [{ status: 503, error: "idempotency_unavailable" }];
    const second = await start(["--json"]);
    expect(JSON.parse(second.stdout)).toMatchObject({ projectId: "proj_2" });
    expect(requests).toHaveLength(4);
  });

  it("a refusal of the next run keeps the key: the database may exist", async () => {
    await killDuringCreate();
    steps = [{ status: 429, error: "RATE_LIMIT_EXCEEDED" }];
    expect((await start(["--json"])).exitCode).toBe(1);
    expect(JSON.parse((await start(["--json"])).stdout)).toMatchObject({ projectId: "proj_1" });
  });

  it("a refusal that is not about the key keeps its own hint, and the key", async () => {
    await killDuringCreate();
    const refusal = { status: 403, error: "forbidden" };
    steps = [refusal, refusal];
    const json = JSON.parse((await start(["--json"])).stdout);
    expect(json).toMatchObject({ error: "api_error", status: 403, retryable: false });
    expect(json.hint).toMatch(/^Running the same command again will fail the same way\. Check the message/);
    const plain = await start([]);
    expect(plain.exitCode).toBe(1);
    expect(plain.stderr).toContain(json.hint);
    expect(databases.size).toBe(1);

    // Once the service answers again, the run gets the first database.
    expect(JSON.parse((await start(["--json"])).stdout)).toMatchObject({ projectId: "proj_1" });
  });
});

describe("after a run that failed or was stopped", () => {
  /** The path is fine before the create and is a folder after it. */
  const failedEnvWrite = async () => {
    onCreated = () => fs.mkdirSync(path.join(workDir, "bad.env"));
    const result = await start(["--json", "--env", "bad.env"]);
    onCreated = undefined;
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Failed to write");
  };

  it("a failed --env write: the next run writes the same database", async () => {
    await failedEnvWrite();
    expect(createdEvents()).toEqual(["proj_1"]);

    const second = await start(["--json", "--env", ".env"]);
    expect(second.exitCode).toBe(0);
    expect(JSON.parse(second.stdout)).toMatchObject({ projectId: "proj_1", reused: true });
    expect(fs.readFileSync(path.join(workDir, ".env"), "utf8")).toContain("u:p2@db.test");
    expect(databases.size).toBe(1);
    // The first run sent it already.
    expect(createdEvents()).toEqual(["proj_1"]);
    expect(savedFiles()).toEqual([]);
  });

  it("a run without telemetry: the next one sends the event", async () => {
    onCreated = () => fs.mkdirSync(path.join(workDir, "bad.env"));
    await start(["--json", "--env", "bad.env", "--no-telemetry"]);
    onCreated = undefined;
    expect(createdEvents()).toEqual([]);
    await start(["--json"]);
    expect(createdEvents()).toEqual(["proj_1"]);
  });

  it("a lost answer: the next run gets the same database, and the hint says so", async () => {
    steps = ["drop", "drop", "drop"];
    const first = await start(["--json"]);
    expect(first.exitCode).toBe(1);
    expect(JSON.parse(first.stdout)).toMatchObject({
      retryable: true,
      hint: expect.stringContaining("Run the command again in this folder within an hour"),
    });
    const second = await start(["--json"]);
    expect(JSON.parse(second.stdout)).toMatchObject({ projectId: "proj_1", reused: true });
    expect(createdEvents()).toEqual(["proj_1"]);
  });

  it("a missing connection string: the next run gets one", async () => {
    hasConnectionString = false;
    const first = await start(["--json"]);
    expect(first.exitCode).toBe(1);
    expect(JSON.parse(first.stdout)).toMatchObject({
      error: "no_connection_string",
      retryable: true,
      hint: expect.stringContaining("Run create-db again in this folder"),
    });
    hasConnectionString = true;
    expect(JSON.parse((await start(["--json"])).stdout)).toMatchObject({
      projectId: "proj_1",
      connectionString: expect.any(String),
    });
  });

  it("a missing connection string: no key is kept when the command exits with 0", async () => {
    hasConnectionString = false;
    for (const args of [[], ["--quiet"], ["--env", ".env"]]) {
      expect((await start(args)).exitCode).toBe(0);
      expect(savedFiles()).toEqual([]);
    }
    expect(databases.size).toBe(3);
  });

  it("a missing connection string: the next one says that the database is not new", async () => {
    hasConnectionString = false;
    fs.writeFileSync(path.join(workDir, ".env"), "DATABASE_URL=postgresql://old\n");
    const first = JSON.parse((await start(["--json"])).stdout);
    expect(first).not.toHaveProperty("reused");
    const second = await start(["--json", "--env", ".env"]);
    expect(JSON.parse(second.stdout)).toMatchObject({
      error: "no_connection_string",
      projectId: first.projectId,
      reused: true,
    });
    expect(second.stderr).toContain("It may be for another database than CLAIM_URL");
    expect(second.stderr).not.toContain("the new database");
  });

  it("a missing connection string: the warning says what the next run does", async () => {
    hasConnectionString = false;
    const again = /^Warning: The database was created but .* Running create-db again creates another database\.$/m;
    const same = /^Warning: The database was created but .* Run create-db again in this folder within an hour/m;
    const sameKey = /^Warning: The database was created but .* Run the same command again with the same key and --region us-west-1 to get/m;
    for (const [args, exitCode, warning] of [
      [[], 0, again],
      [["--quiet"], 0, again],
      [["--env", ".env"], 0, again],
      [["--quiet", "--idempotency-key", randomUUID()], 0, sameKey],
      // Last, as its key is kept.
      [["--quiet", "--copy"], 1, same],
    ] as const) {
      const result = await start([...args]);
      expect(result.exitCode).toBe(exitCode);
      expect(result.stderr).toMatch(warning);
      expect(result.stderr).not.toContain("claimUrl");
      expect(result.stdout).not.toContain("Warning");
    }
    const count = databases.size;
    hasConnectionString = true;
    expect(JSON.parse((await start(["--json"])).stdout).reused).toBe(true);
    expect(databases.size).toBe(count);
  });

  it.each<[string[], number, string]>([
    [[], 0, "Running create-db again creates another database."],
    [["--copy"], 1, "Run create-db again in this folder within an hour of the first run"],
  ])("a terminal has the warning about a missing connection string too (%j)", async (args, code, text) => {
    hasConnectionString = false;
    const { exitCode, stdout, stderr } = await start(args, terminalEnv());
    expect(exitCode).toBe(code);
    expect(stdout).toContain("Connection details are not available.");
    expect(stderr).toContain("Warning: The database was created but the service returned no connection string.");
    expect(stderr).toContain(text);
  });

  it("a terminal says that no answer came, not that somebody canceled", async () => {
    steps = ["drop", "drop", "drop"];
    const { exitCode, stdout, stderr } = await start([], terminalEnv());
    expect(exitCode).toBe(1);
    expect(stdout).toContain("Error: The create service gave no usable answer.");
    expect(stdout + stderr).not.toMatch(/cancel/i);
    expect(stderr).toMatch(/The create request was sent, but its result is not known\. .*\nRun the command again/);
  });

  describe.each([
    ["a 408", 408, { status: 408, error: "busy" }],
    ["a success that can't be used", 201, "empty"],
  ] as const)("%s", (_, status, step) => {
    it.each<[string, string[], string]>([
      ["plain", [], "Run the command again in this folder within an hour"],
      ["--quiet", ["--quiet"], "Run the command again in this folder within an hour"],
      ["--json", ["--json"], "Run the command again in this folder within an hour"],
      [
        "--idempotency-key",
        ["--json", "--idempotency-key", "5b0c4a3e-93f1-4d6e-8a57-2f6f0c1f7a11"],
        "Run the same command again with the same key",
      ],
    ])("the hint says to run it again, and that works: %s", async (_, args, hint) => {
      steps = [step];
      const first = await start(args);
      expect(first.exitCode).toBe(1);
      expect(first.stderr + first.stdout).toContain(hint);
      expect(first.stderr + first.stdout).not.toContain("fail the same way");
      if (args.includes("--json")) {
        expect(JSON.parse(first.stdout)).toMatchObject({ status, retryable: true });
      }
      expect((await start(args)).exitCode).toBe(0);
      expect(requests[1]!.key).toBe(requests[0]!.key);
      expect(databases.size).toBe(1);
    });
  });

  it("a 409: the hint says to retry, and that works", async () => {
    const refusal = { status: 409, error: "other" };
    steps = [refusal, refusal];
    const first = await start(["--quiet"]);
    expect(first.exitCode).toBe(1);
    expect(first.stderr).toBe("No.\nRetry in a few seconds.");
    expect(JSON.parse((await start(["--json"])).stdout)).toMatchObject({
      status: 409,
      retryable: true,
      hint: "Retry in a few seconds.",
    });
    expect((await start(["--quiet"])).exitCode).toBe(0);
  });

  it.each<[string, () => void]>([
    ["a missing connection string", () => (hasConnectionString = false)],
    ["a lost answer", () => (steps = ["drop", "drop", "drop"])],
  ])("%s: the next run gets the same database at once in another container", async (_, fail) => {
    fail();
    expect((await start(["--json"])).exitCode).toBe(1);
    hasConnectionString = true;
    moveRunElsewhere();
    const second = await start(["--json"]);
    expect(JSON.parse(second.stdout)).toMatchObject({ projectId: "proj_1", reused: true });
    expect(databases.size).toBe(1);
  });

  it.runIf(process.platform !== "win32")(
    "a stopped wait (exit code 143): the next run gets the same database at once in another container",
    async () => {
      let run: ReturnType<typeof start> | undefined;
      const silent = await silentDatabase(() => void run!.kill("SIGTERM"));
      run = start(["--json"], { CREATE_DB_WAIT_MS: "15000" });
      expect((await run).exitCode).toBe(143);
      silent.close();
      moveRunElsewhere();
      expect(JSON.parse((await start(["--json"])).stdout)).toMatchObject({ projectId: "proj_1" });
    }
  );

  it.runIf(process.platform !== "win32" && process.getuid?.() !== 0)(
    "when the record can't be changed, the created event is still sent only once",
    async () => {
      hasConnectionString = false;
      onCreated = () => fs.chmodSync(savedFiles()[0]!, 0o400);
      expect((await start(["--json"])).exitCode).toBe(1);
      onCreated = undefined;
      const second = await start(["--json"]);
      expect(JSON.parse(second.stdout)).toMatchObject({ projectId: "proj_1" });
      expect(databases.size).toBe(1);
      expect(createdEvents()).toEqual(["proj_1"]);
    }
  );

  it.each([400, 409, 429])("a clear refusal (%i): no key is left", async (status) => {
    steps = [{ status, error: "other" }];
    expect((await start(["--json"])).exitCode).toBe(1);
    expect(requests).toHaveLength(1);
    expect(savedFiles()).toEqual([]);
  });
});

describe("a run that starts while another one is going", () => {
  it("gets its own database and leaves the first one's key alone", async () => {
    steps = ["hold"];
    const first = start(["--json"]);
    await vi.waitFor(() => expect(requests).toHaveLength(1), { timeout: 10_000 });
    const [file] = savedFiles();
    const record = fs.readFileSync(file!, "utf8");

    const second = await start(["--json"]);
    expect(JSON.parse(second.stdout)).toMatchObject({ projectId: "proj_2" });
    expect(fs.readFileSync(file!, "utf8")).toBe(record);

    releaseAll();
    expect(JSON.parse((await first).stdout)).toMatchObject({ projectId: "proj_1" });
    expect(createdEvents().sort()).toEqual(["proj_1", "proj_2"]);
    expect(savedFiles()).toEqual([]);
  });
});

describe("the saved key", () => {
  it("is not shown or reported, and its file is for this user only", async () => {
    await killDuringCreate([]);
    const [file] = savedFiles();
    const { key } = requests[0]!;
    expect(fs.readFileSync(file!, "utf8")).toContain(key);
    if (process.platform !== "win32") {
      expect(fs.statSync(file!).mode & 0o777).toBe(0o600);
      expect(fs.statSync(path.dirname(file!)).mode & 0o777).toBe(0o700);
    }
    const second = await start(["--env", ".env"]);
    const env = fs.readFileSync(path.join(workDir, ".env"), "utf8");
    for (const text of [file, second.stdout, second.stderr, env, JSON.stringify(events)]) {
      expect(text).not.toContain(key);
    }
  });

  it("is not needed: the create works when the folder can't be made", async () => {
    // A file in place of each cache folder.
    for (const name of [".cache", "Library", "create-db"]) {
      fs.writeFileSync(path.join(homeDir, name), "");
    }
    await killDuringCreate();
    const second = await start(["--json"]);
    expect(second.exitCode).toBe(0);
    expect(second.stderr).toBe("");
    expect(JSON.parse(second.stdout)).toMatchObject({ projectId: "proj_2" });
  });

  it("is not saved when the service does not know keys", async () => {
    health = {};
    await killDuringCreate();
    expect(requests[0]!.key).toBeUndefined();
    expect(savedFiles()).toEqual([]);
  });

  it.runIf(process.platform === "linux")("is not saved where .env says", async () => {
    fs.writeFileSync(path.join(workDir, ".env"), `XDG_CACHE_HOME=${workDir}/cache\n`);
    await killDuringCreate();
    expect(fs.readdirSync(workDir)).toEqual([".env"]);
    expect(savedFiles()).toHaveLength(1);
  });
});

describe("the user's own key", () => {
  const byFlag = (key: string): [string[], Record<string, string>] => [
    ["--json", "--region", "us-east-1", "--idempotency-key", key],
    {},
  ];
  const byEnv = (key: string): [string[], Record<string, string>] => [
    ["--json", "--region", "us-east-1"],
    { CREATE_DB_IDEMPOTENCY_KEY: key },
  ];

  it.each([
    ["--idempotency-key", byFlag],
    ["CREATE_DB_IDEMPOTENCY_KEY", byEnv],
  ])("in %s gives the same database, also after a success, and is not saved", async (_, given) => {
    const key = randomUUID();
    const first = await start(...given(key.toUpperCase()));
    const second = await start(...given(key));
    expect(requests.map((request) => request.key)).toEqual([key, key]);
    expect(JSON.parse(first.stdout)).toMatchObject({ projectId: "proj_1" });
    expect(JSON.parse(first.stdout)).not.toHaveProperty("reused");
    expect(JSON.parse(second.stdout)).toMatchObject({ projectId: "proj_1", reused: true });
    expect(createdEvents()).toEqual(["proj_1"]);
    expect(savedFiles()).toEqual([]);
    for (const text of [first.stdout, first.stderr, second.stdout, second.stderr]) {
      expect(text.toLowerCase()).not.toContain(key);
    }
    expect(JSON.stringify(events).toLowerCase()).not.toContain(key);
  });

  it("is a new database for the run whose first answer was lost", async () => {
    steps = ["drop"];
    const result = await start(...byFlag(randomUUID()));
    expect(JSON.parse(result.stdout)).toMatchObject({ projectId: "proj_1" });
    expect(JSON.parse(result.stdout)).not.toHaveProperty("reused");
    expect(createdEvents()).toEqual(["proj_1"]);
  });

  it("does not touch the key that an earlier run left", async () => {
    await killDuringCreate();
    const [file] = savedFiles();
    const record = fs.readFileSync(file!, "utf8");
    await start(...byEnv(randomUUID()));
    expect(databases.size).toBe(2);
    expect(fs.readFileSync(file!, "utf8")).toBe(record);
  });

  it.each([
    ["not a UUID", "my-repo-and-task"],
    ["another version", "6ba7b810-9dad-11d1-80b4-00c04fd430c8"],
    ["empty", ""],
  ])("is refused before anything is sent when it is %s", async (_, key) => {
    const result = await start(...byFlag(key));
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout)).toEqual({
      success: false,
      error: "invalid_idempotency_key",
      message: "--idempotency-key is not a version 4 UUID. No database was created.",
      retryable: false,
      hint: expect.stringContaining("uuidgen"),
    });
    if (key) expect(result.stdout + result.stderr).not.toContain(key);
    expect(requests).toEqual([]);
    expect(events).toEqual([]);
  });

  it("names the variable when that is wrong, also without --json", async () => {
    const result = await start([], { CREATE_DB_IDEMPOTENCY_KEY: "wrong-value" });
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("CREATE_DB_IDEMPOTENCY_KEY is not a version 4 UUID");
    expect(result.stderr).not.toContain("wrong-value");
  });

  it("is not read from .env", async () => {
    const key = randomUUID();
    fs.writeFileSync(path.join(workDir, ".env"), `CREATE_DB_IDEMPOTENCY_KEY=${key}\n`);
    expect((await start(["--json"])).exitCode).toBe(0);
    expect(requests[0]!.key).not.toBe(key);
  });

  it("fails before the create in a terminal too when the service does not know keys", async () => {
    health = {};
    const result = await start([], {
      ...terminalEnv(),
      CREATE_DB_IDEMPOTENCY_KEY: randomUUID(),
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("The create service does not support idempotency keys.");
    expect(requests).toEqual([]);
  });

  it("has the hint about uuidgen when the service refuses the key itself", async () => {
    steps = [{ status: 400, error: "invalid_idempotency_key" }];
    const result = await start(...byFlag(randomUUID()));
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      error: "api_error",
      status: 400,
      retryable: false,
      hint: expect.stringContaining("Use the output of uuidgen"),
    });
    expect(requests).toHaveLength(1);
  });

  it("fails before the create when the service does not know keys", async () => {
    health = {};
    const result = await start(...byFlag(randomUUID()));
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      error: "idempotency_unsupported",
      retryable: false,
    });
    expect(requests).toEqual([]);
  });

  it.each<[number, (database: Database) => void, string]>([
    [410, (database) => (database.isGone = true), "claimed or deleted"],
    [422, (database) => (database.region = "eu-west-3"), "--region and --ttl"],
    [403, (database) => (database.credentials = 5), "a connection string you already have"],
  ])("fails with a hint and makes no other database on a %i", async (status, change, hint) => {
    const key = randomUUID();
    await start(...byFlag(key));
    change([...databases.values()][0]!);
    const json = await start(...byFlag(key));
    expect(json.exitCode).toBe(1);
    expect(JSON.parse(json.stdout)).toMatchObject({
      error: "api_error",
      status,
      retryable: false,
      hint: expect.stringContaining(hint),
    });
    const plain = await start(["--region", "us-east-1", "--idempotency-key", key]);
    expect(plain.exitCode).toBe(1);
    expect(plain.stderr).toContain(hint);
    expect(databases.size).toBe(1);
    expect(requests).toHaveLength(3);
  });

  it.each<[number, (database: Database) => void, string]>([
    [410, (database) => (database.isGone = true), "claimed or deleted"],
    [422, (database) => (database.region = "eu-west-3"), "--region and --ttl"],
    [403, (database) => (database.credentials = 5), "a connection string you already have"],
  ])("has the same hint on a %i that comes after a lost answer", async (status, change, hint) => {
    onCreated = () => change([...databases.values()][0]!);
    steps = ["drop"];
    const result = await start(...byFlag(randomUUID()));
    expect(result.exitCode).toBe(1);
    expect(requests).toHaveLength(2);
    expect(JSON.parse(result.stdout)).toMatchObject({
      error: "api_error",
      status,
      retryable: false,
      hint: expect.stringContaining(hint),
    });
  });

  it("is refused when the variable is empty, as when its file is missing", async () => {
    const result = await start(...byEnv(""));
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ error: "invalid_idempotency_key" });
    expect(requests).toEqual([]);
  });

  it.each<[string, (key: string) => string[]]>([
    ["a misspelled flag", (key) => ["--idempotencykey=" + key]],
    ["a flag of another command", (key) => ["regions", "--idempotency-key=" + key]],
    ["a short flag", (key) => ["-k" + key]],
    ["the value of another flag", (key) => ["--no-wait", "--quiet=" + key]],
  ])("is not shown when it was given as %s", async (_, args) => {
    const key = randomUUID();
    for (const json of [[], ["--json"]]) {
      const result = await start([...args(key), ...json]);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toMatch(/unknown option|is invalid/);
      expect(result.stdout + result.stderr).not.toContain(key);
    }
  });

  it("gets the database of a lost answer with the region of the hint, also when another one is nearest", async () => {
    const env = { CREATE_DB_IDEMPOTENCY_KEY: randomUUID() };
    const run = async (...args: string[]) =>
      JSON.parse((await start(["--json", "--ttl", "2h", ...args], env)).stdout);
    closestRegion = "us-east-1";
    steps = ["drop", "drop", "drop"];
    expect((await run()).hint).toContain(
      "Run the same command again with the same key and --region us-east-1, best after a minute."
    );

    closestRegion = "eu-west-3";
    const refused = await run();
    expect(refused).toMatchObject({ error: "api_error", status: 422, retryable: false });
    expect(refused.hint).toContain("Without --region, the nearest region is used");

    expect(await run("--region", "us-east-1")).toMatchObject({ projectId: "proj_1", reused: true });
    expect(databases.size).toBe(1);
  });
});
