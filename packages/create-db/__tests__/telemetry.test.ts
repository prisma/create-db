import { agentQuestionVariant } from "../src/utils/agent-question-variant.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { createDatabaseCore } from "../src/core/database.js";
import { agentName } from "../src/utils/agent-env.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { version: PACKAGE_VERSION } = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, "../package.json"), "utf8")
);

const CONNECTION_STRING =
  "postgres://user:secret@db.example.test:5432/postgres";

/** The tests themselves may run under an agent. */
function clearAgentEnv() {
  for (const key of Object.keys(process.env)) {
    if (/^(CLAUDECODE$|CURSOR_AGENT$|CODEX_)/.test(key)) vi.stubEnv(key, undefined);
  }
}

function mockCreateService() {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    if (String(url).endsWith("/analytics")) {
      return new Response(null, { status: 202 });
    }
    return new Response(
      JSON.stringify({
        data: {
          id: "proj_1",
          database: {
            name: "db",
            region: { id: "eu-central-1" },
            connections: [
              {
                endpoints: { direct: { connectionString: CONNECTION_STRING } },
              },
            ],
          },
        },
      }),
      { status: 201 }
    );
  });
}

function createdEvent(fetchMock: ReturnType<typeof mockCreateService>) {
  const call = fetchMock.mock.calls.find(([url, init]) => {
    if (!String(url).endsWith("/analytics")) return false;
    const body = JSON.parse((init as RequestInit).body as string);
    return body.eventName === "create_db:database_created";
  });
  return JSON.parse((call?.[1] as RequestInit).body as string);
}

describe("create_db:database_created", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it.each([
    [{ CLAUDECODE: "1" }, "claude"],
    [{ CURSOR_AGENT: "1" }, "cursor"],
    [{ CODEX_CI: "1" }, "codex"],
    [{ CODEX_THREAD_ID: "private-thread-id" }, "codex"],
    [{ CLAUDECODE: "1", CODEX_CI: "1" }, "claude"],
    [{ CODEX_HOME: "/home/someone/.codex", OPENAI_API_KEY: "private-key" }, "none"],
    [{}, "none"],
  ])("names the agent, never the value of its variable (%j)", async (env, agent) => {
    expect(agentName(env)).toBe(agent);

    clearAgentEnv();
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    const fetchMock = mockCreateService();
    await createDatabaseCore(
      "eu-central-1",
      "https://create.example.test",
      "https://claim.example.test"
    );
    const event = createdEvent(fetchMock);
    expect(event.properties.agent).toBe(agent);
    expect(JSON.stringify(event)).not.toMatch(/private-|\/home\/someone/);
  });

  it("records the platform, CLI version and project id, plus the caller's properties", async () => {
    clearAgentEnv();
    const fetchMock = mockCreateService();

    await createDatabaseCore(
      "eu-central-1",
      "https://create.example.test",
      "https://claim.example.test",
      undefined,
      "run-1",
      "cli",
      undefined,
      { "has-json-flag": true }
    );

    const event = createdEvent(fetchMock);
    expect(event.properties).toEqual({
      distinct_id: "run-1",
      region: "eu-central-1",
      utm_source: "create-db",
      "project-id": "proj_1",
      "claim-message-variant": "final",
      "agent-question-variant": agentQuestionVariant("proj_1"),
      "agent-signup-variant": "off",
      agent: "none",
      "cli-version": PACKAGE_VERSION,
      platform: process.platform,
      "has-json-flag": true,
      "create-duration-ms": expect.any(Number),
      "total-duration-ms": expect.any(Number),
    });
  });

  it("leaves has-json-flag out for the programmatic API", async () => {
    const fetchMock = mockCreateService();

    await createDatabaseCore(
      "eu-central-1",
      "https://create.example.test",
      "https://claim.example.test",
      undefined,
      undefined,
      "programmatic"
    );

    const event = createdEvent(fetchMock);
    expect(event.properties).not.toHaveProperty("has-json-flag");
    // The process may have run for days before it called create().
    expect(event.properties).not.toHaveProperty("total-duration-ms");
    expect(event.properties["create-duration-ms"]).toEqual(expect.any(Number));
    expect(event.properties["project-id"]).toBe("proj_1");
  });

  it("never sends the connection string or the claim URL", async () => {
    const fetchMock = mockCreateService();

    await createDatabaseCore(
      "eu-central-1",
      "https://create.example.test",
      "https://claim.example.test",
      undefined,
      "run-1",
      "cli",
      undefined,
      { "has-json-flag": false }
    );

    const body = JSON.stringify(createdEvent(fetchMock));
    expect(body).not.toContain(CONNECTION_STRING);
    expect(body).not.toContain("claim.example.test");
  });
});
