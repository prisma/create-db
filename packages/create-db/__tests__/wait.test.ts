import { afterEach, describe, expect, it, vi } from "vitest";

import { readinessWarning } from "../src/cli/errors.js";
import { createDatabaseCore, type CreateDatabaseOptions } from "../src/core/database.js";
import type { WaitResult } from "../src/core/readiness.js";
import { waitCapFromEnv } from "../src/core/services.js";
import { startFakePostgres, type FakePostgres } from "./fake-postgres.js";

// The wait as create() and the CLI's create see it: what it adds to the
// result, what it sends as an event, and that it can never fail the create.
// The create service is a mocked fetch and the wait itself is injected, so
// nothing here reaches a real database.

const DIRECT = "postgresql://user:not-a-real-secret@db.example.test:5432/postgres";
const POOLED = "postgresql://user:not-a-real-pooled-secret@pooled.db.example.test:5432/postgres";

type AnalyticsEvent = { eventName: string; properties: Record<string, unknown> };

function mockCreateService(
  endpoints: Record<string, unknown> = {
    direct: { connectionString: DIRECT },
    pooled: { connectionString: POOLED },
  },
  status = 201
) {
  const order: string[] = [];
  const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    if (String(url).endsWith("/analytics")) {
      order.push(JSON.parse((init as RequestInit).body as string).eventName);
      return new Response(null, { status: 202 });
    }
    order.push("create");
    return new Response(
      JSON.stringify(
        status === 201
          ? {
              data: {
                id: "proj_1",
                database: {
                  name: "db",
                  region: { id: "eu-central-1" },
                  connections: [{ endpoints }],
                },
              },
            }
          : { error: { message: "Internal error", status } }
      ),
      { status }
    );
  });
  const events = (): AnalyticsEvent[] =>
    fetchMock.mock.calls
      .filter(([url]) => String(url).endsWith("/analytics"))
      .map(([, init]) => JSON.parse((init as RequestInit).body as string));
  return { fetchMock, events, order };
}

const READY: WaitResult = {
  direct: { outcome: "ready", ms: 2100, attempts: 3, lastFailure: "server_error" },
  pooled: { outcome: "ready", ms: 16_700, attempts: 9, lastFailure: "timeout" },
  waitMs: 16_700,
  capMs: 30_000,
};

const create = (options?: CreateDatabaseOptions, source: "cli" | "programmatic" = "cli") =>
  createDatabaseCore(
    "eu-central-1",
    "https://create.example.test",
    "https://claim.example.test",
    undefined,
    "run-1",
    source,
    undefined,
    undefined,
    options
  );

describe("create with the wait", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("does not wait unless asked to: the result and the events are as before", async () => {
    const { events } = mockCreateService();
    const waitUntilReady = vi.fn();

    const result = await create({ waitUntilReady });

    expect(waitUntilReady).not.toHaveBeenCalled();
    expect(result).not.toHaveProperty("ready");
    expect(result).not.toHaveProperty("pooledReady");
    expect(events().map((event) => event.eventName)).toEqual(["create_db:database_created"]);
  });

  it.each(["cli", "programmatic"] as const)(
    "waits on both connection strings and says they are ready (%s)",
    async (source) => {
      mockCreateService();
      const waitUntilReady = vi.fn(async () => READY);

      const result = await create({ wait: true, waitUntilReady }, source);

      expect(waitUntilReady).toHaveBeenCalledExactlyOnceWith(DIRECT, POOLED, {});
      expect(result).toMatchObject({ success: true, ready: true, pooledReady: true });
      // New fields sit right after the connection strings; the rest keeps its order.
      expect(Object.keys(result)).toEqual([
        "success",
        "connectionString",
        "pooledConnectionString",
        "ready",
        "pooledReady",
        "claimUrl",
        "deletionDate",
        "region",
        "name",
        "projectId",
        "userAgent",
      ]);
    }
  );

  it("passes the limit on", async () => {
    mockCreateService();
    const waitUntilReady = vi.fn(async () => READY);

    await create({ wait: true, waitCapMs: 1500, waitUntilReady });

    expect(waitUntilReady).toHaveBeenCalledExactlyOnceWith(DIRECT, POOLED, { capMs: 1500 });
  });

  it("passes the signal on, next to the limit", async () => {
    mockCreateService();
    const waitUntilReady = vi.fn(async () => READY);
    const { signal } = new AbortController();

    await create({ wait: true, signal, waitUntilReady });
    await create({ wait: true, signal, waitCapMs: 1500, waitUntilReady });

    expect(waitUntilReady).toHaveBeenNthCalledWith(1, DIRECT, POOLED, { signal });
    expect(waitUntilReady).toHaveBeenNthCalledWith(2, DIRECT, POOLED, { capMs: 1500, signal });
  });

  it("leaves pooledReady out without a pooled connection string", async () => {
    mockCreateService({ direct: { connectionString: DIRECT } });
    const waitUntilReady = vi.fn(async () => ({ ...READY, pooled: undefined }));

    const result = await create({ wait: true, waitUntilReady });

    expect(waitUntilReady).toHaveBeenCalledExactlyOnceWith(DIRECT, undefined, {});
    expect(result).toMatchObject({ ready: true });
    expect(result).not.toHaveProperty("pooledReady");
  });

  it.each([
    ["timeout", "timeout", false, false],
    ["ready", "timeout", true, false],
    ["unreachable", "unreachable", false, false],
    // Stopped by the caller: like the limit, what had not answered is false.
    ["interrupted", "interrupted", false, false],
    ["ready", "interrupted", true, false],
    ["interrupted", "ready", false, true],
  ] as const)(
    "still succeeds when the wait ends with %s / %s",
    async (direct, pooled, ready, pooledReady) => {
      mockCreateService();
      const waitUntilReady = vi.fn(
        async (): Promise<WaitResult> => ({
          direct: { outcome: direct, ms: 30_000, attempts: 12, lastFailure: "server_error" },
          pooled: { outcome: pooled, ms: 30_000, attempts: 8, lastFailure: "timeout" },
          waitMs: 30_000,
          capMs: 30_000,
        })
      );

      const result = await create({ wait: true, waitUntilReady });

      expect(result).toMatchObject({
        success: true,
        connectionString: DIRECT,
        pooledConnectionString: POOLED,
        ready,
        pooledReady,
      });
    }
  );

  it("says nothing about readiness when the check could not be made", async () => {
    mockCreateService();
    const waitUntilReady = vi.fn(
      async (): Promise<WaitResult> => ({
        direct: { outcome: "unsupported", ms: 0, attempts: 1, lastFailure: "auth_method" },
        pooled: { outcome: "unsupported", ms: 0, attempts: 1, lastFailure: "auth_method" },
        waitMs: 0,
        capMs: 30_000,
      })
    );

    const result = await create({ wait: true, waitUntilReady });

    expect(result).toMatchObject({ success: true, connectionString: DIRECT });
    expect(result).not.toHaveProperty("ready");
    expect(result).not.toHaveProperty("pooledReady");
  });

  it("still succeeds when the wait itself throws", async () => {
    const { events } = mockCreateService();
    const waitUntilReady = vi.fn(async () => {
      throw new Error("boom");
    });

    const result = await create({ wait: true, waitUntilReady });

    expect(result).toMatchObject({ success: true, connectionString: DIRECT });
    expect(result).not.toHaveProperty("ready");
    expect(events().map((event) => event.eventName)).toEqual(["create_db:database_created"]);
  });

  it("does not wait when the service returned no connection string", async () => {
    mockCreateService({});
    const waitUntilReady = vi.fn(async () => READY);

    const result = await create({ wait: true, waitUntilReady }, "programmatic");

    expect(waitUntilReady).not.toHaveBeenCalled();
    expect(result).toMatchObject({ success: true, connectionString: null });
    expect(result).not.toHaveProperty("ready");
  });

  it("does not wait when the create failed", async () => {
    mockCreateService(undefined, 500);
    const waitUntilReady = vi.fn(async () => READY);

    const result = await create({ wait: true, waitUntilReady });

    expect(result.success).toBe(false);
    expect(waitUntilReady).not.toHaveBeenCalled();
  });

  it("tells the caller when the wait starts and how it ended", async () => {
    mockCreateService();
    const calls: string[] = [];
    const onWaitEnd = vi.fn(() => calls.push("end"));

    await create({
      wait: true,
      waitUntilReady: async () => {
        calls.push("wait");
        return READY;
      },
      onWaitStart: () => calls.push("start"),
      onWaitEnd,
    });

    expect(calls).toEqual(["start", "wait", "end"]);
    expect(onWaitEnd).toHaveBeenCalledExactlyOnceWith(READY);
  });

  describe("events", () => {
    it("sends database_created before the wait, as before, then one event with the wait's time and outcome", async () => {
      const { events, order } = mockCreateService();
      const waitUntilReady = vi.fn(async () => {
        order.push("wait");
        return READY;
      });

      await create({ wait: true, waitUntilReady });

      expect(order).toEqual([
        "create",
        "create_db:database_created",
        "wait",
        "create_db:database_wait_finished",
      ]);
      const [created, waited] = events();
      expect(Object.keys(created!.properties).some((key) => key.includes("wait"))).toBe(false);
      expect(waited).toEqual({
        eventName: "create_db:database_wait_finished",
        properties: {
          distinct_id: "run-1",
          region: "eu-central-1",
          "project-id": "proj_1",
          "cli-version": expect.any(String),
          "wait-ms": 16_700,
          "wait-cap-ms": 30_000,
          "wait-outcome": "ready",
          "direct-wait-outcome": "ready",
          "direct-wait-ms": 2100,
          "direct-wait-attempts": 3,
          "direct-wait-last-failure": "server_error",
          "pooled-wait-outcome": "ready",
          "pooled-wait-ms": 16_700,
          "pooled-wait-attempts": 9,
          "pooled-wait-last-failure": "timeout",
        },
      });
    });

    it("records a wait that reached the limit", async () => {
      const { events } = mockCreateService({ direct: { connectionString: DIRECT } });

      await create({
        wait: true,
        waitUntilReady: async () => ({
          direct: { outcome: "timeout", ms: 30_000, attempts: 31, lastFailure: "server_error" },
          waitMs: 30_000,
          capMs: 30_000,
        }),
      });

      expect(events()[1]!.properties).toMatchObject({
        "wait-ms": 30_000,
        "wait-outcome": "timeout",
        "direct-wait-outcome": "timeout",
        "direct-wait-attempts": 31,
      });
      expect(events()[1]!.properties).not.toHaveProperty("pooled-wait-outcome");
    });

    it("records the pooled outcome as the wait's outcome when only the pooled string is not ready", async () => {
      const { events } = mockCreateService();

      await create({
        wait: true,
        waitUntilReady: async () => ({
          direct: { outcome: "ready", ms: 2000, attempts: 2, lastFailure: "server_error" },
          pooled: { outcome: "timeout", ms: 30_000, attempts: 8, lastFailure: "timeout" },
          waitMs: 30_000,
          capMs: 30_000,
        }),
      });

      expect(events()[1]!.properties).toMatchObject({
        "wait-outcome": "timeout",
        "direct-wait-outcome": "ready",
        "pooled-wait-outcome": "timeout",
      });
    });

    it("records a wait that the caller stopped as interrupted", async () => {
      const { events } = mockCreateService();

      const result = await create({
        wait: true,
        signal: AbortSignal.abort(),
        waitUntilReady: async () => ({
          direct: { outcome: "ready", ms: 2000, attempts: 3, lastFailure: "server_error" },
          pooled: { outcome: "interrupted", ms: 4200, attempts: 5, lastFailure: "timeout" },
          waitMs: 4200,
          capMs: 30_000,
        }),
      });

      expect(result).toMatchObject({ success: true, ready: true, pooledReady: false });
      expect(events().map((event) => event.eventName)).toEqual([
        "create_db:database_created",
        "create_db:database_wait_finished",
      ]);
      expect(events()[1]!.properties).toMatchObject({
        "wait-ms": 4200,
        "wait-outcome": "interrupted",
        "direct-wait-outcome": "ready",
        "pooled-wait-outcome": "interrupted",
        "pooled-wait-attempts": 5,
      });
    });

    it("records interrupted as the wait's outcome when the direct string had not answered", async () => {
      const { events } = mockCreateService({ direct: { connectionString: DIRECT } });

      await create({
        wait: true,
        waitUntilReady: async () => ({
          direct: { outcome: "interrupted", ms: 900, attempts: 3, lastFailure: "server_error" },
          waitMs: 900,
          capMs: 30_000,
        }),
      });

      expect(events()[1]!.properties).toMatchObject({
        "wait-outcome": "interrupted",
        "direct-wait-outcome": "interrupted",
        "direct-wait-ms": 900,
      });
    });

    it("never sends a connection string, a host, a user or a password", async () => {
      const { fetchMock } = mockCreateService();

      await create({ wait: true, waitUntilReady: async () => READY });

      const sent = fetchMock.mock.calls
        .filter(([url]) => String(url).endsWith("/analytics"))
        .map(([, init]) => String((init as RequestInit).body))
        .join("\n");
      expect(sent).toContain("create_db:database_wait_finished");
      for (const secret of [
        "postgresql://",
        "not-a-real-secret",
        "not-a-real-pooled-secret",
        "db.example.test",
      ]) {
        expect(sent).not.toContain(secret);
      }
    });
  });
});

describe("create() from the package", () => {
  let server: FakePostgres | undefined;

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.resetModules();
    await server?.close();
    server = undefined;
  });

  async function createWith(
    options: { wait?: boolean; signal?: AbortSignal } | undefined,
    env?: string
  ) {
    // Twice "starting", as a new database answers, then ready.
    server = await startFakePostgres({ behavior: (n) => (n <= 2 ? "starting" : "ready") });
    mockCreateService({ direct: { connectionString: server.url({ sslmode: "disable" }) } });
    if (env === undefined) vi.stubEnv("CREATE_DB_WAIT_MS", undefined);
    else vi.stubEnv("CREATE_DB_WAIT_MS", env);
    const { create: createFromPackage } = await import("../src/index.js");
    return createFromPackage(options);
  }

  it("waits by default, until the database answers", async () => {
    const result = await createWith(undefined);

    expect(result).toMatchObject({ success: true, ready: true });
    expect(server).toMatchObject({ connections: 3, queries: 1 });
  });

  it("returns at once with wait: false, without ready and without a connection", async () => {
    const result = await createWith({ wait: false });

    expect(result).toMatchObject({ success: true });
    expect(result).not.toHaveProperty("ready");
    expect(server!.connections).toBe(0);
  });

  it("returns at once with CREATE_DB_WAIT_MS=0", async () => {
    const result = await createWith(undefined, "0");

    expect(result).not.toHaveProperty("ready");
    expect(server!.connections).toBe(0);
  });

  it("returns ready: false at the limit from CREATE_DB_WAIT_MS", async () => {
    server = await startFakePostgres({ behavior: () => "starting" });
    mockCreateService({ direct: { connectionString: server.url({ sslmode: "disable" }) } });
    vi.stubEnv("CREATE_DB_WAIT_MS", "400");
    const { create: createFromPackage } = await import("../src/index.js");
    const started = performance.now();

    const result = await createFromPackage();

    expect(result).toMatchObject({ success: true, ready: false });
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it("stops the wait when the signal aborts and returns the database, with ready: false", async () => {
    server = await startFakePostgres({ behavior: () => "hang" });
    const connectionString = server.url({ sslmode: "disable" });
    const { events } = mockCreateService({ direct: { connectionString } });
    vi.stubEnv("CREATE_DB_WAIT_MS", undefined);
    const { create: createFromPackage } = await import("../src/index.js");
    const controller = new AbortController();
    const signalListeners = () =>
      process.listenerCount("SIGINT") + process.listenerCount("SIGTERM");
    const listenersBefore = signalListeners();
    const started = performance.now();

    const creating = createFromPackage({ signal: controller.signal });
    await vi.waitFor(() => expect(server!.connections).toBe(1));
    // create() listens for no process signal: stopping it is the caller's call.
    expect(signalListeners()).toBe(listenersBefore);
    controller.abort();
    const result = await creating;

    expect(result).toMatchObject({ success: true, connectionString, ready: false });
    // Far below the 30 s the wait would have taken.
    expect(performance.now() - started).toBeLessThan(2000);
    await vi.waitFor(() => expect(server!.openSockets()).toBe(0));
    expect(events().at(-1)).toMatchObject({
      eventName: "create_db:database_wait_finished",
      properties: { "wait-outcome": "interrupted", "direct-wait-attempts": 1 },
    });
  });

  it("still creates the database when the signal has already aborted: only the wait is stopped", async () => {
    const result = await createWith({ signal: AbortSignal.abort() });

    expect(result).toMatchObject({ success: true, ready: false });
    expect(server!.connections).toBe(0);
  });

  it("waits as usual with a signal that never aborts", async () => {
    const result = await createWith({ signal: new AbortController().signal });

    expect(result).toMatchObject({ success: true, ready: true });
    expect(server).toMatchObject({ connections: 3, queries: 1 });
  });
});

describe("waitCapFromEnv", () => {
  it.each([
    ["0", 0],
    ["1500", 1500],
    [" 30000 ", 30_000],
    ["300000", 300_000],
  ])("reads %j", (value, expected) => {
    expect(waitCapFromEnv({ CREATE_DB_WAIT_MS: value })).toBe(expected);
  });

  it.each(["300001", "3600000", "999999999"])(
    "treats %j, more than 5 minutes, as 300000",
    (value) => {
      expect(waitCapFromEnv({ CREATE_DB_WAIT_MS: value })).toBe(300_000);
    }
  );

  it.each([undefined, "", "soon", "-1", "1.5", "10s", "1e3", "12345678901"])(
    "ignores %j",
    (value) => {
      expect(waitCapFromEnv({ CREATE_DB_WAIT_MS: value })).toBeUndefined();
    }
  );
});

describe("readinessWarning", () => {
  const hosts = { direct: "db.example.test:5432", pooled: "pooled.db.example.test:5432" };
  const target = (outcome: WaitResult["direct"]["outcome"], lastFailure?: string) => ({
    outcome,
    ms: 30_000,
    attempts: 5,
    ...(lastFailure ? { lastFailure } : {}),
  });
  const wait = (
    direct: WaitResult["direct"],
    pooled?: WaitResult["direct"],
    capMs = 30_000
  ): WaitResult => ({ direct, ...(pooled ? { pooled } : {}), waitMs: capMs, capMs });

  it("says nothing when every connection string answered", () => {
    expect(readinessWarning(wait(target("ready"), target("ready")), hosts)).toBeUndefined();
    expect(readinessWarning(wait(target("ready")), hosts)).toBeUndefined();
  });

  it("says nothing when the check could not be made", () => {
    expect(readinessWarning(wait(target("unsupported", "auth_method")), hosts)).toBeUndefined();
  });

  it("says to retry, not to create another database, when the limit was reached", () => {
    expect(readinessWarning(wait(target("timeout", "server_error"), target("timeout")), hosts)).toEqual({
      code: "database_not_ready",
      message:
        "The database was created but did not accept a connection within 30 s. It may need a few more seconds: retry the connection instead of creating another database.",
    });
  });

  it("names the limit that was used", () => {
    expect(readinessWarning(wait(target("timeout"), undefined, 500), hosts)?.message).toContain(
      "within 500 ms"
    );
  });

  it("says which connection string is not ready when only the pooled one is not", () => {
    expect(readinessWarning(wait(target("ready"), target("timeout", "timeout")), hosts)).toEqual({
      code: "database_not_ready",
      message:
        "The pooled connection string did not accept a connection within 30 s; the direct one did. Retry it in a few seconds, or use the direct connection string until then.",
    });
  });

  it("says that the direct connection string works while the pooled one is not ready yet", () => {
    expect(readinessWarning(wait(target("ready"), target("pending", "timeout")), hosts)).toEqual({
      code: "pooled_not_ready",
      message:
        "The pooled connection string does not accept connections yet; the direct one does. It usually needs up to 20 more seconds: retry it, or use the direct connection string until then. Do not create another database.",
    });
  });

  it("names the host and the error code when the machine cannot reach the database", () => {
    expect(
      readinessWarning(wait(target("unreachable", "ECONNREFUSED"), target("unreachable")), hosts)
    ).toEqual({
      code: "database_unreachable",
      message:
        "Could not reach db.example.test:5432 from this machine (ECONNREFUSED), so the new database was not checked. It was created: if this network blocks that port, connect from one that allows it.",
    });
    expect(
      readinessWarning(wait(target("ready"), target("unreachable", "ENOTFOUND")), hosts)
    ).toEqual({
      code: "database_unreachable",
      message:
        "Could not reach pooled.db.example.test:5432 from this machine (ENOTFOUND), so the pooled connection string was not checked. The direct one answered.",
    });
  });

  it("says that the wait was stopped, and still not to create another database", () => {
    const stopped = {
      code: "database_wait_interrupted",
      message:
        "The wait was stopped before the database accepted a connection. It was created and may need a few more seconds: retry the connection instead of creating another database.",
    };
    expect(readinessWarning(wait(target("interrupted")), hosts)).toEqual(stopped);
    expect(
      readinessWarning(wait(target("interrupted", "server_error"), target("interrupted")), hosts)
    ).toEqual(stopped);
    expect(readinessWarning(wait(target("interrupted"), target("ready")), hosts)).toEqual(stopped);
  });

  it("says that only the pooled connection string had not answered when the wait was stopped", () => {
    expect(readinessWarning(wait(target("ready"), target("interrupted", "timeout")), hosts)).toEqual({
      code: "database_wait_interrupted",
      message:
        "The wait was stopped before the pooled connection string accepted a connection; the direct one did. Retry it in a few seconds, or use the direct connection string until then.",
    });
  });

  it("says the wait was stopped rather than what else it found", () => {
    const warning = readinessWarning(
      wait(target("unreachable", "ECONNREFUSED"), target("interrupted")),
      hosts
    );
    expect(warning?.code).toBe("database_wait_interrupted");
    expect(warning?.message).not.toMatch(/direct one did/);
  });

  it("does not say the direct connection string answered when it was not checked", () => {
    const notReady = readinessWarning(
      wait(target("unsupported", "not_postgres_url"), target("timeout", "timeout")),
      hosts
    );
    expect(notReady?.code).toBe("database_not_ready");
    expect(notReady?.message).toMatch(/^The pooled connection string did not accept a connection within 30 s\./);
    expect(notReady?.message).not.toMatch(/direct/);

    const unreachable = readinessWarning(
      wait(target("unsupported", "not_postgres_url"), target("unreachable", "ENOTFOUND")),
      hosts
    );
    expect(unreachable?.code).toBe("database_unreachable");
    expect(unreachable?.message).toContain("so the pooled connection string was not checked.");
    expect(unreachable?.message).not.toMatch(/direct|answered/);
  });

  it("is one line", () => {
    for (const result of [
      wait(target("timeout"), target("timeout")),
      wait(target("unreachable", "ECONNREFUSED")),
      wait(target("ready"), target("pending")),
      wait(target("ready"), target("timeout")),
      wait(target("ready"), target("unreachable", "ENOTFOUND")),
      wait(target("interrupted"), target("interrupted")),
      wait(target("ready"), target("interrupted")),
    ]) {
      expect(readinessWarning(result, hosts)!.message).not.toContain("\n");
    }
  });
});
