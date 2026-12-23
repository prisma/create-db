import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import net, { type AddressInfo } from "node:net";

import {
  DEFAULT_WAIT_CAP_MS,
  connectionHost,
  probeConnection,
  waitUntilReady,
  type ProbeResult,
} from "../src/core/readiness.js";
import {
  pskClientOptions,
  startFakePostgres,
  type FakePostgres,
} from "./fake-postgres.js";

// The probe runs against a stand-in server on 127.0.0.1 and the wait against
// an injected probe with fake timers, so no test reaches a real database.

const PASSWORD = "not-a-real-secret";

/** Wait until the stand-in saw the client leave. */
async function settled(server: FakePostgres) {
  await vi.waitFor(() => expect(server.openSockets()).toBe(0));
}

describe("probeConnection", () => {
  let server: FakePostgres | undefined;

  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  it.each(["trust", "password", "scram"] as const)(
    "logs in with %s, runs one query and says goodbye",
    async (auth) => {
      server = await startFakePostgres({ auth });

      const result = await probeConnection(server.url({ sslmode: "disable" }), { timeoutMs: 2000 });

      expect(result).toEqual({ ok: true });
      await settled(server);
      expect(server).toMatchObject({ connections: 1, queries: 1, terminated: 1, rejected: 0 });
    }
  );

  it.each(["password", "scram"] as const)(
    "is not ready with a wrong password (%s)",
    async (auth) => {
      server = await startFakePostgres({ auth });

      const result = await probeConnection(
        server.url({ sslmode: "disable", password: "another-password" }),
        { timeoutMs: 2000 }
      );

      expect(result).toEqual({ ok: false, reason: "not_ready", code: "28P01" });
      expect(server).toMatchObject({ queries: 0, rejected: 1 });
    }
  );

  it("is not ready when a SCRAM server's signature does not match, and runs no query", async () => {
    server = await startFakePostgres({ auth: "scram", wrongScramSignature: true });

    const result = await probeConnection(server.url({ sslmode: "disable" }), { timeoutMs: 2000 });

    expect(result).toEqual({ ok: false, reason: "not_ready", code: "scram_server_signature" });
    await settled(server);
    expect(server).toMatchObject({ queries: 0, rejected: 0 });
  });

  it("is not ready while the database is starting: an error without an SQLSTATE", async () => {
    server = await startFakePostgres({ behavior: () => "starting" });

    const result = await probeConnection(server.url({ sslmode: "disable" }), { timeoutMs: 2000 });

    expect(result).toEqual({ ok: false, reason: "not_ready", code: "server_error" });
    await settled(server);
  });

  it("reports the SQLSTATE of a server error and never its message", async () => {
    server = await startFakePostgres({ behavior: () => "sqlstate" });

    const result = await probeConnection(server.url({ sslmode: "disable" }), { timeoutMs: 2000 });

    expect(result).toEqual({ ok: false, reason: "not_ready", code: "57P03" });
  });

  it("is not ready when the server accepts the connection and never answers", async () => {
    server = await startFakePostgres({ behavior: () => "hang" });
    const started = performance.now();

    const result = await probeConnection(server.url({ sslmode: "disable" }), { timeoutMs: 150 });

    expect(result).toEqual({ ok: false, reason: "not_ready", code: "timeout" });
    expect(performance.now() - started).toBeLessThan(1000);
    // The attempt's socket is closed when it gives up.
    await settled(server);
  });

  it("is not ready when the server closes the connection", async () => {
    server = await startFakePostgres({ behavior: () => "close" });

    const result = await probeConnection(server.url({ sslmode: "disable" }), { timeoutMs: 2000 });

    expect(result).toMatchObject({ ok: false, reason: "not_ready" });
  });

  it("is unreachable when nothing listens on the port", async () => {
    const closed = net.createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));

    const result = await probeConnection(
      `postgresql://user:${PASSWORD}@127.0.0.1:${port}/postgres?sslmode=disable`,
      { timeoutMs: 2000 }
    );

    expect(result).toEqual({ ok: false, reason: "unreachable", code: "ECONNREFUSED" });
  });

  it.each(["unknown", "md5"] as const)(
    "cannot check a login method it does not speak (%s), and sends no password",
    async (auth) => {
      server = await startFakePostgres({ auth });

      const result = await probeConnection(server.url({ sslmode: "disable" }), { timeoutMs: 2000 });

      expect(result).toEqual({ ok: false, reason: "unsupported", code: "auth_method" });
      expect(server).toMatchObject({ queries: 0, rejected: 0 });
    }
  );

  it.each([
    "prisma+postgres://service.example.test/?api_key=not-a-real-key",
    "mysql://user:pw@db.example.test:3306/app",
    "not a url",
    "",
  ])("cannot check %j and opens no connection", async (connectionString) => {
    expect(await probeConnection(connectionString, { timeoutMs: 2000 })).toEqual({
      ok: false,
      reason: "unsupported",
      code: "not_postgres_url",
    });
  });

  describe("TLS", () => {
    const psk = Buffer.from("00112233445566778899aabbccddeeff", "hex");

    it("uses TLS by default and sends the login over it", async () => {
      server = await startFakePostgres({ auth: "scram", tlsPsk: psk });

      const result = await probeConnection(server.url(), {
        timeoutMs: 2000,
        tls: pskClientOptions(psk),
      });

      expect(result).toEqual({ ok: true });
      await settled(server);
      expect(server).toMatchObject({ queries: 1, terminated: 1, sawPlaintextStartup: false });
    });

    it("uses TLS for sslmode=require", async () => {
      server = await startFakePostgres({ tlsPsk: psk });

      const result = await probeConnection(server.url({ sslmode: "require" }), {
        timeoutMs: 2000,
        tls: pskClientOptions(psk),
      });

      expect(result).toEqual({ ok: true });
      expect(server.sawPlaintextStartup).toBe(false);
    });

    it("gives up when the TLS handshake fails, without sending the login", async () => {
      server = await startFakePostgres({ tlsPsk: psk });

      // No key on the client: the handshake cannot finish.
      const result = await probeConnection(server.url(), { timeoutMs: 2000 });

      expect(result).toMatchObject({ ok: false, reason: "unreachable" });
      expect(server).toMatchObject({ queries: 0, rejected: 0, sawPlaintextStartup: false });
    });

    it("never falls back to an unencrypted login when the server refuses TLS", async () => {
      server = await startFakePostgres({ tlsAnswer: "N" });

      const result = await probeConnection(server.url(), { timeoutMs: 2000 });

      expect(result).toEqual({ ok: false, reason: "unreachable", code: "tls_refused" });
      expect(server).toMatchObject({ queries: 0, rejected: 0, sawPlaintextStartup: false });
    });
  });

  it("never puts the password or the user in its result", async () => {
    server = await startFakePostgres({ behavior: () => "starting" });
    const results = [
      await probeConnection(server.url({ sslmode: "disable" }), { timeoutMs: 2000 }),
      await probeConnection(server.url({ sslmode: "disable", password: "wrong-secret" }), {
        timeoutMs: 2000,
      }),
      await probeConnection(`postgresql://user:${PASSWORD}@127.0.0.1:1/postgres`, { timeoutMs: 2000 }),
    ];

    const text = JSON.stringify(results);
    expect(text).not.toContain(PASSWORD);
    expect(text).not.toContain("wrong-secret");
    expect(text).not.toContain("user");
  });
});

describe("connectionHost", () => {
  it("names the host and port, never the user or the password", () => {
    expect(
      connectionHost("postgresql://someone:not-a-real-secret@db.example.test:5432/postgres?sslmode=require")
    ).toBe("db.example.test:5432");
    expect(connectionHost("postgres://someone:not-a-real-secret@db.example.test/postgres")).toBe(
      "db.example.test:5432"
    );
    expect(connectionHost("prisma+postgres://service.example.test/?api_key=k")).toBeUndefined();
  });
});

describe("waitUntilReady", () => {
  const DIRECT = "postgresql://user:not-a-real-secret@db.example.test:5432/postgres";
  const POOLED = "postgresql://user:not-a-real-secret@pooled.db.example.test:5432/postgres";
  const NOT_READY: ProbeResult = { ok: false, reason: "not_ready", code: "server_error" };
  const UNREACHABLE: ProbeResult = { ok: false, reason: "unreachable", code: "ECONNREFUSED" };

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** A probe that answers at once, from a list of results per connection string. */
  function scripted(script: Record<string, ProbeResult[]>, fallback: ProbeResult = NOT_READY) {
    const calls: { target: string; at: number; timeoutMs: number }[] = [];
    const started = performance.now();
    const probe = vi.fn(async (target: string, timeoutMs: number) => {
      calls.push({ target, at: Math.round(performance.now() - started), timeoutMs });
      return script[target]?.shift() ?? fallback;
    });
    return { probe, calls };
  }

  it("returns at once when the first attempt answers", async () => {
    const { probe } = scripted({ [DIRECT]: [{ ok: true }] });

    const result = await waitUntilReady(DIRECT, undefined, { probe });

    expect(result).toEqual({
      direct: { outcome: "ready", ms: 0, attempts: 1 },
      waitMs: 0,
      capMs: DEFAULT_WAIT_CAP_MS,
    });
    expect(probe).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retries after 250 ms, 500 ms and then every second", async () => {
    const { probe, calls } = scripted({
      [DIRECT]: [NOT_READY, NOT_READY, NOT_READY, NOT_READY, { ok: true }],
    });

    const waiting = waitUntilReady(DIRECT, undefined, { probe });
    await vi.advanceTimersByTimeAsync(5000);
    const result = await waiting;

    expect(calls.map((call) => call.at)).toEqual([0, 250, 750, 1750, 2750]);
    expect(result.direct).toEqual({
      outcome: "ready",
      ms: 2750,
      attempts: 5,
      lastFailure: "server_error",
    });
    expect(result.waitMs).toBe(2750);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops at the limit and says so, without throwing", async () => {
    const { probe, calls } = scripted({});

    const waiting = waitUntilReady(DIRECT, undefined, { probe, capMs: 3000 });
    await vi.advanceTimersByTimeAsync(60_000);
    const result = await waiting;

    expect(result).toEqual({
      direct: { outcome: "timeout", ms: 3000, attempts: 5, lastFailure: "server_error" },
      waitMs: 3000,
      capMs: 3000,
    });
    // 0, 250, 750, 1750, 2750: nothing is tried after the limit.
    expect(calls.at(-1)!.at).toBeLessThan(3000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("uses a limit of 30 s by default", async () => {
    const { probe } = scripted({});

    const waiting = waitUntilReady(DIRECT, undefined, { probe });
    await vi.advanceTimersByTimeAsync(29_999);
    let done = false;
    void waiting.then(() => (done = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect((await waiting).direct).toMatchObject({ outcome: "timeout", ms: 30_000 });
  });

  it("gives one attempt 5 s at most, and never more than the time left", async () => {
    // Each attempt hangs until its own timeout, like a database that holds
    // the connection open while it starts.
    const calls: number[] = [];
    const probe = vi.fn(async (_target: string, timeoutMs: number) => {
      calls.push(timeoutMs);
      await new Promise((resolve) => setTimeout(resolve, timeoutMs));
      return { ok: false, reason: "not_ready", code: "timeout" } satisfies ProbeResult;
    });

    const waiting = waitUntilReady(DIRECT, undefined, { probe, capMs: 12_000 });
    await vi.advanceTimersByTimeAsync(60_000);
    const result = await waiting;

    // 0-5 s, pause 250 ms, 5.25-10.25 s, pause 500 ms, then 1.25 s are left.
    expect(calls).toEqual([5000, 5000, 1250]);
    expect(result.direct).toMatchObject({ outcome: "timeout", ms: 12_000, attempts: 3 });
    expect(result.waitMs).toBe(12_000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gives up early when the host cannot be reached twice in a row", async () => {
    const { probe } = scripted({}, UNREACHABLE);

    const waiting = waitUntilReady(DIRECT, undefined, { probe });
    await vi.advanceTimersByTimeAsync(60_000);
    const result = await waiting;

    expect(result.direct).toEqual({
      outcome: "unreachable",
      ms: 250,
      attempts: 2,
      lastFailure: "ECONNREFUSED",
    });
    expect(result.waitMs).toBe(250);
  });

  it("keeps waiting when the host was unreachable only once", async () => {
    const { probe } = scripted({ [DIRECT]: [UNREACHABLE, NOT_READY, UNREACHABLE, { ok: true }] });

    const waiting = waitUntilReady(DIRECT, undefined, { probe });
    await vi.advanceTimersByTimeAsync(60_000);

    expect((await waiting).direct).toMatchObject({ outcome: "ready", attempts: 4 });
  });

  it("stops at once when the check cannot be made", async () => {
    const { probe } = scripted({
      [DIRECT]: [{ ok: false, reason: "unsupported", code: "auth_method" }],
    });

    const result = await waitUntilReady(DIRECT, undefined, { probe });

    expect(result.direct).toEqual({
      outcome: "unsupported",
      ms: 0,
      attempts: 1,
      lastFailure: "auth_method",
    });
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("waits for the pooled connection string too, at the same time", async () => {
    const { probe, calls } = scripted({
      [DIRECT]: [NOT_READY, { ok: true }],
      [POOLED]: [NOT_READY, NOT_READY, NOT_READY, { ok: true }],
    });

    const waiting = waitUntilReady(DIRECT, POOLED, { probe });
    await vi.advanceTimersByTimeAsync(60_000);
    const result = await waiting;

    expect(result).toEqual({
      direct: { outcome: "ready", ms: 250, attempts: 2, lastFailure: "server_error" },
      pooled: { outcome: "ready", ms: 1750, attempts: 4, lastFailure: "server_error" },
      waitMs: 1750,
      capMs: DEFAULT_WAIT_CAP_MS,
    });
    // Both start at 0: the pooled one does not wait for the direct one.
    expect(calls.filter((call) => call.at === 0).map((call) => call.target)).toEqual([
      DIRECT,
      POOLED,
    ]);
  });

  it("reports a pooled connection string that is not ready at the limit next to a ready direct one", async () => {
    const { probe } = scripted({ [DIRECT]: [{ ok: true }] });

    const waiting = waitUntilReady(DIRECT, POOLED, { probe, capMs: 2000 });
    await vi.advanceTimersByTimeAsync(60_000);
    const result = await waiting;

    expect(result.direct).toMatchObject({ outcome: "ready", ms: 0 });
    expect(result.pooled).toMatchObject({ outcome: "timeout", ms: 2000 });
    expect(result.waitMs).toBe(2000);
  });

  it("treats a probe that throws as one failed attempt", async () => {
    const probe = vi
      .fn<(target: string, timeoutMs: number) => Promise<ProbeResult>>()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValue({ ok: true });

    const waiting = waitUntilReady(DIRECT, undefined, { probe });
    await vi.advanceTimersByTimeAsync(1000);

    expect((await waiting).direct).toEqual({
      outcome: "ready",
      ms: 250,
      attempts: 2,
      lastFailure: "probe_error",
    });
  });

  it("with a limit of 0 tries nothing", async () => {
    const { probe } = scripted({});

    const result = await waitUntilReady(DIRECT, POOLED, { probe, capMs: 0 });

    expect(probe).not.toHaveBeenCalled();
    expect(result.direct).toEqual({ outcome: "timeout", ms: 0, attempts: 0 });
  });
});
